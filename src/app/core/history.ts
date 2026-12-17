/**
 * Undo and redo, and whether the document differs from what was saved.
 *
 * Linear, like every editor: a new edit after an undo discards what could
 * have been redone. Because edits are undone strictly in reverse, the graph
 * is always exactly as it was right after an entry was recorded when that
 * entry is undone -- so the key path recorded with it still leads to the
 * place it changed.
 */

import { Edit, Key } from './edit';

export interface HistoryEntry {
  readonly edit: Edit;
  /** Keys from the document root to the container the edit changed. */
  readonly path: readonly Key[];
}

/**
 * How many edits can be undone. An entry holds what it replaced or removed,
 * so an unbounded history would keep every deleted table alive forever.
 */
export const HISTORY_LIMIT = 500;

export class EditHistory {
  private readonly done: HistoryEntry[] = [];
  private readonly undone: HistoryEntry[] = [];

  /**
   * `done.length` when the document was last saved (or loaded); -1 once that
   * state can no longer be reached by undoing or redoing.
   */
  private savedAt = 0;

  constructor(private readonly limit = HISTORY_LIMIT) {}

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /** True when the document is not in the state it was saved in. */
  get dirty(): boolean {
    return this.done.length !== this.savedAt;
  }

  record(entry: HistoryEntry): void {
    // The saved state was among the edits that could have been redone: the
    // new edit discards them, and that state with them.
    if (this.savedAt > this.done.length) this.savedAt = -1;
    this.undone.length = 0;
    this.done.push(entry);
    if (this.done.length > this.limit) {
      this.done.shift();
      this.savedAt = this.savedAt > 0 ? this.savedAt - 1 : -1;
    }
  }

  /** The entry to undo -- apply the inverse of its edit -- or null. */
  undo(): HistoryEntry | null {
    const entry = this.done.pop();
    if (!entry) return null;
    this.undone.push(entry);
    return entry;
  }

  /** The entry to redo -- apply its edit again -- or null. */
  redo(): HistoryEntry | null {
    const entry = this.undone.pop();
    if (!entry) return null;
    this.done.push(entry);
    return entry;
  }

  /** The document now matches the file. */
  markSaved(): void {
    this.savedAt = this.done.length;
  }
}
