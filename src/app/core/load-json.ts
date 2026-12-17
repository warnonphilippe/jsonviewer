/**
 * Reading a JSON or NDJSON file, strictly read-only.
 *
 * The file is obtained from an <input type="file"> or a drop event and read with
 * `file.text()`. There is no write path anywhere in this application: no File
 * System Access handle, no `createWritable`, no network request. The source file
 * cannot be modified by this code.
 *
 * Two formats are accepted. A plain JSON document, and NDJSON -- one JSON value
 * per line, the shape every export and log pipeline emits when it streams records.
 * An NDJSON document becomes an array of its records, so the tree, the structure
 * view, search and the paths all work on it unchanged.
 *
 * Either may arrive gzip-compressed, as pipelines store their slices
 * (`chunk-00001.ndjson.gz`). The first two bytes decide, not the name: a gzip
 * file is decompressed in the browser with `DecompressionStream`, then read
 * exactly like the plain text it holds.
 *
 * Memory rule: the decoded text is never stored anywhere. It lives in a local,
 * is parsed, and falls out of scope. Retaining it would permanently add ~107MB
 * for the reference file -- more than the parsed graph itself, which is ~38MB.
 *
 * Above `STREAM_ABOVE_BYTES` the text is not even held whole for a moment: it
 * is read and parsed a few MB at a time (see `stream-json.ts`). That is the only
 * way past the engine's ~512 MB string limit, and it keeps a 300 MB file from
 * needing 600 MB of transient text on top of its graph. Smaller files are read
 * whole, which is about twice as fast.
 */

import { JsonErrorLocation, describeOffset, locateJsonError } from './json-locate-error';
import {
  ReadFailure,
  StreamResult,
  parseJsonStream,
  parseNdjsonStream,
  readTextChunks,
} from './stream-json';

/**
 * V8 cannot represent a string longer than this, so a file above it cannot be
 * decoded in one piece -- in a worker or anywhere else. Such a file is streamed.
 */
export const MAX_TEXT_LENGTH = 536_870_888;

/**
 * Text larger than this is streamed rather than read whole. Well under the
 * engine limit: between the two, streaming spares the transient string, which
 * is twice the file's size once a single character above U+00FF appears.
 */
export const STREAM_ABOVE_BYTES = 128 * 1024 * 1024;

/** Above this, warn before committing to the load. */
export const SOFT_WARN_BYTES = 200 * 1024 * 1024;

/** What the file picker offers. Content, not extension, decides the rest. */
export const ACCEPTED_TYPES =
  '.json,.ndjson,.jsonl,.jsonlines,.gz,' +
  'application/json,text/json,application/x-ndjson,application/gzip';

export type LoadErrorKind = 'empty' | 'syntax' | 'read-failed' | 'out-of-memory' | 'cancelled';

/** How the document was read. NDJSON documents are exposed as an array. */
export type DocumentFormat = 'json' | 'ndjson';

/**
 * Extensions that mean NDJSON by convention. `.jsonl` and `.jsonlines` are the
 * same format under other names; all three are in the wild, and so are their
 * compressed forms (`.ndjson.gz`).
 */
const NDJSON_NAME = /\.(ndjson|jsonl|jsonlines)(\.gz)?$/i;

/** True when the file name claims NDJSON. Only the name is inspected. */
export function isNdjsonName(fileName: string): boolean {
  return NDJSON_NAME.test(fileName);
}

/**
 * True when these leading bytes open a gzip stream: every gzip member starts
 * with 0x1f 0x8b (RFC 1952). No JSON text can, so the test is unambiguous.
 */
export function isGzip(head: Uint8Array): boolean {
  return head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
}

/**
 * Decompress gzip bytes and decode them as UTF-8.
 *
 * The compressed bytes are held while they inflate; they are a fraction of the
 * text they produce, which has to be held anyway. `Response.text()` decodes the
 * way `Blob.text()` does, BOM stripping included, so a compressed file reads
 * exactly like its plain form. A truncated or damaged stream rejects with a
 * `TypeError`; text past the engine's string limit rejects with a `RangeError`.
 */
export function gunzipText(compressed: ArrayBuffer): Promise<string> {
  const inflated = new Response(compressed).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Response(inflated).text();
}

export interface LoadError {
  readonly kind: LoadErrorKind;
  readonly message: string;
  /** Present for syntax errors. */
  readonly location?: JsonErrorLocation;
  /** The engine's own message, kept for a "copy details" action. */
  readonly detail?: string;
}

export interface LoadTimings {
  readonly readMs: number;
  readonly parseMs: number;
}

export interface LoadOptions {
  /** Fraction of the file read so far, from 0 to 1. Reported for a streamed read. */
  readonly onProgress?: (fraction: number) => void;
  /** Stops a streamed read between two pieces; the outcome is then `cancelled`. */
  readonly signal?: AbortSignal;
  /** For tests: stream text larger than this. Defaults to `STREAM_ABOVE_BYTES`. */
  readonly streamAbove?: number;
}

export type ParseOutcome =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly format: DocumentFormat;
      /** Number of lines kept, for NDJSON only. */
      readonly recordCount?: number;
      readonly parseMs: number;
    }
  | { readonly ok: false; readonly error: LoadError };

export type LoadOutcome =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly format: DocumentFormat;
      readonly recordCount?: number;
      /** Length of the decoded text: after decompression, for a gzip file. */
      readonly charSize: number;
      /** The file was gzip-compressed and has been decompressed. */
      readonly compressed: boolean;
      /** It was read a piece at a time, never held whole. */
      readonly streamed: boolean;
      readonly timings: LoadTimings;
    }
  | { readonly ok: false; readonly error: LoadError };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['kB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * Parse already-decoded text. Pure, so it is directly testable.
 *
 * On failure it locates the error itself rather than trying to read a position
 * out of the engine's message, which is not reliably present.
 */
/**
 * `TextDecoder` and `Blob.text()` both strip a UTF-8 BOM during decoding, but a
 * BOM that survives makes JSON.parse fail with a message that names an
 * invisible character. One cheap check avoids that, and only slices when a BOM
 * is genuinely present.
 */
function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function parseJsonText(text: string): ParseOutcome {
  const source = withoutBom(text);

  if (source.trim() === '') {
    return { ok: false, error: { kind: 'empty', message: 'This file contains no JSON.' } };
  }

  const started = performance.now();
  try {
    const value = JSON.parse(source);
    return { ok: true, value, format: 'json', parseMs: performance.now() - started };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    if (cause instanceof RangeError) {
      return {
        ok: false,
        error: {
          kind: 'out-of-memory',
          message: 'The browser ran out of memory parsing this file.',
          detail,
        },
      };
    }
    const location = locateJsonError(source) ?? undefined;
    return {
      ok: false,
      error: {
        kind: 'syntax',
        message: location
          ? `Invalid JSON at line ${location.line.toLocaleString()}, column ${location.column.toLocaleString()} — expected ${location.expected}.`
          : 'This file is not valid JSON.',
        location,
        detail,
      },
    };
  }
}

/** The message for a syntax error, worded as the existing parsers word it. */
function syntaxError(
  format: DocumentFormat,
  location: JsonErrorLocation | undefined,
  detail?: string,
): LoadError {
  const name = format === 'ndjson' ? 'NDJSON' : 'JSON';
  return {
    kind: 'syntax',
    message: location
      ? `Invalid ${name} at line ${location.line.toLocaleString()}, column ${location.column.toLocaleString()} \u2014 expected ${location.expected}.`
      : `This file is not valid ${name}.`,
    location,
    detail,
  };
}

const CR = 13;
const TAB = 9;
const SPACE = 32;

/** True when [from, to) holds nothing but spaces and tabs. Allocates nothing. */
function isBlankRange(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c !== SPACE && c !== TAB && c !== CR) return false;
  }
  return true;
}

/**
 * Parse newline-delimited JSON: one value per line, blank lines ignored.
 *
 * The result is an array of the records, which is what the rest of the
 * application already knows how to show -- an NDJSON export of 40 000 rows
 * reads exactly like a JSON file containing those 40 000 rows in an array.
 *
 * The scan walks the text with `indexOf`, one slice per non-blank line and
 * nothing else: `split('\n')` would materialise every line at once, which on a
 * file of two million records means two million live strings on top of the
 * document itself.
 */
export function parseNdjsonText(text: string): ParseOutcome {
  const source = withoutBom(text);
  if (source.trim() === '') {
    return { ok: false, error: { kind: 'empty', message: 'This file contains no JSON.' } };
  }

  const started = performance.now();
  const records: unknown[] = [];
  let pos = 0;

  try {
    while (pos < source.length) {
      let end = source.indexOf('\n', pos);
      if (end === -1) end = source.length;
      // A CRLF file leaves a \r on every line. JSON.parse tolerates it as
      // whitespace, but dropping it keeps the reported columns honest.
      const stop = end > pos && source.charCodeAt(end - 1) === CR ? end - 1 : end;

      if (!isBlankRange(source, pos, stop)) {
        const line = source.slice(pos, stop);
        try {
          records.push(JSON.parse(line));
        } catch (cause) {
          if (cause instanceof RangeError) throw cause;
          return { ok: false, error: ndjsonSyntaxError(source, pos, line, cause) };
        }
      }
      pos = end + 1;
    }
  } catch (cause) {
    return {
      ok: false,
      error: {
        kind: 'out-of-memory',
        message: 'The browser ran out of memory parsing this file.',
        detail: cause instanceof Error ? cause.message : String(cause),
      },
    };
  }

  return {
    ok: true,
    value: records,
    format: 'ndjson',
    recordCount: records.length,
    parseMs: performance.now() - started,
  };
}

/**
 * Turn a failure on one line into an error positioned in the WHOLE file.
 *
 * The line is scanned on its own -- that is the unit that had to be valid --
 * but the offset is then rebased on the document, so the message names the
 * file's line number and the frame shows the records around it.
 */
function ndjsonSyntaxError(
  source: string,
  lineStart: number,
  line: string,
  cause: unknown,
): LoadError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const inLine = locateJsonError(line);
  const location = inLine
    ? {
        ...inLine,
        ...describeOffset(source, lineStart + inLine.offset),
        offset: lineStart + inLine.offset,
      }
    : undefined;
  return {
    kind: 'syntax',
    message: location
      ? `Invalid NDJSON at line ${location.line.toLocaleString()}, column ${location.column.toLocaleString()} \u2014 expected ${location.expected}.`
      : 'This file is not valid NDJSON.',
    location,
    detail,
  };
}

/**
 * Does this text look like NDJSON rather than a malformed JSON document?
 *
 * Asked only after `JSON.parse` has already failed, to tell a genuinely broken
 * file apart from a well-formed NDJSON one that simply was not named `.ndjson`.
 * Two conditions, both cheap: there are at least two non-blank lines (a single
 * record is just JSON, and would have parsed), and the first one is a complete
 * JSON value on its own. A pretty-printed document fails the second -- its
 * first line is `{`.
 */
export function looksLikeNdjson(text: string): boolean {
  const source = withoutBom(text);
  let pos = 0;
  let first: string | null = null;

  while (pos < source.length) {
    let end = source.indexOf('\n', pos);
    if (end === -1) end = source.length;
    const stop = end > pos && source.charCodeAt(end - 1) === CR ? end - 1 : end;

    if (!isBlankRange(source, pos, stop)) {
      if (first === null) {
        first = source.slice(pos, stop);
      } else {
        // A second record exists; only now is the first one worth parsing.
        try {
          JSON.parse(first);
          return true;
        } catch {
          return false;
        }
      }
    }
    pos = end + 1;
  }
  return false;
}

/**
 * Parse text as the document it actually is.
 *
 * The name decides which format is tried first, and the other one is the
 * fallback -- an `.ndjson` holding a single pretty-printed document opens, and
 * so does an NDJSON export someone saved as `.json`. When both fail, the error
 * kept is the one for the format the name announced, because that is the
 * mistake the user is most likely looking for.
 */
export function parseDocumentText(text: string, preferNdjson = false): ParseOutcome {
  if (preferNdjson) {
    const ndjson = parseNdjsonText(text);
    if (ndjson.ok) return ndjson;
    const json = parseJsonText(text);
    return json.ok ? json : ndjson;
  }

  const json = parseJsonText(text);
  if (json.ok) return json;
  if (json.error.kind === 'syntax' && looksLikeNdjson(text)) {
    const ndjson = parseNdjsonText(text);
    if (ndjson.ok) return ndjson;
  }
  return json;
}

/**
 * Check a file before reading it, so hopeless loads fail as a message. Size
 * alone no longer refuses one: what does not fit in a string is streamed.
 */
export function preflight(file: File): LoadError | null {
  if (file.size === 0) {
    return { kind: 'empty', message: 'This file is empty.' };
  }
  return null;
}

/**
 * True when the user should be warned before committing to the load.
 *
 * `openBytes` is what the other tabs already hold. Every open document keeps
 * its parsed graph, so the budget belongs to the window, not to one file.
 */
export function needsSizeWarning(file: File, openBytes = 0): boolean {
  return openBytes + file.size > SOFT_WARN_BYTES;
}

/** A human-readable size, for the status bar and warnings. */
export const describeSize = formatBytes;

/**
 * Yield long enough for the browser to paint.
 *
 * Without this the spinner never appears: `await file.text()` resolves in a
 * microtask, so the parse runs in the same frame as the state change that was
 * meant to show the spinner. `requestAnimationFrame` runs just before paint and
 * the nested `setTimeout` resolves just after it.
 */
export function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });
}

/** Why reading failed, worded for a plain or a gzip file. */
function readError(cause: unknown, compressed: boolean): LoadError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  if (compressed) {
    return {
      kind: 'read-failed',
      message:
        'This file is gzip-compressed, but it could not be decompressed. It may be ' +
        'truncated or damaged.',
      detail,
    };
  }
  return {
    kind: 'read-failed',
    message: 'The file could not be read. It may have been moved or changed since you chose it.',
    detail,
  };
}

/**
 * Read and parse a file, JSON or NDJSON, plain or gzip-compressed. The decoded
 * text is never retained.
 *
 * The name only chooses which format is tried first: the content decides.
 */
export async function loadJsonFile(file: File, options: LoadOptions = {}): Promise<LoadOutcome> {
  const failed = preflight(file);
  if (failed) return { ok: false, error: failed };

  const streamAbove = options.streamAbove ?? STREAM_ABOVE_BYTES;
  const readStarted = performance.now();
  let text: string;
  let compressed = false;
  try {
    compressed = isGzip(new Uint8Array(await file.slice(0, 2).arrayBuffer()));
    const textSize = compressed ? Math.max(file.size, await inflatedSize(file)) : file.size;
    if (textSize > streamAbove) return loadStreamed(file, compressed, options);
    text = compressed ? await gunzipText(await file.arrayBuffer()) : await file.text();
  } catch (cause) {
    // The size a gzip file records can be wrong -- several concatenated
    // members record only the last one's. Text too long for a string streams.
    if (compressed && cause instanceof RangeError) return loadStreamed(file, true, options);
    return { ok: false, error: readError(cause, compressed) };
  }
  const readMs = performance.now() - readStarted;
  const charSize = text.length;

  if (compressed && charSize === 0) {
    return {
      ok: false,
      error: {
        kind: 'empty',
        message: 'This file is gzip-compressed, and empty once decompressed.',
      },
    };
  }

  // Let the progress indicator paint before the parse blocks the thread.
  await nextPaint();

  const parsed = parseDocumentText(text, isNdjsonName(file.name));
  // Drop the local reference before returning, so the ~107MB string becomes
  // collectable even if the caller holds on to the result for a long time.
  text = '';
  if (!parsed.ok) return { ok: false, error: parsed.error };

  return {
    ok: true,
    value: parsed.value,
    format: parsed.format,
    recordCount: parsed.recordCount,
    charSize,
    compressed,
    streamed: false,
    timings: { readMs, parseMs: parsed.parseMs },
  };
}

/**
 * The uncompressed size a gzip file records in its last four bytes (RFC 1952's
 * ISIZE). Modulo 4 GiB, and only the last member's when several were
 * concatenated: a hint, which is why the whole-text path still falls back.
 */
async function inflatedSize(file: Blob): Promise<number> {
  if (file.size < 18) return 0;
  const tail = await file.slice(file.size - 4).arrayBuffer();
  return new DataView(tail).getUint32(0, true);
}

/** Yield to the page at most this often during a streamed read... */
const PAINT_EVERY_MS = 100;

/** ...and for no longer than this: about two frames. */
const PAINT_WAIT_MS = 30;

/** Heap per byte of file, for a streamed read: the graph plus the structure view. */
const STREAMED_MEMORY_FACTOR = 1.5;

/**
 * Read and parse a file a few MB at a time. The format fallback is the one
 * `parseDocumentText` applies, run as a second pass over the file: only when
 * the first one failed, and the second is kept only if it succeeds.
 */
async function loadStreamed(file: File, compressed: boolean, options: LoadOptions): Promise<LoadOutcome> {
  const started = performance.now();
  const { onProgress, signal } = options;
  let read = 0;
  let lastPaint = performance.now();

  // Between pieces: stop if the tab was closed, and now and then let the page
  // paint the progress. Never wait long for that frame: a hidden page gets
  // none, and a page in a hidden or covered window can call itself visible
  // while frames come once a second -- which made a 650 MB read take 13 s
  // instead of 3.
  const breathe = async (): Promise<void> => {
    if (signal?.aborted) throw signal.reason;
    if (performance.now() - lastPaint < PAINT_EVERY_MS) return;
    onProgress?.(Math.min(1, read / file.size));
    if (typeof document === 'undefined' || !document.hidden) {
      await Promise.race([nextPaint(), new Promise((resolve) => setTimeout(resolve, PAINT_WAIT_MS))]);
    }
    lastPaint = performance.now();
  };

  const attempt = (format: DocumentFormat): Promise<StreamResult> => {
    read = 0;
    const chunks = readTextChunks(file, { gzip: compressed, onBytes: (bytes) => (read = bytes) });
    return format === 'ndjson'
      ? parseNdjsonStream(chunks, { breathe })
      : parseJsonStream(chunks, { breathe });
  };

  const announced: DocumentFormat = isNdjsonName(file.name) ? 'ndjson' : 'json';
  let format = announced;
  let result: StreamResult;
  try {
    result = await attempt(announced);
    if (!result.ok && !result.empty) {
      const other: DocumentFormat = announced === 'ndjson' ? 'json' : 'ndjson';
      // NDJSON saved as .json fails at its second record; check its head first.
      if (other === 'json' || looksLikeNdjson(result.head ?? '')) {
        const second = await attempt(other);
        if (second.ok) {
          result = second;
          format = other;
        }
      }
    }
  } catch (cause) {
    if (signal?.aborted) {
      return { ok: false, error: { kind: 'cancelled', message: 'The read was cancelled.' } };
    }
    if (cause instanceof ReadFailure) return { ok: false, error: readError(cause.reason, compressed) };
    return {
      ok: false,
      error: {
        kind: 'out-of-memory',
        message: 'The browser ran out of memory parsing this file.',
        detail: cause instanceof Error ? cause.message : String(cause),
      },
    };
  }

  if (!result.ok) {
    if (result.empty) {
      return {
        ok: false,
        error: compressed
          ? { kind: 'empty', message: 'This file is gzip-compressed, and empty once decompressed.' }
          : { kind: 'empty', message: 'This file contains no JSON.' },
      };
    }
    return { ok: false, error: syntaxError(format, result.location, result.detail) };
  }

  onProgress?.(1);
  const totalMs = performance.now() - started;
  return {
    ok: true,
    value: result.value,
    format,
    recordCount: result.recordCount,
    charSize: result.charSize,
    compressed,
    streamed: true,
    timings: { readMs: Math.max(0, totalMs - result.parseMs), parseMs: result.parseMs },
  };
}

/**
 * What opening this file may cost in memory, for the warning shown first.
 * Read whole, the transient text comes on top of the graph; streamed, it does
 * not. Measured on synthetic exports in Chromium.
 */
export function estimatedMemory(file: File): number {
  return file.size * (file.size > STREAM_ABOVE_BYTES ? STREAMED_MEMORY_FACTOR : 3);
}
