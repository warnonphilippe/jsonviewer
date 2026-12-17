import { SerializeOptions, serializeDocument } from './serialize-json';
import { TextStyle } from './text-style';

const style = (overrides: Partial<TextStyle> = {}): TextStyle => ({
  indent: '  ',
  eol: '\n',
  bom: false,
  finalNewline: false,
  ...overrides,
});

const write = (root: unknown, options: Partial<SerializeOptions> = {}): string =>
  [...serializeDocument(root, { format: 'json', style: style(), ...options })].join('');

/** Deterministic pseudo-random documents, with the awkward cases in them. */
function randomValue(seed: { n: number }, depth = 0): unknown {
  const next = () => {
    seed.n = (seed.n * 1103515245 + 12345) % 2147483648;
    return seed.n / 2147483648;
  };
  const pick = next();
  if (depth > 4 || pick < 0.4) {
    const scalars = [
      'text',
      '',
      'line\nbreak',
      'quote " and \\ backslash',
      'é ü 😀',
      0,
      -0,
      1.5,
      -12e-7,
      1e300,
      true,
      false,
      null,
    ];
    return scalars[Math.floor(next() * scalars.length)];
  }
  const size = Math.floor(next() * 6);
  if (pick < 0.7) return Array.from({ length: size }, () => randomValue(seed, depth + 1));
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < size; i++) obj[`k${i}${i % 2 ? '.dotted' : ''}`] = randomValue(seed, depth + 1);
  return obj;
}

describe('serializeDocument', () => {
  it('writes exactly what JSON.stringify writes, at every indentation', () => {
    for (let n = 1; n <= 60; n++) {
      const value = randomValue({ n });
      for (const indent of ['', '  ', '    ', '\t']) {
        const expected = JSON.stringify(value, null, indent);
        expect(write(value, { style: style({ indent }) })).toBe(expected);
        // The walk through containers must agree with the engine to the byte.
        expect(write(value, { style: style({ indent }), nativeMaxNodes: 0 })).toBe(expected);
      }
    }
  });

  it('hands out pieces that join into the same text, whatever their size', () => {
    const value = { rows: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `n${i}` })) };
    const whole = JSON.stringify(value, null, 2);
    for (const chunkChars of [1, 7, 100, 4096]) {
      const pieces = [...serializeDocument(value, {
        format: 'json',
        style: style(),
        chunkChars,
        nativeMaxNodes: 10,
      })];
      expect(pieces.join('')).toBe(whole);
      expect(pieces.length).toBeGreaterThan(1);
    }
  });

  it('writes CRLF line endings, at every depth', () => {
    const value = { a: { b: [1, { c: 2 }] }, d: [] };
    const expected = JSON.stringify(value, null, 2).replaceAll('\n', '\r\n');
    expect(write(value, { style: style({ eol: '\r\n' }) })).toBe(expected);
    expect(write(value, { style: style({ eol: '\r\n' }), nativeMaxNodes: 1 })).toBe(expected);
  });

  it('puts back the byte-order mark and the final newline', () => {
    const text = write({ a: 1 }, { style: style({ bom: true, finalNewline: true }) });
    expect(text).toBe('﻿{\n  "a": 1\n}\n');
  });

  it('writes NDJSON one compact record per line', () => {
    const records = [{ a: 1, b: [1, 2] }, 'text', { nested: { deep: true } }];
    expect(write(records, { format: 'ndjson', style: style({ finalNewline: true }) })).toBe(
      '{"a":1,"b":[1,2]}\n"text"\n{"nested":{"deep":true}}\n',
    );
    expect(
      write(records, { format: 'ndjson', style: style({ eol: '\r\n', finalNewline: false }) }),
    ).toBe('{"a":1,"b":[1,2]}\r\n"text"\r\n{"nested":{"deep":true}}');
  });

  it('writes an NDJSON record too large for one call the same way', () => {
    const big = { rows: Array.from({ length: 50 }, (_, i) => ({ i })) };
    const text = write([big, big], { format: 'ndjson', style: style(), nativeMaxNodes: 5 });
    expect(text).toBe(`${JSON.stringify(big)}\n${JSON.stringify(big)}`);
  });

  it('writes an NDJSON document with no records left as an empty file', () => {
    expect(write([], { format: 'ndjson', style: style({ finalNewline: true }) })).toBe('');
  });

  it('writes a scalar document', () => {
    expect(write('just text', { style: style({ finalNewline: true }) })).toBe('"just text"\n');
  });

  it('keeps keys that look like paths or are empty', () => {
    const value = { '': 1, 'a.b': 2, 'x/y~z': { '"q"': 3 } };
    expect(write(value, { nativeMaxNodes: 0 })).toBe(JSON.stringify(value, null, 2));
  });
});
