/**
 * How a file was laid out, so saving it writes it back the same way.
 *
 * `JSON.parse` keeps values, not layout: once a file is open, its whitespace
 * is gone. Saving therefore rewrites the whole text, and what can be kept is
 * what a file's layout usually comes down to -- the indentation unit (or none
 * at all, for a minified file), the line ending, a byte-order mark, and
 * whether the file ends with a newline. They are read from the head of the
 * file when it is opened, and that is enough: a file written by a program
 * does not change style halfway through.
 *
 * What cannot be kept: hand alignment, a mix of styles, and the spelling of a
 * number (`1.0` is written `1`, `1E3` is written `1000`). The values are the
 * same; the text is not.
 */

import { DocumentFormat } from './load-json';

export interface TextStyle {
  /** One level of indentation: '' for a compact, single-line document. */
  readonly indent: string;
  readonly eol: '\n' | '\r\n';
  /** The file started with a UTF-8 byte-order mark. */
  readonly bom: boolean;
  readonly finalNewline: boolean;
}

/** For a document that has no file behind it. */
export const DEFAULT_STYLE: TextStyle = { indent: '  ', eol: '\n', bom: false, finalNewline: true };

/** How much of the head is read to decide. */
export const STYLE_HEAD_BYTES = 64 * 1024;

/** How many indented lines are looked at to find the indentation unit. */
const SAMPLE_LINES = 200;

/** `JSON.stringify` refuses a deeper indentation than ten spaces. */
const MAX_INDENT = 10;

export interface StyleHints {
  readonly format: DocumentFormat;
  readonly bom: boolean;
  /** Whether the file ends with a newline, when that is known. */
  readonly finalNewline?: boolean;
}

/**
 * Read the layout off the first characters of a document.
 *
 * The indentation unit is the smallest indentation among the first indented
 * lines: a nested line is indented by a multiple of it. A tab-indented file
 * keeps its tabs. A document whose head holds no indented line is written
 * compact. NDJSON is always one compact record per line.
 */
export function detectTextStyle(head: string, hints: StyleHints): TextStyle {
  const newline = head.indexOf('\n');
  const eol = newline > 0 && head.charCodeAt(newline - 1) === 13 ? '\r\n' : '\n';
  const finalNewline = hints.finalNewline ?? (hints.format === 'ndjson' || newline >= 0);
  const style = { indent: '', eol, bom: hints.bom, finalNewline } as const;
  if (hints.format === 'ndjson' || newline < 0) return style;

  let smallest = Number.POSITIVE_INFINITY;
  let seen = 0;
  let pos = newline + 1;
  while (pos < head.length && seen < SAMPLE_LINES) {
    let end = head.indexOf('\n', pos);
    if (end < 0) break; // the last line may be cut short: ignore it
    let i = pos;
    while (i < end && (head.charCodeAt(i) === 32 || head.charCodeAt(i) === 9)) i++;
    const blank = i >= end || (i === end - 1 && head.charCodeAt(i) === 13);
    if (i > pos && !blank) {
      if (head.charCodeAt(pos) === 9) return { ...style, indent: '\t' };
      smallest = Math.min(smallest, i - pos);
      seen++;
    }
    pos = end + 1;
  }
  if (smallest === Number.POSITIVE_INFINITY) return style;
  return { ...style, indent: ' '.repeat(Math.min(smallest, MAX_INDENT)) };
}

/**
 * Read a file's layout: its first bytes -- decompressed, for a gzip file --
 * and, when it is plain, its last byte. Never fails: a file that cannot be
 * sniffed gets the default layout, which only matters if it is saved.
 */
export async function sniffTextStyle(
  file: Blob,
  compressed: boolean,
  format: DocumentFormat,
): Promise<TextStyle> {
  try {
    const bytes = await headBytes(file, compressed);
    const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const head = new TextDecoder().decode(bytes);
    let finalNewline: boolean | undefined;
    if (!compressed && file.size > 0) {
      const last = new Uint8Array(await file.slice(file.size - 1).arrayBuffer());
      finalNewline = last[0] === 0x0a;
    }
    return detectTextStyle(head, { format, bom, finalNewline });
  } catch {
    return format === 'ndjson' ? { ...DEFAULT_STYLE, indent: '' } : DEFAULT_STYLE;
  }
}

async function headBytes(file: Blob, compressed: boolean): Promise<Uint8Array> {
  if (!compressed) return new Uint8Array(await file.slice(0, STYLE_HEAD_BYTES).arrayBuffer());
  // Compressed bytes are fed in slices, as the inflater asks for them: a
  // highly compressible head may need only a few KB of the file.
  let offset = 0;
  const compressedBytes = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (offset >= file.size) {
        controller.close();
        return;
      }
      const bytes = new Uint8Array(await file.slice(offset, offset + STYLE_HEAD_BYTES).arrayBuffer());
      offset += bytes.length;
      controller.enqueue(bytes);
    },
  });
  const reader = compressedBytes.pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < STYLE_HEAD_BYTES) {
      const step = await reader.read();
      if (step.done) break;
      parts.push(step.value);
      size += step.value.length;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(Math.min(size, STYLE_HEAD_BYTES));
  let at = 0;
  for (const part of parts) {
    const take = Math.min(part.length, out.length - at);
    out.set(part.subarray(0, take), at);
    at += take;
    if (at >= out.length) break;
  }
  return out;
}
