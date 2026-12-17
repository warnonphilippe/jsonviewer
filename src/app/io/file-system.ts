/**
 * Where files come from, and where they are saved.
 *
 * Saving a file back where it was opened needs a handle on it, and only the
 * File System Access API gives one: `showOpenFilePicker`, or a dropped item's
 * `getAsFileSystemHandle`. Chromium browsers have it -- Chrome, Edge, and the
 * Electron desktop application. Firefox and Safari do not: there a file is
 * opened through `<input type="file">`, which gives its contents but not its
 * place, and saving downloads a copy.
 *
 * Writing goes through `createWritable`, which writes to a temporary file and
 * swaps it in only when the stream closes. A save that fails halfway -- out
 * of memory, the disk full, the tab closed -- leaves the original untouched.
 */

import { ACCEPTED_TYPES } from '../core/load-json';

/** A file to open, with the handle to save it back through when there is one. */
export interface OpenedFile {
  readonly file: File;
  readonly handle: FileSystemFileHandle | null;
}

// The parts of the File System Access API that are not in TypeScript's DOM
// library yet: the pickers, a dropped item's handle, and the permissions.

interface PickerAcceptType {
  readonly description?: string;
  readonly accept: Record<string, readonly string[]>;
}

interface PickerWindow {
  showOpenFilePicker?(options: {
    multiple?: boolean;
    types?: readonly PickerAcceptType[];
    excludeAcceptAllOption?: boolean;
  }): Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?(options: {
    suggestedName?: string;
    types?: readonly PickerAcceptType[];
    startIn?: FileSystemHandle;
  }): Promise<FileSystemFileHandle>;
}

interface PermissionAware {
  queryPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

interface HandleItem {
  getAsFileSystemHandle?(): Promise<FileSystemHandle | null>;
}

const pickers = (): PickerWindow =>
  (typeof window === 'undefined' ? {} : window) as unknown as PickerWindow;

/** True when files can be saved back where they were opened. */
export function canSaveInPlace(): boolean {
  const w = pickers();
  return typeof w.showOpenFilePicker === 'function' && typeof w.showSaveFilePicker === 'function';
}

/** What the pickers offer: the same extensions as `<input accept>`. */
const OPEN_TYPES: readonly PickerAcceptType[] = [
  {
    description: 'JSON and NDJSON',
    accept: {
      'application/json': ['.json'],
      'application/x-ndjson': ['.ndjson', '.jsonl', '.jsonlines'],
      'application/gzip': ['.gz'],
    },
  },
];

/** `<input accept>` for the browsers without a picker. */
export const INPUT_ACCEPT = ACCEPTED_TYPES;

/** The user closed a picker without choosing: not an error. */
function isAbort(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'AbortError';
}

/** Ask for files to open. Resolves empty when the picker is dismissed. */
export async function pickFilesToOpen(): Promise<OpenedFile[]> {
  const w = pickers();
  if (!w.showOpenFilePicker) return [];
  let handles: FileSystemFileHandle[];
  try {
    handles = await w.showOpenFilePicker({ multiple: true, types: OPEN_TYPES });
  } catch (cause) {
    if (isAbort(cause)) return [];
    throw cause;
  }
  return Promise.all(handles.map(async (handle) => ({ file: await handle.getFile(), handle })));
}

/**
 * The files of a drop, with their handles where the browser gives them.
 *
 * Must be called during the drop event itself: a `DataTransfer`'s items are
 * emptied once the handler returns, so every handle is requested before the
 * first await.
 */
export function filesFromDrop(data: DataTransfer | null): Promise<OpenedFile[]> {
  if (!data) return Promise.resolve([]);
  const items = Array.from(data.items ?? []).filter((item) => item.kind === 'file');
  if (items.length === 0) {
    return Promise.resolve(Array.from(data.files ?? []).map((file) => ({ file, handle: null })));
  }
  const pending = items.map((item) => {
    const file = item.getAsFile();
    const getHandle = (item as unknown as HandleItem).getAsFileSystemHandle;
    const handle = getHandle ? getHandle.call(item).catch(() => null) : Promise.resolve(null);
    return { file, handle };
  });
  return Promise.all(
    pending.map(async ({ file, handle }) => {
      const resolved = await handle;
      return {
        file,
        handle: resolved && resolved.kind === 'file' ? (resolved as FileSystemFileHandle) : null,
      };
    }),
  ).then((opened) => opened.filter((entry): entry is OpenedFile => entry.file !== null));
}

/** The picker's file type for a name, so it keeps or adds the right extension. */
function saveTypes(name: string): readonly PickerAcceptType[] {
  if (/\.gz$/i.test(name)) return [{ description: 'gzip', accept: { 'application/gzip': ['.gz'] } }];
  const ndjson = /\.(ndjson|jsonl|jsonlines)$/i.exec(name);
  if (ndjson) {
    return [{ description: 'NDJSON', accept: { 'application/x-ndjson': [ndjson[0].toLowerCase()] } }];
  }
  return [{ description: 'JSON', accept: { 'application/json': ['.json'] } }];
}

/**
 * Ask where to save. Opens in the folder of `near` when given. Resolves null
 * when the picker is dismissed.
 */
export async function pickSaveTarget(
  suggestedName: string,
  near: FileSystemFileHandle | null,
): Promise<FileSystemFileHandle | null> {
  const w = pickers();
  if (!w.showSaveFilePicker) return null;
  try {
    return await w.showSaveFilePicker({
      suggestedName,
      types: saveTypes(suggestedName),
      ...(near ? { startIn: near } : {}),
    });
  } catch (cause) {
    if (isAbort(cause)) return null;
    throw cause;
  }
}

/**
 * Make sure the page may write through this handle, asking once if need be.
 *
 * Asked before anything slow: the browser only shows its prompt in answer to
 * a click or a key press, and that permission lapses within seconds.
 */
export async function ensureWritable(handle: FileSystemFileHandle): Promise<boolean> {
  const aware = handle as unknown as PermissionAware;
  if (!aware.queryPermission || !aware.requestPermission) return true;
  const mode = { mode: 'readwrite' } as const;
  if ((await aware.queryPermission(mode)) === 'granted') return true;
  return (await aware.requestPermission(mode)) === 'granted';
}

/**
 * The document as bytes, encoded piece by piece and gzip-compressed if asked.
 * `onChars` hears how many characters each piece held, for progress.
 */
export function encodeDocument(
  pieces: Iterable<string>,
  gzip: boolean,
  onChars?: (chars: number) => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  const iterator = pieces[Symbol.iterator]();
  const bytes = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        // A piece is built only when the previous one has been taken, so at
        // most one is in memory at a time.
        const step = iterator.next();
        if (step.done) {
          controller.close();
          return;
        }
        onChars?.(step.value.length);
        controller.enqueue(encoder.encode(step.value));
      },
    },
    { highWaterMark: 0 },
  );
  return gzip ? bytes.pipeThrough(new CompressionStream('gzip')) : bytes;
}

/** Write bytes to a file through its handle. The file changes only once all of them are written. */
export async function writeToHandle(
  handle: FileSystemFileHandle,
  bytes: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<void> {
  const writable = await handle.createWritable();
  await bytes.pipeTo(writable);
}

/** Save bytes as a download, for the browsers that cannot write to a file. */
export async function downloadBytes(
  name: string,
  bytes: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<void> {
  const blob = await new Response(bytes).blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked later rather than now: the download reads the blob asynchronously.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
