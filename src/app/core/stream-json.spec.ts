import { locateJsonError } from './json-locate-error';
import { loadJsonFile, looksLikeNdjson, parseNdjsonText } from './load-json';
import { ReadFailure, parseJsonStream, parseNdjsonStream, readTextChunks } from './stream-json';

/** The text in pieces of `size` characters, as the reader hands it out. */
async function* pieces(text: string, size: number): AsyncGenerator<string> {
  for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
}

/**
 * Thresholds a few characters wide, so a short document is promoted and
 * batched at every level, as a 600 MB one is.
 */
const TINY = { promoteAt: 8, batchAt: 16 };

async function gzip(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const compressed = new Response(text).body!.pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

async function readAll(chunks: AsyncIterable<string>): Promise<string> {
  let text = '';
  for await (const chunk of chunks) text += chunk;
  return text;
}

describe('parseJsonStream', () => {
  const DOC = {
    meta: { name: 'export', version: 3, tags: ['a', 'b'] },
    rows: Array.from({ length: 40 }, (_, i) => ({ id: i, flags: [i % 2 === 0, null], deep: { v: [i, [i]] } })),
    empty: [],
    none: {},
    '': 'empty key',
    '10': 'integer-like key',
  };

  it('builds what JSON.parse builds, however the text is cut', async () => {
    for (const text of [JSON.stringify(DOC), JSON.stringify(DOC, null, 2)]) {
      for (const size of [1, 3, 7, 64, text.length]) {
        const r = await parseJsonStream(pieces(text, size), TINY);
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.value).toEqual(JSON.parse(text));
        expect(r.charSize).toBe(text.length);
      }
    }
  });

  it('builds the same with the real thresholds', async () => {
    const text = JSON.stringify(DOC);
    const r = await parseJsonStream(pieces(text, 5));
    expect(r.ok && r.value).toEqual(DOC);
  });

  it('reads a scalar document', async () => {
    for (const text of ['  42 ', '"a string"', 'null', 'true', '-1.5e3']) {
      const r = await parseJsonStream(pieces(text, 2), TINY);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value).toEqual(JSON.parse(text));
    }
  });

  it('is not fooled by quotes, brackets and backslashes inside strings', async () => {
    const doc = ['a\\"]}', { 'k"}': '[{\\', 'x\\': ['\\\\', '"'] }, '}}]]'];
    const text = JSON.stringify(doc);
    for (const size of [1, 2, 5]) {
      const r = await parseJsonStream(pieces(text, size), TINY);
      expect(r.ok && r.value).toEqual(doc);
    }
  });

  it('keeps __proto__ as an ordinary key, as JSON.parse does', async () => {
    const text = '{"__proto__": {"polluted": [1, 2, 3, 4, 5, 6, 7, 8, 9]}, "y": 1}';
    const r = await parseJsonStream(pieces(text, 4), TINY);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const value = r.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value)).toEqual(['__proto__', 'y']);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('keeps the last of two equal keys, in the place of the first', async () => {
    const text = '{"a": [1, 2, 3, 4, 5, 6, 7, 8], "b": 2, "a": 3}';
    const r = await parseJsonStream(pieces(text, 3), TINY);
    expect(r.ok && JSON.stringify(r.value)).toBe(JSON.stringify(JSON.parse(text)));
  });

  it('reports an error at its line and column in the whole file, not in the piece', async () => {
    const records = Array.from({ length: 30 }, (_, i) => `  {"id": ${i}},`);
    const text = '[\n' + records.join('\n') + '\n  {"id": tru},\n  {"id": 31}\n]';
    const r = await parseJsonStream(pieces(text, 9), TINY);
    expect(r.ok).toBe(false);
    if (r.ok || r.empty) return;
    const whole = locateJsonError(text)!;
    expect(r.location.line).toBe(32);
    expect([r.location.offset, r.location.line, r.location.column]).toEqual([
      whole.offset,
      whole.line,
      whole.column,
    ]);
    expect(r.location.expected).toBe(whole.expected);
    expect(r.location.frame).toBe(whole.frame);
  });

  it('rejects what JSON.parse rejects, at the place the locator finds', async () => {
    const broken = [
      '[1,]',
      '[1 2]',
      '[,1]',
      '{"a":1,}',
      '{"a" 1}',
      '[1]]',
      '[[1]',
      '{"a":[1,2}',
      '"abc',
      '1 2',
      '{} {}',
      '{"a":1},',
      '[{"a":1} {"b":2}]',
      'nu]ll',
      '[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14',
    ];
    for (const text of broken) {
      for (const size of [1, 4, text.length]) {
        const r = await parseJsonStream(pieces(text, size), TINY);
        expect(r.ok, text).toBe(false);
        if (r.ok || r.empty) continue;
        expect(r.location.offset, text).toBe(locateJsonError(text)!.offset);
      }
    }
  });

  it('says a blank document is empty', async () => {
    const r = await parseJsonStream(pieces('  \r\n\t ', 2), TINY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.empty).toBe(true);
  });

  it('keeps the head of a failed read, enough to tell NDJSON apart', async () => {
    const text = '{"a":1}\n{"a":2}\n';
    const r = await parseJsonStream(pieces(text, 3), TINY);
    expect(r.ok).toBe(false);
    // It stops at the second record: what it read is all it has, and enough.
    expect(r.head?.startsWith('{"a":1}\n{')).toBe(true);
    expect(looksLikeNdjson(r.head ?? '')).toBe(true);
  });
});

describe('parseNdjsonStream', () => {
  it('reads one record per line across pieces, CRLF and blank lines included', async () => {
    const text = '{"a":1}\r\n\r\n  [2, 3]\r\n"four"\r\n{"a":\n';
    const fixed = text.replace('{"a":\n', '{"a":5}\n');
    const r = await parseNdjsonStream(pieces(fixed, 3));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toEqual([{ a: 1 }, [2, 3], 'four', { a: 5 }]);
      expect(r.recordCount).toBe(4);
    }
  });

  it('reports the failing line as the whole-text parser does, frame included', async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `{"n":${i}}`);
    lines[9] = '{"n":}';
    const text = lines.join('\n') + '\n';
    const whole = parseNdjsonText(text);
    expect(whole.ok).toBe(false);
    for (const size of [2, 5, 13, text.length]) {
      const r = await parseNdjsonStream(pieces(text, size));
      expect(r.ok).toBe(false);
      if (r.ok || r.empty || whole.ok) continue;
      expect(r.location).toEqual(whole.error.location);
    }
  });

  it('says a blank document is empty', async () => {
    const r = await parseNdjsonStream(pieces('\n \n\r\n', 1));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.empty).toBe(true);
  });
});

describe('readTextChunks', () => {
  it('joins a character whose bytes fall in two pieces', async () => {
    const text = 'é☃😀"'.repeat(20);
    const file = new File([text], 'x.json');
    expect(await readAll(readTextChunks(file, { gzip: false, chunkBytes: 3 }))).toBe(text);
  });

  it('drops a leading BOM, as Blob.text() does', async () => {
    const file = new File(['﻿{"a":1}'], 'x.json');
    expect(await readAll(readTextChunks(file, { gzip: false, chunkBytes: 2 }))).toBe('{"a":1}');
  });

  it('inflates a gzip file as it reads it', async () => {
    const text = '{"a":1}\n'.repeat(500);
    const file = new File([await gzip(text)], 'x.ndjson.gz');
    const seen: number[] = [];
    const out = await readAll(
      readTextChunks(file, { gzip: true, chunkBytes: 64, onBytes: (n) => seen.push(n) }),
    );
    expect(out).toBe(text);
    expect(seen.at(-1)).toBe(file.size);
  });

  it('reports a damaged gzip file as a read failure', async () => {
    const whole = await gzip('{"a":1}\n'.repeat(50));
    const file = new File([whole.slice(0, whole.length - 12)], 'x.ndjson.gz');
    await expect(readAll(readTextChunks(file, { gzip: true, chunkBytes: 16 }))).rejects.toBeInstanceOf(
      ReadFailure,
    );
  });
});

describe('loadJsonFile, streamed', () => {
  // Every file counts as large, so these small ones take the streamed path.
  const STREAM = { streamAbove: 0 };

  it('streams a file above the threshold, and says so', async () => {
    const text = JSON.stringify({ rows: [1, 2, 3] });
    const r = await loadJsonFile(new File([text], 'big.json'), STREAM);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.streamed).toBe(true);
      expect(r.format).toBe('json');
      expect(r.value).toEqual({ rows: [1, 2, 3] });
      expect(r.charSize).toBe(text.length);
    }
  });

  it('still reads a file below it whole', async () => {
    const r = await loadJsonFile(new File(['[1]'], 'small.json'));
    expect(r.ok && r.streamed).toBe(false);
  });

  it('reads NDJSON saved as .json', async () => {
    const r = await loadJsonFile(new File(['{"a":1}\n{"a":2}\n'], 'export.json'), STREAM);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.format).toBe('ndjson');
      expect(r.recordCount).toBe(2);
    }
  });

  it('reads a single JSON document named .ndjson', async () => {
    const r = await loadJsonFile(new File(['{\n  "a": [1, 2]\n}\n'], 'x.ndjson'), STREAM);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.format).toBe('json');
      expect(r.value).toEqual({ a: [1, 2] });
    }
  });

  it('keeps the JSON error for a document that is simply broken', async () => {
    const r = await loadJsonFile(new File(['{\n  "a": tru\n}'], 'x.json'), STREAM);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe('syntax');
      expect(r.error.message).toMatch(/^Invalid JSON at line 2, column 8/);
      expect(r.error.location?.frame).toContain('"a": tru');
    }
  });

  it('keeps the NDJSON error when the name announced NDJSON', async () => {
    const r = await loadJsonFile(new File(['{"a":1}\n{"a":}\n'], 'x.ndjson'), STREAM);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/^Invalid NDJSON at line 2/);
  });

  it('streams a gzip file', async () => {
    const text = '{"id":1}\n{"id":2}\n{"id":3}\n';
    const r = await loadJsonFile(new File([await gzip(text)], 'slice.ndjson.gz'), STREAM);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.compressed).toBe(true);
      expect(r.streamed).toBe(true);
      expect(r.recordCount).toBe(3);
    }
  });

  it('streams a gzip file that records a large inflated size', async () => {
    const text = JSON.stringify(Array.from({ length: 2000 }, (_, i) => i));
    const file = new File([await gzip(text)], 'x.json.gz');
    // Small on disk, but its trailer says ~9 KB of text: past this threshold.
    const r = await loadJsonFile(file, { streamAbove: file.size + 1 });
    expect(r.ok && r.streamed).toBe(true);
  });

  it('says a gzip file that decompresses to nothing is empty', async () => {
    const r = await loadJsonFile(new File([await gzip('')], 'x.ndjson.gz'), STREAM);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe('empty');
      expect(r.error.message).toContain('gzip');
    }
  });

  it('reports a damaged gzip file as such', async () => {
    const whole = await gzip('{"a":1}\n'.repeat(50));
    const file = new File([whole.slice(0, whole.length - 12)], 'x.ndjson.gz');
    const r = await loadJsonFile(file, STREAM);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('read-failed');
  });

  it('ends its progress at 1', async () => {
    const seen: number[] = [];
    await loadJsonFile(new File(['[1,2,3]'], 'x.json'), {
      ...STREAM,
      onProgress: (fraction) => seen.push(fraction),
    });
    expect(seen.at(-1)).toBe(1);
  });

  it('stops when cancelled', async () => {
    const reading = new AbortController();
    reading.abort();
    const r = await loadJsonFile(new File(['[1,2,3]'], 'x.json'), { ...STREAM, signal: reading.signal });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('cancelled');
  });
});
