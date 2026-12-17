/**
 * Editing, as the tree offers it: a value or a key edited in its row, a node
 * edited as JSON text, a member added, duplicated or deleted, and undo.
 *
 * This is where a row becomes a place in the graph -- the container that
 * holds it and the key it has there -- and where an edit, once applied, is
 * followed by moving the cursor to what changed. The edit itself is the
 * document store's (see `JsonDocumentStore.apply`).
 *
 * Only the data view edits: the structure view describes positions shared by
 * many values, and has none of its own to change.
 */

import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { JsonDocumentStore } from './json-document.store';
import { ViewerStore } from './viewer.store';
import { ToastStore } from './toast.store';
import {
  Edit,
  JsonObject,
  Key,
  freshKey,
  insertEdit,
  parseInlineValue,
  removeEdit,
  renameProblem,
  setEdit,
  unsafeIntegerProblem,
} from '../core/edit';
import { countNodesUpTo, isContainer } from '../core/flatten';
import { keyPath, toJsAccessor } from '../core/path';
import { describeSize, parseJsonText } from '../core/load-json';

/** A value or a key being edited in its row. */
export interface InlineEdit {
  readonly index: number;
  readonly field: 'key' | 'value';
  readonly draft: string;
  /** Why the draft cannot be applied, shown under the field. */
  readonly error: string | null;
}

/** A node being edited as JSON text, in a dialog. */
export interface JsonEdit {
  readonly keys: readonly Key[];
  /** The node's path, for the dialog's title. */
  readonly label: string;
  readonly text: string;
  readonly error: string | null;
}

/** Edit-as-JSON refuses the nodes that copying a subtree refuses, for the same reason. */
export const JSON_EDIT_MAX_NODES = 200_000;
export const JSON_EDIT_MAX_CHARS = 8 * 1024 * 1024;

/** Where a node sits: the container holding it, its key there, and the paths. */
interface Place {
  /** Null for a scalar document, which is its own root. */
  readonly parent: object | null;
  readonly key: Key;
  readonly value: unknown;
  /** Key path of the node. */
  readonly keys: readonly Key[];
  /** Key path of its container. */
  readonly path: readonly Key[];
}

/** Provided per tab, never at the root: see `TabsStore`. */
@Injectable()
export class EditorStore {
  private readonly doc = inject(JsonDocumentStore);
  private readonly store = inject(ViewerStore);
  private readonly toast = inject(ToastStore);

  readonly inline = signal<InlineEdit | null>(null);
  readonly jsonEdit = signal<JsonEdit | null>(null);

  /** The data view of a loaded document, while no save is writing it out. */
  readonly enabled = computed(() => this.doc.editable() && this.store.view() === 'data');

  constructor() {
    // An edit in progress belongs to the document and the view it started in.
    effect(() => {
      this.doc.loadId();
      this.store.view();
      untracked(() => {
        this.inline.set(null);
        this.jsonEdit.set(null);
      });
    });
  }

  // --- what a row allows ------------------------------------------------------

  /** The place of a row's node, or null when that row cannot be edited. */
  placeOf(index: number): Place | null {
    if (!this.enabled()) return null;
    const rows = this.store.rows();
    const row = rows[index];
    if (!row || row.kind === 'more') return null;
    return this.placeAt(keyPath(rows, index));
  }

  canEdit(index: number): boolean {
    return this.placeOf(index) !== null;
  }

  /** Only object members have a name to change. */
  canRename(index: number): boolean {
    const place = this.placeOf(index);
    return !!place && place.parent !== null && !Array.isArray(place.parent);
  }

  canAddInto(index: number): boolean {
    return isContainer(this.placeOf(index)?.value);
  }

  /** A scalar document is its own root: there is nothing to remove it from. */
  canRemove(index: number): boolean {
    return this.placeOf(index)?.parent != null;
  }

  // --- editing in the row ------------------------------------------------------

  /**
   * Edit a row's value. A scalar is edited in its row; a container, or a
   * string with line breaks -- which a one-line field would flatten -- opens
   * the JSON editor instead.
   */
  editValue(index: number): void {
    const place = this.placeOf(index);
    if (!place) return;
    const value = place.value;
    if (isContainer(value) || (typeof value === 'string' && /[\r\n]/.test(value))) {
      this.openJson(index);
      return;
    }
    this.jsonEdit.set(null);
    this.store.goToRow(index);
    this.inline.set({
      index,
      field: 'value',
      draft: typeof value === 'string' ? value : JSON.stringify(value),
      error: null,
    });
  }

  rename(index: number): void {
    if (!this.canRename(index)) return;
    const place = this.placeOf(index)!;
    this.jsonEdit.set(null);
    this.store.goToRow(index);
    this.inline.set({ index, field: 'key', draft: String(place.key), error: null });
  }

  /**
   * Keep what is typed in a field. Only for the edit that field belongs to:
   * an event from a field on its way out must not leak into the next edit.
   */
  setDraft(index: number, field: InlineEdit['field'], text: string): void {
    this.inline.update((editing) =>
      editing && editing.index === index && editing.field === field
        ? { ...editing, draft: text, error: null }
        : editing,
    );
  }

  cancelInline(): void {
    this.inline.set(null);
  }

  /**
   * Apply what was typed. Returns false when it cannot be applied: the field
   * then stays open with the reason under it.
   */
  commitInline(): boolean {
    const editing = this.inline();
    if (!editing) return true;
    const place = this.placeOf(editing.index);
    if (!place) {
      this.inline.set(null);
      return true;
    }

    if (editing.field === 'key') {
      const from = String(place.key);
      const to = editing.draft;
      const problem = renameProblem(place.parent as JsonObject, from, to);
      if (problem) {
        this.inline.set({ ...editing, error: problem });
        return false;
      }
      this.inline.set(null);
      if (to !== from) {
        this.applyAndLand({ kind: 'rename', parent: place.parent as JsonObject, from, to }, place.path);
      }
      return true;
    }

    const parsed = parseInlineValue(editing.draft, place.value);
    if (!parsed.ok) {
      this.inline.set({ ...editing, error: parsed.message });
      return false;
    }
    this.inline.set(null);
    if (!Object.is(parsed.value, place.value)) {
      this.applyAndLand(setEdit(this.doc.root(), place.parent, place.key, parsed.value), place.path);
    }
    return true;
  }

  // --- editing as JSON -----------------------------------------------------------

  /** Open a node in the JSON editor, unless it is too large to edit as text. */
  openJson(index: number): void {
    const place = this.placeOf(index);
    if (!place) return;
    if (countNodesUpTo(place.value, JSON_EDIT_MAX_NODES) > JSON_EDIT_MAX_NODES) {
      this.toast.show(
        `That node has over ${JSON_EDIT_MAX_NODES.toLocaleString()} nodes — too large to edit ` +
          `as text. Edit a node further down.`,
      );
      return;
    }
    const text = JSON.stringify(place.value, null, 2) ?? 'null';
    if (text.length > JSON_EDIT_MAX_CHARS) {
      this.toast.show(
        `That node is ${describeSize(text.length)} — too large to edit as text. ` +
          `Edit a node further down.`,
      );
      return;
    }
    this.inline.set(null);
    this.store.goToRow(index);
    this.jsonEdit.set({
      keys: place.keys,
      label: this.doc.root() === place.value ? 'root' : toJsAccessor(place.keys),
      text,
      error: null,
    });
  }

  /** Apply the JSON editor's text. Returns false, with the reason shown, when it is not valid. */
  applyJson(text: string): boolean {
    const editing = this.jsonEdit();
    if (!editing) return true;
    const parsed = parseJsonText(text);
    if (!parsed.ok) {
      const error = parsed.error.kind === 'empty' ? 'Type a JSON value.' : parsed.error.message;
      this.jsonEdit.set({ ...editing, text, error });
      return false;
    }
    const unsafe = unsafeIntegerProblem(parsed.value);
    if (unsafe) {
      this.jsonEdit.set({ ...editing, text, error: unsafe });
      return false;
    }
    const place = this.placeAt(editing.keys);
    this.jsonEdit.set(null);
    if (!place) {
      this.toast.show('That node no longer exists');
      return true;
    }
    if (JSON.stringify(parsed.value) !== JSON.stringify(place.value)) {
      this.applyAndLand(setEdit(this.doc.root(), place.parent, place.key, parsed.value), place.path);
    }
    return true;
  }

  cancelJson(): void {
    this.jsonEdit.set(null);
  }

  // --- adding and removing ---------------------------------------------------------

  /** Add a member at the end of the container on this row, and start editing it. */
  addInto(index: number): void {
    const place = this.placeOf(index);
    if (place && isContainer(place.value)) this.addAt(place.keys);
  }

  /** Add a member at the end of the document's root container -- the only way into an empty one. */
  addToRoot(): void {
    if (this.enabled() && isContainer(this.doc.root())) this.addAt([]);
  }

  canAddToRoot(): boolean {
    return this.enabled() && isContainer(this.doc.root());
  }

  private addAt(keys: readonly Key[]): void {
    const root = this.doc.root();
    const container = keys.length === 0 ? root : this.placeAt(keys)?.value;
    if (!isContainer(container)) return;
    const edit = Array.isArray(container)
      ? insertEdit(container, container.length, null)
      : insertEdit(container, freshKey(container as JsonObject), null);
    if (!this.apply(edit, keys)) return;
    const landed = this.store.revealKeys([...keys, edit.kind === 'insert' ? edit.key : 0]);
    if (landed < 0) return;
    // A new member is a placeholder: go straight to naming it, or to its value.
    if (Array.isArray(container)) this.editValue(landed);
    else this.rename(landed);
  }

  /** Insert a copy of the node right after it. */
  duplicate(index: number): void {
    const place = this.placeOf(index);
    if (!place || place.parent === null) return;
    const copy = structuredClone(place.value);
    if (Array.isArray(place.parent)) {
      const at = Number(place.key) + 1;
      this.applyAndLand(insertEdit(place.parent, at, copy, at), place.path);
      return;
    }
    const parent = place.parent as JsonObject;
    const key = freshKey(parent, `${String(place.key)} copy`);
    const position = Object.keys(parent).indexOf(String(place.key)) + 1;
    const edit = insertEdit(parent, key, copy, position);
    if (!this.apply(edit, place.path)) return;
    const landed = this.store.revealKeys([...place.path, key]);
    if (landed >= 0) this.rename(landed);
  }

  remove(index: number): void {
    const place = this.placeOf(index);
    if (!place || place.parent === null) return;
    this.applyAndLand(removeEdit(place.parent, place.key), place.path);
  }

  // --- undo ----------------------------------------------------------------------

  undo(): void {
    this.inline.set(null);
    const applied = this.doc.undo();
    if (applied) this.land(applied.edit, applied.path);
    else if (this.doc.saving() !== null) this.toast.show('Wait for the save to finish');
  }

  redo(): void {
    this.inline.set(null);
    const applied = this.doc.redo();
    if (applied) this.land(applied.edit, applied.path);
    else if (this.doc.saving() !== null) this.toast.show('Wait for the save to finish');
  }

  // --- plumbing ------------------------------------------------------------------

  /** The place at a key path, read from the graph itself rather than from the rows. */
  private placeAt(keys: readonly Key[]): Place | null {
    const root = this.doc.root();
    if (root === undefined) return null;
    if (!isContainer(root)) {
      return keys.length <= 1 ? { parent: null, key: '', value: root, keys, path: [] } : null;
    }
    // The root container has no row of its own: it is the tree.
    if (keys.length === 0) return null;
    let parent: unknown = root;
    for (const key of keys.slice(0, -1)) {
      if (!isContainer(parent)) return null;
      parent = (parent as Record<Key, unknown>)[key];
    }
    const key = keys[keys.length - 1];
    if (!isContainer(parent) || !Object.prototype.hasOwnProperty.call(parent, key)) return null;
    return {
      parent,
      key,
      value: (parent as Record<Key, unknown>)[key],
      keys,
      path: keys.slice(0, -1),
    };
  }

  private apply(edit: Edit, path: readonly Key[]): boolean {
    if (this.doc.apply(edit, path)) return true;
    this.toast.show('Wait for the save to finish before editing');
    return false;
  }

  private applyAndLand(edit: Edit, path: readonly Key[]): void {
    if (this.apply(edit, path)) this.land(edit, path);
  }

  /** Put the cursor where an edit -- or its undoing -- changed the document. */
  private land(edit: Edit, path: readonly Key[]): void {
    switch (edit.kind) {
      case 'set':
        if (edit.parent === null) this.store.goToRow(0);
        else this.store.revealKeys([...path, edit.key]);
        return;
      case 'rename':
        this.store.revealKeys([...path, edit.to]);
        return;
      case 'insert':
        this.store.revealKeys([...path, edit.key]);
        return;
      case 'remove': {
        // On the member that took its place, else the one before, else the container.
        const parent = edit.parent;
        const names = Array.isArray(parent) ? null : Object.keys(parent);
        const count = names ? names.length : (parent as unknown[]).length;
        if (count > 0) {
          const at = Math.min(edit.position, count - 1);
          this.store.revealKeys([...path, names ? names[at] : at]);
        } else if (path.length > 0) {
          this.store.revealKeys(path);
        } else {
          this.store.focusIndex.set(-1);
        }
        return;
      }
    }
  }
}
