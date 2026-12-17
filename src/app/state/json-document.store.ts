/**
 * Owns one tab's parsed document: reading it, editing it, and saving it.
 *
 * There is one per tab (see `TabsStore`), and it is the only place that tab's
 * parsed graph lives, the only place it is changed, and the only place a file
 * is read or written. Everything downstream reads `root()` synchronously.
 *
 * Edits change the graph in place (see core/edit.ts), so `root()` keeps its
 * identity through them; what tells readers the document changed is
 * `revision()`, bumped by every edit, undo and redo.
 *
 * If a future requirement ever justifies moving the data into a Web Worker,
 * only this file changes: `open()` becomes a postMessage round trip and the
 * readers gain a Promise. Measurements say that is not worth doing today
 * (parse is ~70ms, schema ~50ms), but the seam costs nothing to keep.
 */

import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { SchemaNode, allSchemaNodes, buildSchema } from '../core/schema';
import {
  DocumentFormat,
  LoadError,
  describeSize,
  isNdjsonName,
  loadJsonFile,
  nextPaint,
} from '../core/load-json';
import { countNodes, isContainer } from '../core/flatten';
import { Edit, Key, applyEdit, countUnsafeIntegers, invertEdit } from '../core/edit';
import { EditHistory } from '../core/history';
import { DEFAULT_STYLE, TextStyle, sniffTextStyle } from '../core/text-style';
import { serializeDocument } from '../core/serialize-json';
import {
  canSaveInPlace,
  downloadBytes,
  encodeDocument,
  ensureWritable,
  pickSaveTarget,
  writeToHandle,
} from '../io/file-system';
import { ToastStore } from './toast.store';

/** An edit as applied, with the key path of the container it changed. */
export interface AppliedEdit {
  readonly edit: Edit;
  readonly path: readonly Key[];
}

/**
 * How long the structure view waits after the last edit before it is
 * rebuilt. A rebuild scans the whole document (~50 ms on the reference file),
 * so a burst of edits pays for one; showing the structure view pays at once.
 */
const SCHEMA_REBUILD_MS = 400;

/** Counting stops here: past it, the warning says "over". */
const UNSAFE_COUNT_CAP = 1000;

export type LoadPhase = 'idle' | 'reading' | 'parsing' | 'analyzing' | 'ready' | 'error';

export interface DocumentMeta {
  readonly fileName: string;
  /** JSON, or NDJSON read as an array of its records. */
  readonly format: DocumentFormat;
  /** Number of records, for NDJSON only. */
  readonly recordCount?: number;
  /** Size on disk: compressed, for a gzip file. */
  readonly byteSize: number;
  readonly charSize: number;
  /** The file was gzip-compressed and has been decompressed to be read. */
  readonly compressed: boolean;
  /** It was too large to read whole, and was read a piece at a time. */
  readonly streamed: boolean;
  readonly nodeCount: number;
  readonly schemaNodeCount: number;
  readonly readMs: number;
  readonly parseMs: number;
  readonly schemaMs: number;
}

/** The number of nodes a value adds where it stands: itself, and what is under it. */
function weight(value: unknown): number {
  return 1 + (isContainer(value) ? countNodes(value) : 0);
}

/** "NDJSON · 5,000 records", "JSON", prefixed with "gzip · " for a compressed file. */
export function describeFormat(meta: DocumentMeta): string {
  const format =
    meta.format === 'ndjson'
      ? `NDJSON · ${(meta.recordCount ?? 0).toLocaleString()} records`
      : 'JSON';
  return meta.compressed ? `gzip · ${format}` : format;
}

/** Provided per tab, never at the root: see `TabsStore`. */
@Injectable()
export class JsonDocumentStore {
  private readonly toast = inject(ToastStore);

  private readonly _phase = signal<LoadPhase>('idle');
  private readonly _fileName = signal('');
  private readonly _root = signal<unknown>(undefined);
  private readonly _schema = signal<SchemaNode | null>(null);
  private readonly _meta = signal<DocumentMeta | null>(null);
  private readonly _error = signal<LoadError | null>(null);
  private readonly _progress = signal<number | null>(null);

  readonly phase = this._phase.asReadonly();
  readonly root = this._root.asReadonly();
  readonly schema = this._schema.asReadonly();
  readonly meta = this._meta.asReadonly();
  readonly error = this._error.asReadonly();
  /** Fraction read, 0 to 1, while a large file streams in; null otherwise. */
  readonly progress = this._progress.asReadonly();

  /** Set as soon as a load starts, so a tab is named while it loads or fails. */
  readonly fileName = this._fileName.asReadonly();

  /** Where the file was opened from, when the browser says: what Save writes to. */
  private readonly _handle = signal<FileSystemFileHandle | null>(null);
  readonly handle = this._handle.asReadonly();

  /** Bumped by every load and close: a different document, not an edited one. */
  private readonly _loadId = signal(0);
  readonly loadId = this._loadId.asReadonly();

  /** Bumped by every edit, undo and redo. */
  private readonly _revision = signal(0);
  readonly revision = this._revision.asReadonly();

  /** Fraction written, 0 to 1, while a save runs; null otherwise. */
  private readonly _saving = signal<number | null>(null);
  readonly saving = this._saving.asReadonly();

  /** The structure view describes the document as it was before the last edits. */
  private readonly _schemaStale = signal(false);
  readonly schemaStale = this._schemaStale.asReadonly();

  private history = new EditHistory();
  private style: TextStyle = DEFAULT_STYLE;
  private schemaTimer: ReturnType<typeof setTimeout> | undefined;
  /** The integers-beyond-2^53 warning has been answered for this document. */
  private unsafeAnswered = false;

  /** Differs from the file. */
  readonly dirty = computed(() => {
    this._revision();
    return this._phase() === 'ready' && this.history.dirty;
  });
  readonly canUndo = computed(() => {
    this._revision();
    return this.history.canUndo;
  });
  readonly canRedo = computed(() => {
    this._revision();
    return this.history.canRedo;
  });

  /** Edits are refused while a save is writing the document out. */
  readonly editable = computed(() => this._phase() === 'ready' && this._saving() === null);

  readonly isLoading = computed(() => {
    const phase = this._phase();
    return phase === 'reading' || phase === 'parsing' || phase === 'analyzing';
  });
  readonly hasDocument = computed(() => this._phase() === 'ready');
  readonly sizeLabel = computed(() => {
    const meta = this._meta();
    return meta ? describeSize(meta.byteSize) : '';
  });

  /**
   * Bumped by every close, so a load that was overtaken -- by a close, by the
   * next file, or by the tab being torn down -- knows to drop its result.
   */
  private generation = 0;

  /** Stops the streamed read in flight, if any, when it is overtaken. */
  private reading: AbortController | null = null;

  constructor() {
    // Closing the tab destroys its injector; release the graph with it.
    inject(DestroyRef).onDestroy(() => this.close());
  }

  /**
   * Read and parse a file. `handle`, when the browser gave one, is where Save
   * writes it back; without it, Save asks where (or downloads a copy).
   */
  async open(file: File, handle: FileSystemFileHandle | null = null): Promise<void> {
    // Drop the previous document before parsing its replacement: holding both
    // graphs at once, on top of the new file's text, is how the page runs out
    // of memory unrecoverably.
    this.close();
    const generation = this.generation;
    this._fileName.set(file.name);
    this._phase.set('reading');
    await nextPaint();
    if (generation !== this.generation) return;

    const reading = new AbortController();
    this.reading = reading;
    const outcome = await loadJsonFile(file, {
      signal: reading.signal,
      onProgress: (fraction) => {
        if (generation === this.generation) this._progress.set(fraction);
      },
    });
    if (this.reading === reading) this.reading = null;
    if (generation !== this.generation) return;
    this._progress.set(null);
    if (!outcome.ok) {
      this._error.set(outcome.error);
      this._phase.set('error');
      return;
    }

    this._phase.set('analyzing');
    const style = await sniffTextStyle(file, outcome.compressed, outcome.format);
    await nextPaint();
    if (generation !== this.generation) return;

    const schemaStarted = performance.now();
    const schema = buildSchema(outcome.value);
    const schemaMs = performance.now() - schemaStarted;

    this._root.set(outcome.value);
    this._schema.set(schema);
    this._meta.set({
      fileName: file.name,
      format: outcome.format,
      recordCount: outcome.recordCount,
      byteSize: file.size,
      charSize: outcome.charSize,
      compressed: outcome.compressed,
      streamed: outcome.streamed,
      nodeCount: countNodes(outcome.value),
      schemaNodeCount: allSchemaNodes(schema).size,
      readMs: outcome.timings.readMs,
      parseMs: outcome.timings.parseMs,
      schemaMs,
    });
    this.style = style;
    this._handle.set(handle);
    this._loadId.update((id) => id + 1);
    this._phase.set('ready');
  }

  /** Release the document, so its memory can be reclaimed. */
  close(): void {
    this.generation++;
    this.reading?.abort();
    this.reading = null;
    clearTimeout(this.schemaTimer);
    this.history = new EditHistory();
    this.style = DEFAULT_STYLE;
    this.unsafeAnswered = false;
    this._progress.set(null);
    this._fileName.set('');
    this._handle.set(null);
    this._root.set(undefined);
    this._schema.set(null);
    this._schemaStale.set(false);
    this._meta.set(null);
    this._error.set(null);
    this._saving.set(null);
    this._phase.set('idle');
    this._loadId.update((id) => id + 1);
    this._revision.update((n) => n + 1);
  }

  // --- editing --------------------------------------------------------------

  /**
   * Apply an edit and record it for undo. `path` is the key path of the
   * container it changes, which is how undo finds its way back there.
   * Returns false when edits are refused -- while a save runs.
   */
  apply(edit: Edit, path: readonly Key[]): boolean {
    if (!this.editable()) return false;
    this.commit(edit);
    this.history.record({ edit, path });
    this.changed();
    return true;
  }

  /** Undo the last edit. Returns what was applied to undo it, or null. */
  undo(): AppliedEdit | null {
    if (!this.editable()) return null;
    const entry = this.history.undo();
    if (!entry) return null;
    const edit = invertEdit(entry.edit);
    this.commit(edit);
    this.changed();
    return { edit, path: entry.path };
  }

  /** Redo the last undone edit. Returns what was applied, or null. */
  redo(): AppliedEdit | null {
    if (!this.editable()) return null;
    const entry = this.history.redo();
    if (!entry) return null;
    this.commit(entry.edit);
    this.changed();
    return { edit: entry.edit, path: entry.path };
  }

  /** Rebuild the structure now, if edits have outdated it. */
  refreshSchema(): void {
    clearTimeout(this.schemaTimer);
    if (!this._schemaStale()) return;
    const root = this._root();
    if (root === undefined) return;
    const schema = buildSchema(root);
    this._schema.set(schema);
    this._meta.update((meta) => meta && { ...meta, schemaNodeCount: allSchemaNodes(schema).size });
    this._schemaStale.set(false);
  }

  private commit(edit: Edit): void {
    const root = this._root();
    const next = applyEdit(root, edit);
    if (next !== root) this._root.set(next);

    let delta = 0;
    switch (edit.kind) {
      case 'set':
        delta =
          edit.parent === null
            ? countNodes(edit.after) - countNodes(edit.before)
            : weight(edit.after) - weight(edit.before);
        break;
      case 'insert':
        delta = weight(edit.value);
        break;
      case 'remove':
        delta = -weight(edit.value);
        break;
    }
    this._meta.update(
      (meta) =>
        meta && {
          ...meta,
          nodeCount: meta.nodeCount + delta,
          recordCount:
            meta.format === 'ndjson' && Array.isArray(next) ? next.length : meta.recordCount,
        },
    );
  }

  private changed(): void {
    this._revision.update((n) => n + 1);
    this._schemaStale.set(true);
    clearTimeout(this.schemaTimer);
    this.schemaTimer = setTimeout(() => this.refreshSchema(), SCHEMA_REBUILD_MS);
  }

  // --- saving ---------------------------------------------------------------

  /**
   * Write the document back to the file it was opened from.
   *
   * Without a handle on that file -- it was opened in a browser that gives
   * none -- Save asks where to save instead, or downloads a copy where even
   * that is impossible.
   */
  async save(): Promise<void> {
    if (!this.editable()) return;
    const handle = this._handle();
    // Rewriting an unchanged file would only change its layout.
    if (handle && !this.dirty()) {
      this.toast.show('No changes to save');
      return;
    }
    if (!handle) {
      await (canSaveInPlace() ? this.saveAs() : this.download());
      return;
    }
    // First, while the key press that asked for it still counts as one.
    let allowed: boolean;
    try {
      allowed = await ensureWritable(handle);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      this.toast.show(`Not saved: no permission to write to ${handle.name}`);
      return;
    }
    await this.writeTo(handle, false);
  }

  /** Save to a file chosen in the browser's save dialog, which then becomes this tab's file. */
  async saveAs(): Promise<void> {
    if (!this.editable()) return;
    if (!canSaveInPlace()) {
      await this.download();
      return;
    }
    let target: FileSystemFileHandle | null;
    try {
      target = await pickSaveTarget(this._fileName(), this._handle());
    } catch (cause) {
      this.toast.show(`Not saved: ${describeFailure(cause)}`);
      return;
    }
    if (target) await this.writeTo(target, true);
  }

  /**
   * The layout to write a file under `name`. Saved in place, a file keeps its
   * format and layout. Saved under another name, the extension may change the
   * format: an NDJSON export saved as `.json` becomes one JSON array, and an
   * array saved as `.ndjson` becomes one record per line.
   */
  private outputFor(name: string, sameFile: boolean) {
    const meta = this._meta()!;
    if (sameFile) return { format: meta.format, style: this.style, gzip: meta.compressed };
    const plain = name.replace(/\.gz$/i, '');
    const gzip = plain !== name;
    let format: DocumentFormat = meta.format;
    if (isNdjsonName(plain)) format = Array.isArray(this._root()) ? 'ndjson' : 'json';
    else if (/\.json$/i.test(plain)) format = 'json';
    const style =
      format === meta.format
        ? this.style
        : { ...this.style, indent: format === 'json' ? DEFAULT_STYLE.indent : '' };
    return { format, style, gzip };
  }

  private async writeTo(handle: FileSystemFileHandle, saveAs: boolean): Promise<void> {
    if (!this.confirmUnsafeIntegers()) return;
    const output = this.outputFor(handle.name, !saveAs);
    const total = Math.max(1, this._meta()?.charSize ?? 1);
    let written = 0;
    this._saving.set(0);
    try {
      const pieces = serializeDocument(this._root(), output);
      const bytes = encodeDocument(pieces, output.gzip, (chars) => {
        written += chars;
        this._saving.set(Math.min(0.99, written / total));
      });
      await writeToHandle(handle, bytes);
    } catch (cause) {
      this._saving.set(null);
      this.toast.show(`Not saved: ${describeFailure(cause)}`);
      return;
    }
    this._saving.set(null);
    this.history.markSaved();

    let byteSize = this._meta()?.byteSize ?? 0;
    try {
      byteSize = (await handle.getFile()).size;
    } catch {
      // The size on disk is only shown; keep the old one.
    }
    const root = this._root();
    this._meta.update(
      (meta) =>
        meta && {
          ...meta,
          fileName: handle.name,
          byteSize,
          charSize: written,
          format: output.format,
          compressed: output.gzip,
          recordCount: output.format === 'ndjson' && Array.isArray(root) ? root.length : undefined,
        },
    );
    if (saveAs) {
      this.style = output.style;
      this._handle.set(handle);
      this._fileName.set(handle.name);
    }
    this._revision.update((n) => n + 1);
    this.toast.show(`Saved ${handle.name} — ${describeSize(byteSize)}`);
  }

  /** For the browsers that cannot write to a file: save a copy to the downloads. */
  private async download(): Promise<void> {
    if (!this.confirmUnsafeIntegers()) return;
    const meta = this._meta()!;
    const output = this.outputFor(meta.fileName, true);
    this._saving.set(0);
    try {
      await downloadBytes(
        meta.fileName,
        encodeDocument(serializeDocument(this._root(), output), output.gzip),
      );
    } catch (cause) {
      this._saving.set(null);
      this.toast.show(`Not saved: ${describeFailure(cause)}`);
      return;
    }
    this._saving.set(null);
    this.history.markSaved();
    this._revision.update((n) => n + 1);
    this.toast.show(
      `Downloaded ${meta.fileName} — this browser cannot write to the file itself`,
    );
  }

  /**
   * Warn, once per document, before writing integers that a JavaScript number
   * cannot hold exactly: they may have been rounded when the file was read.
   */
  private confirmUnsafeIntegers(): boolean {
    if (this.unsafeAnswered) return true;
    const count = countUnsafeIntegers(this._root(), UNSAFE_COUNT_CAP);
    if (count > 0) {
      const many = count >= UNSAFE_COUNT_CAP ? `Over ${UNSAFE_COUNT_CAP.toLocaleString()}` : count.toLocaleString();
      const proceed = confirm(
        `${many} integer${count === 1 ? '' : 's'} in this file ${count === 1 ? 'is' : 'are'} ` +
          `beyond 2^53, more digits than a JavaScript number holds exactly. They may have ` +
          `been rounded when the file was read, and would be written rounded. Save anyway?`,
      );
      if (!proceed) return false;
    }
    this.unsafeAnswered = true;
    return true;
  }
}

/** A save failure, in words. */
function describeFailure(cause: unknown): string {
  if (cause instanceof RangeError) return 'the browser ran out of memory writing this file.';
  if (cause instanceof DOMException) {
    if (cause.name === 'NotAllowedError') return 'the browser refused to write to this file.';
    if (cause.name === 'QuotaExceededError') return 'the disk is full.';
    if (cause.name === 'NoModificationAllowedError') {
      return 'the file is locked or read-only.';
    }
    return cause.message || cause.name;
  }
  return cause instanceof Error ? cause.message : String(cause);
}
