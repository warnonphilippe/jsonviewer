/**
 * Writing a document back out as text, a piece at a time.
 *
 * `JSON.stringify` of the whole document is not an option for the files this
 * application is built for: past ~512 MB the engine cannot hold the result as
 * one string at all, and well below that it doubles the memory a save needs.
 * So the document is handed out in pieces of about a megabyte, which the
 * caller encodes and writes before asking for the next.
 *
 * The engine still does the work. The walk descends only through containers
 * too large to serialise in one call; anything smaller -- in practice every
 * record of an export -- goes through `JSON.stringify` whole, and is then
 * re-indented for the depth it sits at. That is safe because the engine's
 * output never holds a raw newline inside a string (it escapes them), so every
 * newline in it is layout.
 *
 * The output is exactly `JSON.stringify(root, null, indent)`, with the line
 * ending, byte-order mark and final newline of the original file (see
 * text-style.ts). NDJSON is written one compact record per line.
 */

import { countNodesUpTo, isContainer } from './flatten';
import { DocumentFormat } from './load-json';
import { TextStyle } from './text-style';

/** Pieces are handed out once they reach about this many characters. */
export const SERIALIZE_CHUNK_CHARS = 1 << 20;

/** A subtree of at most this many nodes is serialised by the engine in one call. */
export const NATIVE_MAX_NODES = 50_000;

export interface SerializeOptions {
  readonly format: DocumentFormat;
  readonly style: TextStyle;
  /** For tests. */
  readonly chunkChars?: number;
  /** For tests: forces the walk through smaller containers. */
  readonly nativeMaxNodes?: number;
}

interface Frame {
  readonly container: object;
  readonly keys: string[] | null;
  readonly n: number;
  readonly depth: number;
  i: number;
}

/** The document as text, in pieces. Concatenated, they are the whole file. */
export function* serializeDocument(root: unknown, options: SerializeOptions): Generator<string> {
  const { style } = options;
  const chunkChars = options.chunkChars ?? SERIALIZE_CHUNK_CHARS;
  const nativeMax = options.nativeMaxNodes ?? NATIVE_MAX_NODES;
  const ndjson = options.format === 'ndjson' && Array.isArray(root);
  const indent = ndjson ? '' : style.indent;
  const eol = style.eol;

  let parts: string[] = [];
  let size = 0;
  const emit = (text: string): void => {
    parts.push(text);
    size += text.length;
  };
  const flush = (): string => {
    const out = parts.join('');
    parts = [];
    size = 0;
    return out;
  };

  // Indentation for each depth, built once: `repeat` per line would allocate.
  const prefixes: string[] = [''];
  const prefix = (depth: number): string => {
    while (prefixes.length <= depth) prefixes.push(prefixes[prefixes.length - 1] + indent);
    return prefixes[depth];
  };

  /** One value at `depth`, by the engine. Re-indented, and with the file's line ending. */
  const native = (value: unknown, depth: number): string => {
    const text = JSON.stringify(value, null, indent) ?? 'null';
    if (indent === '' || (depth === 0 && eol === '\n')) return text;
    return text.replaceAll('\n', eol + prefix(depth));
  };

  const small = (value: unknown): boolean =>
    !isContainer(value) || countNodesUpTo(value, nativeMax) <= nativeMax;

  /** Write `value`, walking only through the containers too large for one call. */
  function* value(start: unknown, depth: number): Generator<string> {
    if (small(start)) {
      emit(native(start, depth));
      if (size >= chunkChars) yield flush();
      return;
    }
    const frame = (container: object, at: number): Frame => {
      const keys = Array.isArray(container) ? null : Object.keys(container);
      const n = keys ? keys.length : (container as unknown[]).length;
      emit(keys ? '{' : '[');
      return { container, keys, n, depth: at, i: 0 };
    };
    const stack: Frame[] = [frame(start as object, depth)];
    const colon = indent === '' ? ':' : ': ';

    while (stack.length > 0) {
      const f = stack[stack.length - 1];
      if (f.i >= f.n) {
        if (f.n > 0 && indent !== '') emit(eol + prefix(f.depth));
        emit(f.keys ? '}' : ']');
        stack.pop();
        continue;
      }
      if (f.i > 0) emit(',');
      if (indent !== '') emit(eol + prefix(f.depth + 1));
      const key = f.keys ? f.keys[f.i] : f.i;
      if (f.keys) emit(JSON.stringify(key) + colon);
      const child = (f.container as Record<string | number, unknown>)[key];
      f.i++;
      if (small(child)) emit(native(child, f.depth + 1));
      else stack.push(frame(child as object, f.depth + 1));
      if (size >= chunkChars) yield flush();
    }
  }

  if (style.bom) emit('﻿');

  if (ndjson) {
    const records = root as unknown[];
    for (let i = 0; i < records.length; i++) {
      if (i > 0) emit(eol);
      yield* value(records[i], 0);
    }
    if (records.length > 0 && style.finalNewline) emit(eol);
  } else {
    yield* value(root, 0);
    if (style.finalNewline) emit(eol);
  }

  if (size > 0) yield flush();
}
