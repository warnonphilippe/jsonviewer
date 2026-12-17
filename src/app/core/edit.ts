/**
 * Editing the parsed graph, in place.
 *
 * The parsed value *is* the tree (see flatten.ts), so an edit changes that
 * value directly: a member is set, renamed, inserted or removed inside the
 * container that holds it. Nothing is copied, so every other container keeps
 * its identity -- and with it its expansion state, which is keyed by identity.
 *
 * Every edit is a plain record that carries what it needs to be undone:
 * `invertEdit` turns it into its opposite, and applying an edit then its
 * inverse leaves the graph exactly as it was, key order included.
 *
 * Key order. An object keeps the order its keys were inserted in, so a member
 * renamed or put back at a position is re-inserted with every member after
 * it. One exception is JavaScript's, not ours: keys that look like array
 * indices ("0", "17") always come first, in numeric order, whatever we do.
 */

import { isContainer } from './flatten';

export type Key = string | number;

/** A plain object, as `JSON.parse` builds them. */
export type JsonObject = Record<string, unknown>;

export type Edit =
  /** Replace the value of a member. `parent` null means the document itself. */
  | {
      readonly kind: 'set';
      readonly parent: object | null;
      readonly key: Key;
      readonly before: unknown;
      readonly after: unknown;
    }
  /** Rename an object member, keeping its place among the others. */
  | {
      readonly kind: 'rename';
      readonly parent: JsonObject;
      readonly from: string;
      readonly to: string;
    }
  /**
   * Add a member: at index `position` of an array (`key` is the same number),
   * or as `key` at `position` among an object's keys.
   */
  | {
      readonly kind: 'insert';
      readonly parent: object;
      readonly key: Key;
      readonly position: number;
      readonly value: unknown;
    }
  /** Remove a member. `position` and `value` are what an undo puts back. */
  | {
      readonly kind: 'remove';
      readonly parent: object;
      readonly key: Key;
      readonly position: number;
      readonly value: unknown;
    };

/**
 * Apply an edit. Returns the document root, which only a `set` on the root
 * itself replaces; every other edit changes the graph in place.
 */
export function applyEdit(root: unknown, edit: Edit): unknown {
  switch (edit.kind) {
    case 'set':
      if (edit.parent === null) return edit.after;
      (edit.parent as Record<Key, unknown>)[edit.key] = edit.after;
      return root;
    case 'rename':
      renameKey(edit.parent, edit.from, edit.to);
      return root;
    case 'insert':
      if (Array.isArray(edit.parent)) edit.parent.splice(edit.position, 0, edit.value);
      else placeKey(edit.parent as JsonObject, String(edit.key), edit.value, edit.position);
      return root;
    case 'remove':
      if (Array.isArray(edit.parent)) edit.parent.splice(edit.position, 1);
      else delete (edit.parent as JsonObject)[String(edit.key)];
      return root;
  }
}

/** The edit that undoes this one. */
export function invertEdit(edit: Edit): Edit {
  switch (edit.kind) {
    case 'set':
      return { ...edit, before: edit.after, after: edit.before };
    case 'rename':
      return { ...edit, from: edit.to, to: edit.from };
    case 'insert':
      return { ...edit, kind: 'remove' };
    case 'remove':
      return { ...edit, kind: 'insert' };
  }
}

// --- building edits ------------------------------------------------------

/** Replace the value at `key` in `parent`, or the whole document when `parent` is null. */
export function setEdit(root: unknown, parent: object | null, key: Key, after: unknown): Edit {
  const before = parent === null ? root : (parent as Record<Key, unknown>)[key];
  return { kind: 'set', parent, key, before, after };
}

/** Remove the member `key` of `parent`. */
export function removeEdit(parent: object, key: Key): Edit {
  const position = Array.isArray(parent)
    ? Number(key)
    : Object.keys(parent).indexOf(String(key));
  const value = (parent as Record<Key, unknown>)[key];
  return { kind: 'remove', parent, key, position, value };
}

/** Add `value` to an array at `position`, or to an object as `key` at `position`. */
export function insertEdit(parent: object, key: Key, value: unknown, position?: number): Edit {
  if (Array.isArray(parent)) {
    const at = position ?? parent.length;
    return { kind: 'insert', parent, key: at, position: at, value };
  }
  const at = position ?? Object.keys(parent).length;
  return { kind: 'insert', parent, key: String(key), position: at, value };
}

/**
 * Why `from` cannot be renamed `to` in this object, or null when it can.
 * Renaming onto an existing key would silently drop that member.
 */
export function renameProblem(parent: JsonObject, from: string, to: string): string | null {
  if (from === to) return null;
  if (Object.prototype.hasOwnProperty.call(parent, to)) {
    return `A key named ${JSON.stringify(to)} already exists here.`;
  }
  return null;
}

/** A key not yet used in this object: `key`, then `key 2`, `key 3`... */
export function freshKey(parent: JsonObject, base = 'key'): string {
  if (!Object.prototype.hasOwnProperty.call(parent, base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!Object.prototype.hasOwnProperty.call(parent, candidate)) return candidate;
  }
}

// --- reading what was typed ------------------------------------------------

export type ParsedValue =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string };

/**
 * Read what was typed into a value's inline editor.
 *
 * A string stays a string: what is typed is its text, without quotes. Any
 * other value is read as JSON, so `42`, `true`, `null`, `"text"` or even a
 * small `{...}` all work -- which is also how a null or a number becomes a
 * string. A string that should become something else goes through "Edit as
 * JSON", where the quotes are visible.
 */
export function parseInlineValue(text: string, current: unknown): ParsedValue {
  if (typeof current === 'string') return { ok: true, value: text };
  const source = text.trim();
  if (source === '') {
    return { ok: false, message: 'Type a JSON value: a number, true, false, null or "text".' };
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return {
      ok: false,
      message: /^[^"{[\-0-9tfn]/.test(source)
        ? 'Not a JSON value. Put text in double quotes: "…"'
        : 'Not a valid JSON value.',
    };
  }
  const unsafe = unsafeIntegerProblem(value);
  return unsafe ? { ok: false, message: unsafe } : { ok: true, value };
}

/**
 * Integers beyond 2^53 cannot be held exactly by a JavaScript number: they are
 * rounded when parsed, and would be written back rounded. Refuse them where
 * they are typed, rather than store a value that is not the one the user meant.
 */
export function unsafeIntegerProblem(value: unknown): string | null {
  return countUnsafeIntegers(value, 1) > 0
    ? 'This contains an integer too large to keep exactly (above 2^53). Store it as a string.'
    : null;
}

/**
 * How many numbers in `value` are integers outside the safe range, up to `cap`.
 *
 * Such a number may have been rounded by `JSON.parse` -- 12345678901234567891
 * reads as 12345678901234567000 -- and saving would write the rounded value.
 * Whether it actually was cannot be known once parsed, so this only counts the
 * candidates: the long integers ids are made of. From 1e21 up a number is
 * written with an exponent, as such a value almost certainly was to begin
 * with, and is left out.
 */
export function countUnsafeIntegers(value: unknown, cap = Number.POSITIVE_INFINITY): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0 && count < cap) {
    const v = stack.pop();
    if (typeof v === 'number') {
      if (isUnsafeInteger(v)) count++;
    } else if (Array.isArray(v)) {
      for (const child of v) if (typeof child === 'number' || isContainer(child)) stack.push(child);
    } else if (isContainer(v)) {
      for (const key of Object.keys(v)) {
        const child = (v as JsonObject)[key];
        if (typeof child === 'number' || isContainer(child)) stack.push(child);
      }
    }
  }
  return count;
}

function isUnsafeInteger(v: number): boolean {
  const magnitude = Math.abs(v);
  return Number.isInteger(v) && magnitude > Number.MAX_SAFE_INTEGER && magnitude < 1e21;
}

// --- key order ---------------------------------------------------------------

/** Set `key` at `position` among the object's keys, moving the later ones after it. */
function placeKey(obj: JsonObject, key: string, value: unknown, position: number): void {
  const later = Object.keys(obj)
    .slice(position)
    .map((k) => [k, obj[k]] as const);
  for (const [k] of later) delete obj[k];
  obj[key] = value;
  for (const [k, v] of later) obj[k] = v;
}

/** Rename a key where it stands: it and every key after it are re-inserted in order. */
function renameKey(obj: JsonObject, from: string, to: string): void {
  if (from === to) return;
  const keys = Object.keys(obj);
  const at = keys.indexOf(from);
  if (at < 0) return;
  const value = obj[from];
  const later = keys.slice(at + 1).map((k) => [k, obj[k]] as const);
  delete obj[from];
  for (const [k] of later) delete obj[k];
  obj[to] = value;
  for (const [k, v] of later) obj[k] = v;
}
