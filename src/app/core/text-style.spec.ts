import { detectTextStyle, sniffTextStyle } from './text-style';

const json = { format: 'json', bom: false } as const;

describe('detectTextStyle', () => {
  it('finds a two-space indentation', () => {
    const head = JSON.stringify({ a: { b: [1, 2] } }, null, 2);
    expect(detectTextStyle(head, json)).toMatchObject({ indent: '  ', eol: '\n' });
  });

  it('finds four spaces, from the shallowest indented line', () => {
    const head = JSON.stringify({ a: { b: { c: 1 } } }, null, 4);
    expect(detectTextStyle(head, json).indent).toBe('    ');
  });

  it('keeps tabs', () => {
    const head = JSON.stringify({ a: [1] }, null, '\t');
    expect(detectTextStyle(head, json).indent).toBe('\t');
  });

  it('writes a minified document compact', () => {
    expect(detectTextStyle('{"a":{"b":1}}', json)).toMatchObject({ indent: '', finalNewline: false });
    expect(detectTextStyle('{"a":{"b":1}}\n', json)).toMatchObject({ indent: '', finalNewline: true });
  });

  it('keeps CRLF line endings', () => {
    const head = JSON.stringify({ a: 1, b: 2 }, null, 2).replaceAll('\n', '\r\n');
    expect(detectTextStyle(head, json)).toMatchObject({ indent: '  ', eol: '\r\n' });
  });

  it('ignores blank lines and a last line cut short', () => {
    const head = '{\n\n   \n  "a": 1,\n  "b": {\n';
    expect(detectTextStyle(head, json).indent).toBe('  ');
  });

  it('writes NDJSON compact, whatever its lines look like', () => {
    const head = '{"a":1}\r\n{"a":2}\r\n';
    expect(detectTextStyle(head, { format: 'ndjson', bom: true })).toEqual({
      indent: '',
      eol: '\r\n',
      bom: true,
      finalNewline: true,
    });
  });

  it('takes the final newline from the caller when it is known', () => {
    const head = JSON.stringify({ a: 1 }, null, 2);
    expect(detectTextStyle(head, { ...json, finalNewline: false }).finalNewline).toBe(false);
  });
});

async function gzip(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const compressed = new Response(text).body!.pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

describe('sniffTextStyle', () => {
  it('reads the BOM, the indentation and the final newline of a plain file', async () => {
    const text = '﻿' + JSON.stringify({ a: [1, 2] }, null, 4) + '\n';
    const style = await sniffTextStyle(new Blob([text]), false, 'json');
    expect(style).toEqual({ indent: '    ', eol: '\n', bom: true, finalNewline: true });
  });

  it('sees a file that does not end with a newline', async () => {
    const text = JSON.stringify({ a: [1, 2] }, null, 2);
    const style = await sniffTextStyle(new Blob([text]), false, 'json');
    expect(style.finalNewline).toBe(false);
  });

  it('reads the head of a gzip file decompressed', async () => {
    const text = JSON.stringify({ a: [1, 2] }, null, '\t').replaceAll('\n', '\r\n');
    const style = await sniffTextStyle(new Blob([await gzip(text)]), true, 'json');
    expect(style).toMatchObject({ indent: '\t', eol: '\r\n', bom: false });
  });

  it('falls back to the default layout for a damaged gzip file', async () => {
    const style = await sniffTextStyle(new Blob([new Uint8Array([0x1f, 0x8b, 1, 2])]), true, 'json');
    expect(style.indent).toBe('  ');
  });
});
