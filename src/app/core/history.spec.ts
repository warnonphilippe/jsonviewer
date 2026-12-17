import { Edit } from './edit';
import { EditHistory, HistoryEntry } from './history';

const entry = (n: number): HistoryEntry => ({
  edit: { kind: 'set', parent: null, key: '', before: n - 1, after: n } as Edit,
  path: [],
});

describe('EditHistory', () => {
  it('starts clean, with nothing to undo or redo', () => {
    const history = new EditHistory();
    expect(history.dirty).toBe(false);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);
    expect(history.undo()).toBeNull();
    expect(history.redo()).toBeNull();
  });

  it('undoes in reverse and redoes in order', () => {
    const history = new EditHistory();
    history.record(entry(1));
    history.record(entry(2));
    expect(history.undo()).toEqual(entry(2));
    expect(history.undo()).toEqual(entry(1));
    expect(history.redo()).toEqual(entry(1));
    expect(history.redo()).toEqual(entry(2));
    expect(history.canRedo).toBe(false);
  });

  it('is clean again once undone back to the saved state', () => {
    const history = new EditHistory();
    history.record(entry(1));
    expect(history.dirty).toBe(true);
    history.undo();
    expect(history.dirty).toBe(false);
    history.redo();
    expect(history.dirty).toBe(true);
    history.markSaved();
    expect(history.dirty).toBe(false);
    history.undo();
    expect(history.dirty).toBe(true);
  });

  it('drops what could be redone when a new edit is made', () => {
    const history = new EditHistory();
    history.record(entry(1));
    history.undo();
    history.record(entry(2));
    expect(history.canRedo).toBe(false);
  });

  it('never calls the document clean once the saved state is unreachable', () => {
    const history = new EditHistory();
    history.record(entry(1));
    history.markSaved();
    history.undo();
    // The saved state was "after edit 1"; edit 2 replaces it for good.
    history.record(entry(2));
    expect(history.dirty).toBe(true);
    history.undo();
    expect(history.dirty).toBe(true);
  });

  it('forgets the oldest edits past its limit', () => {
    const history = new EditHistory(2);
    history.record(entry(1));
    history.record(entry(2));
    history.record(entry(3));
    expect(history.undo()).toEqual(entry(3));
    expect(history.undo()).toEqual(entry(2));
    expect(history.undo()).toBeNull();
    // The loaded state went with edit 1: undoing everything is not "saved".
    expect(history.dirty).toBe(true);
  });

  it('keeps the saved mark aligned when old edits are forgotten', () => {
    const history = new EditHistory(2);
    history.record(entry(1));
    history.record(entry(2));
    history.markSaved();
    history.record(entry(3));
    history.undo();
    expect(history.dirty).toBe(false);
  });
});
