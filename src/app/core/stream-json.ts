/**
 * Parsing a document piece by piece, for files whose text cannot be held at once.
 *
 * V8 cannot build a string longer than 536,870,888 characters, so `file.text()`
 * followed by `JSON.parse` stops at ~512 MB. Here the text arrives as chunks of
 * a few MB and no string ever holds more than a window of it.
 *
 * Nothing is parsed character by character in JavaScript. A light scanner only
 * finds where members begin and end -- it tracks brackets and strings, nothing
 * else -- and hands runs of complete members to the engine's own `JSON.parse`,
 * which stays the thing that validates and builds values:
 *
 *   [ {..}, {..}, {..}, ... ]        each run of ~512 K characters of members
 *     \__ JSON.parse('[' + run + ']') -> pushed onto the array being built
 *
 * A member that grows past `promoteAt` before it closes is not waited for: it
 * is promoted, built the same way as its parent, member run by member run. So a
 * root array of a million records, an object wrapping one huge table, or tables
 * nested five deep all stream, whatever their shape. Only a single string value
 * has to fit in one piece, and no string longer than the engine limit can exist.
 *
 * Errors keep their place in the whole file: the parser counts the lines it
 * lets go of, so a syntax error is reported at its real line and column, with a
 * frame cut from the window still held.
 */

import { JsonErrorLocation, describeOffset, locateJsonError } from './json-locate-error';

/** Read this many bytes from the file at a time. */
export const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

/** An unclosed member holding more characters than this is built in place. */
export const PROMOTE_AT = 4 * 1024 * 1024;

/** Hand members to `JSON.parse` once a run of them reaches this many characters. */
export const BATCH_AT = 512 * 1024;

/** Text kept before what is still needed, so an error frame shows its lines. */
const CONTEXT_CHARS = 1024;

/** How much of the text is kept to decide whether a failed JSON read is NDJSON. */
const HEAD_CHARS = 1024 * 1024;

const TAB = 9;
const LF = 10;
const CR = 13;
const SPACE = 32;
const QUOTE = 34;
const COMMA = 44;
const BRACKET_OPEN = 91;
const BACKSLASH = 92;
const BRACKET_CLOSE = 93;
const BRACE_OPEN = 123;
const BRACE_CLOSE = 125;

function isWhitespace(c: number): boolean {
  return c === SPACE || c === LF || c === CR || c === TAB;
}

/** Index of the first non-whitespace character in [from, to), or -1. */
function firstNonBlank(text: string, from: number, to: number): number {
  for (let i = from; i < to; i++) if (!isWhitespace(text.charCodeAt(i))) return i;
  return -1;
}

/**
 * `TextDecoder` drops a leading BOM already; one that reaches the parser anyway
 * would be a stray character before the document.
 */
function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** True when the quote at `q` is escaped: an odd run of backslashes precedes it. */
function isEscaped(text: string, q: number): boolean {
  let k = q - 1;
  while (k >= 0 && text.charCodeAt(k) === BACKSLASH) k--;
  return (q - 1 - k) % 2 === 1;
}

/**
 * Set an own property, the way `JSON.parse` does. A plain assignment of
 * `__proto__` would replace the object's prototype instead of adding a key.
 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

/** A syntax error at an index of the window, before it is turned into a location. */
export class Misplaced {
  constructor(
    readonly at: number,
    readonly expected: string,
    readonly detail?: string,
  ) {}
}

export type StreamOutcome =
  | {
      readonly ok: true;
      readonly value: unknown;
      /** Number of records, for NDJSON. */
      readonly recordCount?: number;
    }
  | { readonly ok: false; readonly empty: true }
  | {
      readonly ok: false;
      readonly empty?: false;
      readonly location: JsonErrorLocation;
      readonly detail?: string;
    };

/** A container being built member run by member run. */
interface Frame {
  readonly target: unknown[] | Record<string, unknown>;
  readonly isArray: boolean;
  /** The character that closes it; -1 for the document, which nothing closes. */
  readonly close: number;
  /**
   * Where the members not yet parsed begin, in the window. -1 between a
   * promoted member and the ',' after it, when nothing is waiting.
   */
  batchStart: number;
  /** The last ',' at this level since `batchStart`, or -1. */
  lastComma: number;
  /** The waiting run follows a ',', so it cannot be empty. */
  afterComma: boolean;
}

/**
 * Builds a JSON document from text pushed to it in pieces.
 *
 * The document itself is treated as the only member of an invisible array
 * that nothing closes, so the root -- a small scalar or a 600 MB array -- goes
 * through the same promote-or-parse path as everything inside it.
 */
export class JsonStreamParser {
  /** The window: everything not yet parsed, from the waiting run on. */
  private buf = '';
  /** Scan position in the window. */
  private i = 0;
  /** Offset of the window's first character in the whole text. */
  private base = 0;
  /** Line feeds before the window. */
  private linesBefore = 0;
  /** Offset in the whole text where the window's first line begins. */
  private lineStart = 0;

  /** Nesting below the frame being built: 0 among its members. */
  private depth = 0;
  private inString = false;
  /** Where the member being scanned opened, while `depth` > 0. */
  private memberOpen = -1;
  /** A container member just closed: only ',' or the frame's end may follow. */
  private afterMember = false;

  private readonly document: unknown[] = [];
  private readonly frames: Frame[] = [
    { target: this.document, isArray: true, close: -1, batchStart: 0, lastComma: -1, afterComma: false },
  ];

  /** Characters received. */
  charSize = 0;
  /** The first characters received, kept for the NDJSON check. */
  head = '';

  constructor(
    private readonly promoteAt = PROMOTE_AT,
    private readonly batchAt = BATCH_AT,
  ) {}

  /** Take the next piece of text. Throws `Misplaced` on a syntax error. */
  push(chunk: string): void {
    if (this.charSize === 0) chunk = withoutBom(chunk);
    if (chunk.length === 0) return;
    this.charSize += chunk.length;
    if (this.head.length < HEAD_CHARS) this.head += chunk.slice(0, HEAD_CHARS - this.head.length);

    const top = this.top();
    this.release(this.contextStart(top.batchStart >= 0 ? top.batchStart : this.i));
    this.buf += chunk;

    for (;;) {
      this.scan();
      // A member still open and already large will not be waited for.
      if (this.depth > 0 && this.buf.length - this.memberOpen > this.promoteAt) {
        this.promote();
        continue;
      }
      return;
    }
  }

  /** The text has ended: return the document. Throws `Misplaced` on a syntax error. */
  finish(): { empty: true } | { empty: false; value: unknown } {
    this.scan();
    const top = this.top();
    const end = this.buf.length;

    if (this.frames.length > 1 || this.depth > 0 || this.inString) {
      // Cut short: the locator says what was missing, from the run in hand.
      const found = top.batchStart >= 0 ? this.locateIn(top, top.batchStart, end) : null;
      throw found ?? new Misplaced(end, this.expectedAfterMember(top));
    }

    if (top.batchStart >= 0) {
      const from = firstNonBlank(this.buf, top.batchStart, end);
      if (from === -1) return { empty: true };
      for (const value of this.parseRun(top, top.batchStart, end, true) as unknown[]) {
        this.document.push(value);
      }
    }
    return { empty: false, value: this.document[0] };
  }

  /** Where a `Misplaced` error sits in the whole text. */
  locate(error: Misplaced): JsonErrorLocation {
    const at = Math.max(0, Math.min(error.at, this.buf.length));
    const { line, column, frame } = describeOffset(this.buf, at, 2, this.linesBefore + 1);
    const onFirstLine = at === 0 || this.buf.lastIndexOf('\n', at - 1) === -1;
    return {
      offset: this.base + at,
      line,
      column: onFirstLine ? column + (this.base - this.lineStart) : column,
      expected: error.expected,
      frame,
    };
  }

  private top(): Frame {
    return this.frames[this.frames.length - 1];
  }

  /**
   * Where to cut the window so that what is still needed, from `needed` on,
   * keeps its line and the two before it for an error frame -- within
   * `CONTEXT_CHARS`, so a minified file does not keep a long tail.
   */
  private contextStart(needed: number): number {
    const floor = Math.max(0, needed - CONTEXT_CHARS);
    const region = this.buf.slice(floor, needed);
    let start = region.length;
    for (let line = 0; line < 3 && start > 0; line++) {
      const from = line === 0 ? start - 1 : start - 2;
      start = from >= 0 ? region.lastIndexOf('\n', from) + 1 : 0;
    }
    return floor + start;
  }

  /** Drop the window's first `upTo` characters, counting the lines they held. */
  private release(upTo: number): void {
    if (upTo <= 0) return;
    const buf = this.buf;
    for (let p = buf.indexOf('\n'); p !== -1 && p < upTo; p = buf.indexOf('\n', p + 1)) {
      this.linesBefore++;
      this.lineStart = this.base + p + 1;
    }
    this.base += upTo;
    this.buf = buf.slice(upTo);
    this.i -= upTo;
    if (this.memberOpen >= 0) this.memberOpen -= upTo;
    const top = this.top();
    if (top.batchStart >= 0) top.batchStart -= upTo;
    if (top.lastComma >= 0) top.lastComma -= upTo;
  }

  /** Walk the window to its end. The hot loop: it reads, it does not build. */
  private scan(): void {
    const buf = this.buf;
    const n = buf.length;
    let i = this.i;
    let depth = this.depth;
    let inString = this.inString;
    let afterMember = this.afterMember;
    let top = this.top();

    while (i < n) {
      if (inString) {
        let q = buf.indexOf('"', i);
        while (q !== -1 && isEscaped(buf, q)) q = buf.indexOf('"', q + 1);
        if (q === -1) {
          i = n;
          break;
        }
        inString = false;
        i = q + 1;
        continue;
      }

      let c = buf.charCodeAt(i);
      if (depth > 0) {
        // Inside a member: only strings and brackets matter -- the engine
        // checks the rest when the member is parsed. Nearly every character
        // of a large file is read here, so it loops on its own until a string
        // starts or the member ends. `[` and `{` differ by one bit, and so do
        // `]` and `}`: one mask tests both.
        for (;;) {
          if (c === QUOTE) {
            inString = true;
            i++;
            break;
          }
          const bracket = c & 0xffdf;
          if (bracket === BRACKET_OPEN) depth++;
          else if (bracket === BRACKET_CLOSE && --depth === 0) {
            afterMember = true;
            i++;
            break;
          }
          if (++i >= n) break;
          c = buf.charCodeAt(i);
        }
        continue;
      }

      // Among the members of the frame being built.
      if (c === COMMA) {
        if (top.close === -1) throw this.misplaced(top, i, 'the end of the document');
        afterMember = false;
        if (top.batchStart < 0) {
          top.batchStart = i + 1;
          top.afterComma = true;
        } else if (i - top.batchStart >= this.batchAt) {
          this.merge(top, this.parseRun(top, top.batchStart, i, false));
          top.batchStart = i + 1;
          top.lastComma = -1;
          top.afterComma = true;
        } else {
          top.lastComma = i;
        }
      } else if (c === BRACE_OPEN || c === BRACKET_OPEN) {
        if (afterMember) throw this.misplaced(top, i, this.expectedAfterMember(top));
        depth = 1;
        this.memberOpen = i;
      } else if (c === BRACE_CLOSE || c === BRACKET_CLOSE) {
        if (c !== top.close) throw this.misplaced(top, i, this.expectedAfterMember(top));
        this.closeFrame(top, i);
        top = this.top();
        afterMember = true;
      } else if (afterMember) {
        if (!isWhitespace(c)) throw this.misplaced(top, i, this.expectedAfterMember(top));
      } else if (c === QUOTE) {
        inString = true;
      }
      i++;
    }

    this.i = i;
    this.depth = depth;
    this.inString = inString;
    this.afterMember = afterMember;
  }

  /**
   * The scanner found a misplaced character at `at`. The members waiting
   * before it have not been checked yet, and an earlier error among them is
   * the one to report: `nu]ll` is a broken literal, not a stray bracket.
   */
  private misplaced(top: Frame, at: number, expected: string): Misplaced {
    const found = top.batchStart >= 0 ? this.locateIn(top, top.batchStart, at + 1) : null;
    return found ?? new Misplaced(at, expected);
  }

  /**
   * Run the error locator over [from, to) of the window, in the place the
   * frame gives it: inside an array or an object, after a ',' or not -- or,
   * for the document itself, from its very start. It then words the error
   * exactly as it would reading the whole file.
   */
  private locateIn(top: Frame, from: number, to: number): Misplaced | null {
    const context =
      top.close === -1 ? '' : top.isArray ? (top.afterComma ? '[0,' : '[') : top.afterComma ? '{"":0,' : '{';
    const found = locateJsonError(context + this.buf.slice(from, to));
    return found ? new Misplaced(from + found.offset - context.length, found.expected) : null;
  }

  private expectedAfterMember(top: Frame): string {
    if (top.close === -1) return 'the end of the document';
    return top.isArray ? "',' or ']'" : "',' or '}'";
  }

  /**
   * Parse the members in [from, to) with the engine. `closing` says the run
   * ends at the frame's own closing bracket, where an empty run is allowed;
   * one that ends at a ',' must hold a member.
   */
  private parseRun(top: Frame, from: number, to: number, closing: boolean): unknown {
    // The character the run stopped at -- its ',' or the closing bracket --
    // goes to the locator too, so an error there is found where it is.
    const through = Math.min(to + 1, this.buf.length);
    if (firstNonBlank(this.buf, from, to) === -1) {
      if (closing && !top.afterComma) return top.isArray ? [] : {};
      throw this.locateIn(top, from, through) ?? new Misplaced(to, 'a value');
    }
    const open = top.isArray ? '[' : '{';
    const close = top.isArray ? ']' : '}';
    try {
      return JSON.parse(open + this.buf.slice(from, to) + close);
    } catch (cause) {
      if (cause instanceof RangeError) throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      const found = this.locateIn(top, from, through);
      throw new Misplaced(found?.at ?? from, found?.expected ?? 'valid JSON', detail);
    }
  }

  private merge(top: Frame, parsed: unknown): void {
    if (top.isArray) {
      const target = top.target as unknown[];
      for (const value of parsed as unknown[]) target.push(value);
    } else {
      const target = top.target as Record<string, unknown>;
      const source = parsed as Record<string, unknown>;
      for (const key of Object.keys(source)) setOwn(target, key, source[key]);
    }
  }

  /** The frame's closing bracket, at `at`: parse what waits, return to the parent. */
  private closeFrame(top: Frame, at: number): void {
    if (top.batchStart >= 0) this.merge(top, this.parseRun(top, top.batchStart, at, true));
    this.frames.pop();
    // The parent was waiting for this member to end; a ',' or its own end comes next.
  }

  /**
   * Stop waiting for the member being scanned to close, and build it in place.
   *
   * What came before it in the run is parsed now, so order is kept; its key,
   * in an object, is read from the text between the last ',' and its bracket.
   * The scan then restarts just inside it, one level down.
   */
  private promote(): void {
    const top = this.top();
    const open = this.memberOpen;
    if (top.lastComma >= 0) {
      this.merge(top, this.parseRun(top, top.batchStart, top.lastComma, false));
      top.batchStart = top.lastComma + 1;
      top.lastComma = -1;
      top.afterComma = true;
    }

    const isArray = this.buf.charCodeAt(open) === BRACKET_OPEN;
    const child: unknown[] | Record<string, unknown> = isArray ? [] : {};

    if (top.isArray) {
      // Nothing may stand between the ',' and an array's member.
      if (firstNonBlank(this.buf, top.batchStart, open) !== -1) {
        throw this.misplaced(top, open, this.expectedAfterMember(top));
      }
      (top.target as unknown[]).push(child);
    } else {
      setOwn(top.target as Record<string, unknown>, this.readKey(top.batchStart, open), child);
    }

    top.batchStart = -1;
    top.lastComma = -1;
    top.afterComma = false;
    this.frames.push({
      target: child,
      isArray,
      close: isArray ? BRACKET_CLOSE : BRACE_CLOSE,
      batchStart: open + 1,
      lastComma: -1,
      afterComma: false,
    });
    this.i = open + 1;
    this.depth = 0;
    this.inString = false;
    this.afterMember = false;
    this.memberOpen = -1;
  }

  /** The `"key":` in [from, to), checked by the engine with a stand-in value. */
  private readKey(from: number, to: number): string {
    const text = this.buf.slice(from, to);
    const probe = '{' + text + '0}';
    try {
      const keys = Object.keys(JSON.parse(probe) as object);
      if (keys.length === 1) return keys[0];
    } catch (cause) {
      const found = this.locateIn(this.top(), from, to + 1);
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Misplaced(found?.at ?? from, found?.expected ?? 'a property name', detail);
    }
    throw this.locateIn(this.top(), from, to + 1) ?? new Misplaced(from, 'a property name');
  }
}

/**
 * Builds an NDJSON document -- one value per line -- from text pushed in pieces.
 * Only the line being completed is carried from one piece to the next.
 */
export class NdjsonStreamParser {
  /**
   * The text being split into lines. It always starts at the beginning of a
   * line: up to two lines already parsed, kept for an error frame, then the
   * line whose end had not arrived, then the new text.
   */
  private window = '';
  /** Where in the window the unparsed text begins. */
  private pending = 0;
  /** Complete lines before `pending`, kept only as context. */
  private contextLines = 0;
  /** The line number, and the offset in the whole text, the window starts at. */
  private windowLine = 1;
  private windowBase = 0;

  readonly records: unknown[] = [];
  charSize = 0;

  push(chunk: string): void {
    if (this.charSize === 0) chunk = withoutBom(chunk);
    if (chunk.length === 0) return;
    this.charSize += chunk.length;
    const buf = this.window + chunk;
    this.window = buf;
    let pos = this.pending;
    let lines = 0;
    for (let end = buf.indexOf('\n', pos); end !== -1; end = buf.indexOf('\n', pos)) {
      this.parseLine(pos, end);
      pos = end + 1;
      lines++;
    }

    // Keep the line whose end has not arrived, and the two before it.
    let keep = pos;
    let context = 0;
    while (context < 2 && keep > 0) {
      keep = keep >= 2 ? buf.lastIndexOf('\n', keep - 2) + 1 : 0;
      context++;
    }
    this.window = buf.slice(keep);
    this.pending = pos - keep;
    this.windowLine += this.contextLines + lines - context;
    this.windowBase += keep;
    this.contextLines = context;
  }

  finish(): { empty: true } | { empty: false; value: unknown[] } {
    this.parseLine(this.pending, this.window.length);
    return this.records.length === 0 ? { empty: true } : { empty: false, value: this.records };
  }

  /** Where the failing record sits, with the lines before it when the window has them. */
  locate(error: Misplaced): JsonErrorLocation {
    const { line, column, frame } = describeOffset(this.window, error.at, 2, this.windowLine);
    return { offset: this.windowBase + error.at, line, column, expected: error.expected, frame };
  }

  /** Parse the line [from, end) of the window: one record, or nothing if blank. */
  private parseLine(from: number, end: number): void {
    const buf = this.window;
    // A CRLF file leaves a \r on every line; it is whitespace either way.
    const stop = end > from && buf.charCodeAt(end - 1) === CR ? end - 1 : end;
    if (firstNonBlank(buf, from, stop) === -1) return;
    const text = buf.slice(from, stop);
    try {
      this.records.push(JSON.parse(text));
    } catch (cause) {
      if (cause instanceof RangeError) throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      const found = locateJsonError(text);
      throw new Misplaced(from + (found?.offset ?? 0), found?.expected ?? 'valid JSON', detail);
    }
  }
}

/** A failure to read or decompress the file, as opposed to a problem in its text. */
export class ReadFailure extends Error {
  constructor(readonly reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

/** The file's bytes, slice by slice, without ever holding the whole of it. */
function sliceStream(
  file: Blob,
  chunkBytes: number,
  onBytes?: (read: number) => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (offset >= file.size) {
        controller.close();
        return;
      }
      const bytes = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
      offset += bytes.length;
      onBytes?.(offset);
      controller.enqueue(bytes);
    },
  });
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export interface ReadTextOptions {
  /** The file is gzip-compressed: inflate it on the way. */
  readonly gzip: boolean;
  readonly chunkBytes?: number;
  /** Bytes of the file read so far -- compressed bytes, for a gzip file. */
  readonly onBytes?: (read: number) => void;
}

/**
 * The file's text, decoded piece by piece. Decoding matches `Blob.text()`:
 * UTF-8, a leading BOM dropped, a character split across two pieces joined.
 * Any failure to read or inflate is thrown as a `ReadFailure`.
 */
export async function* readTextChunks(file: Blob, options: ReadTextOptions): AsyncGenerator<string> {
  const chunkBytes = options.chunkBytes ?? STREAM_CHUNK_BYTES;
  const decoder = new TextDecoder();

  if (!options.gzip) {
    for (let offset = 0; offset < file.size; offset += chunkBytes) {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
      } catch (cause) {
        throw new ReadFailure(cause);
      }
      options.onBytes?.(offset + bytes.length);
      const text = decoder.decode(bytes, { stream: true });
      if (text) yield text;
    }
  } else {
    const reader = sliceStream(file, chunkBytes, options.onBytes)
      .pipeThrough(new DecompressionStream('gzip'))
      .getReader();
    try {
      let parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const step = await reader.read().catch((cause: unknown) => {
          throw new ReadFailure(cause);
        });
        if (step.done) break;
        parts.push(step.value);
        size += step.value.length;
        // The inflater hands out small pieces; decode them by the few MB.
        if (size >= chunkBytes) {
          const text = decoder.decode(concat(parts, size), { stream: true });
          parts = [];
          size = 0;
          if (text) yield text;
        }
      }
      if (size > 0) {
        const text = decoder.decode(concat(parts, size), { stream: true });
        if (text) yield text;
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
  }

  const tail = decoder.decode();
  if (tail) yield tail;
}

/** Called between pieces: to paint progress, or to stop by throwing. */
export type Breather = () => Promise<void>;

export type StreamResult = StreamOutcome & {
  /** Characters read. */
  readonly charSize: number;
  /** Time spent parsing, as opposed to waiting for the file. */
  readonly parseMs: number;
  /** The first characters, after a failed JSON read: are they NDJSON? */
  readonly head?: string;
};

async function run(
  parser: JsonStreamParser | NdjsonStreamParser,
  chunks: AsyncIterable<string>,
  breathe?: Breather,
): Promise<StreamResult> {
  let parseMs = 0;
  try {
    for await (const chunk of chunks) {
      const started = performance.now();
      parser.push(chunk);
      parseMs += performance.now() - started;
      if (breathe) await breathe();
    }
    const started = performance.now();
    const done = parser.finish();
    parseMs += performance.now() - started;
    const charSize = parser.charSize;
    if (done.empty) return { ok: false, empty: true, charSize, parseMs };
    return parser instanceof NdjsonStreamParser
      ? { ok: true, value: done.value, recordCount: parser.records.length, charSize, parseMs }
      : { ok: true, value: done.value, charSize, parseMs };
  } catch (cause) {
    if (!(cause instanceof Misplaced)) throw cause;
    return {
      ok: false,
      location: parser.locate(cause),
      detail: cause.detail,
      charSize: parser.charSize,
      parseMs,
      head: parser instanceof JsonStreamParser ? parser.head : undefined,
    };
  }
}

export interface StreamParseOptions {
  /** For tests: see `PROMOTE_AT`. */
  readonly promoteAt?: number;
  /** For tests: see `BATCH_AT`. */
  readonly batchAt?: number;
  readonly breathe?: Breather;
}

/**
 * Parse a JSON document arriving in pieces. A syntax error is returned, with
 * its place in the whole text; anything else -- a read failure, a `RangeError`,
 * whatever `breathe` throws -- propagates.
 */
export function parseJsonStream(
  chunks: AsyncIterable<string>,
  options: StreamParseOptions = {},
): Promise<StreamResult> {
  return run(new JsonStreamParser(options.promoteAt, options.batchAt), chunks, options.breathe);
}

/** Parse an NDJSON document arriving in pieces. Errors as for `parseJsonStream`. */
export function parseNdjsonStream(
  chunks: AsyncIterable<string>,
  options: StreamParseOptions = {},
): Promise<StreamResult> {
  return run(new NdjsonStreamParser(), chunks, options.breathe);
}
