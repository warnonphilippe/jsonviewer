import {
  Edit,
  JsonObject,
  applyEdit,
  countUnsafeIntegers,
  freshKey,
  insertEdit,
  invertEdit,
  parseInlineValue,
  removeEdit,
  renameProblem,
  setEdit,
} from './edit';

/** Apply, check, undo, check that nothing at all changed -- key order included. */
function roundTrip(root: unknown, edit: Edit, check: (after: unknown) => void): void {
  const before = JSON.stringify(root);
  const after = applyEdit(root, edit);
  check(after);
  const restored = applyEdit(after, invertEdit(edit));
  expect(JSON.stringify(restored)).toBe(before);
}

describe('applyEdit and invertEdit', () => {
  it('sets a member in place, keeping the container itself', () => {
    const inner = { a: 1, b: 2 };
    const root = { inner };
    roundTrip(root, setEdit(root, inner, 'a', 'one'), (after) => {
      expect(after).toBe(root);
      expect(root.inner).toBe(inner);
      expect(inner).toEqual({ a: 'one', b: 2 });
    });
  });

  it('replaces the document itself when the parent is null', () => {
    const edit = setEdit(42, null, '', { now: 'an object' });
    expect(applyEdit(42, edit)).toEqual({ now: 'an object' });
    expect(applyEdit({ now: 'an object' }, invertEdit(edit))).toBe(42);
  });

  it('renames a key where it stands', () => {
    const root: JsonObject = { a: 1, b: 2, c: 3 };
    roundTrip(root, { kind: 'rename', parent: root, from: 'b', to: 'beta' }, () => {
      expect(Object.keys(root)).toEqual(['a', 'beta', 'c']);
      expect(root['beta']).toBe(2);
    });
  });

  it('inserts into an array at a position, and takes it out again', () => {
    const list = [1, 2, 3];
    roundTrip(list, insertEdit(list, 0, 'x', 1), () => {
      expect(list).toEqual([1, 'x', 2, 3]);
    });
  });

  it('appends to an array by default', () => {
    const list = [1];
    applyEdit(list, insertEdit(list, 0, 2));
    expect(list).toEqual([1, 2]);
  });

  it('inserts an object member at a position', () => {
    const root: JsonObject = { a: 1, c: 3 };
    roundTrip(root, insertEdit(root, 'b', 2, 1), () => {
      expect(Object.keys(root)).toEqual(['a', 'b', 'c']);
    });
  });

  it('removes a member and puts it back where it was', () => {
    const root: JsonObject = { a: 1, b: { deep: true }, c: 3 };
    const b = root['b'];
    const edit = removeEdit(root, 'b');
    expect(edit).toMatchObject({ kind: 'remove', position: 1, value: b });
    roundTrip(root, edit, () => {
      expect(Object.keys(root)).toEqual(['a', 'c']);
    });
    // The very same object is put back, not a copy.
    expect(root['b']).toBe(b);
  });

  it('removes an array element by index', () => {
    const list = ['a', 'b', 'c'];
    roundTrip(list, removeEdit(list, 1), () => {
      expect(list).toEqual(['a', 'c']);
    });
  });

  it('undoes a sequence of edits in reverse, back to the original', () => {
    const root: JsonObject = { rows: [{ id: 1 }, { id: 2 }], name: 'x' };
    const original = JSON.stringify(root);
    const rows = root['rows'] as JsonObject[];
    const edits: Edit[] = [];
    const run = (edit: Edit) => {
      applyEdit(root, edit);
      edits.push(edit);
    };
    run(setEdit(root, rows[0], 'id', 10));
    run(insertEdit(rows, 0, { id: 3 }));
    run({ kind: 'rename', parent: root, from: 'name', to: 'title' });
    run(removeEdit(rows, 0));
    for (const edit of edits.reverse()) applyEdit(root, invertEdit(edit));
    expect(JSON.stringify(root)).toBe(original);
  });
});

describe('renameProblem', () => {
  it('refuses a name that would overwrite another member', () => {
    expect(renameProblem({ a: 1, b: 2 }, 'a', 'b')).toMatch(/already exists/);
  });

  it('accepts a new name, and renaming to the same name', () => {
    expect(renameProblem({ a: 1 }, 'a', 'z')).toBeNull();
    expect(renameProblem({ a: 1 }, 'a', 'a')).toBeNull();
  });
});

describe('freshKey', () => {
  it('numbers the base name until it is free', () => {
    expect(freshKey({})).toBe('key');
    expect(freshKey({ key: 1, 'key 2': 2 })).toBe('key 3');
    expect(freshKey({ id: 1 }, 'id')).toBe('id 2');
  });
});

describe('parseInlineValue', () => {
  it('keeps a string a string, quotes and all', () => {
    expect(parseInlineValue('42', 'old')).toEqual({ ok: true, value: '42' });
    expect(parseInlineValue('"quoted"', 'old')).toEqual({ ok: true, value: '"quoted"' });
    expect(parseInlineValue('', 'old')).toEqual({ ok: true, value: '' });
  });

  it('reads anything else as JSON', () => {
    expect(parseInlineValue(' 42 ', 1)).toEqual({ ok: true, value: 42 });
    expect(parseInlineValue('true', null)).toEqual({ ok: true, value: true });
    expect(parseInlineValue('"now text"', null)).toEqual({ ok: true, value: 'now text' });
    expect(parseInlineValue('{"a":1}', 0)).toEqual({ ok: true, value: { a: 1 } });
  });

  it('says to quote a bare word', () => {
    const result = parseInlineValue('hello', null);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/double quotes/);
  });

  it('refuses an integer it could not keep exactly', () => {
    const result = parseInlineValue('12345678901234567891', 0);
    expect(result.ok).toBe(false);
  });

  it('refuses nothing at all for a non-string', () => {
    expect(parseInlineValue('  ', 0).ok).toBe(false);
  });
});

describe('countUnsafeIntegers', () => {
  it('counts integers beyond 2^53, anywhere in the document', () => {
    const doc = { a: 2 ** 60, b: [1, 2 ** 54, { c: -(2 ** 55) }], d: 0.5, e: Number.MAX_SAFE_INTEGER };
    expect(countUnsafeIntegers(doc)).toBe(3);
  });

  it('stops at the cap', () => {
    expect(countUnsafeIntegers([2 ** 60, 2 ** 61, 2 ** 62], 1)).toBe(1);
  });

  it('finds none in ordinary data', () => {
    expect(countUnsafeIntegers({ id: 123, price: 9.99, big: 1e300 })).toBe(0);
  });
});
