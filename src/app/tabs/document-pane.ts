import {
  ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  HostListener,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { JsonTree, RowMenuRequest } from '../tree/json-tree';
import { AppToolbar } from '../chrome/toolbar';
import { AppBreadcrumb } from '../chrome/breadcrumb';
import { AppStatusBar } from '../chrome/status-bar';
import { AppEmptyState } from '../chrome/empty-state';
import { AppErrorPanel } from '../chrome/error-panel';
import { AppJsonEditor } from '../chrome/json-editor';
import { ContextMenu } from '../ui/context-menu';
import { AppIcon } from '../ui/icon';
import { JsonDocumentStore } from '../state/json-document.store';
import { ViewerStore } from '../state/viewer.store';
import { NodeActions, NodeActionId } from '../state/node-actions';
import { ShellStore } from '../state/shell.store';
import { TAB_ID, TabsStore } from '../state/tabs.store';
import { EditorStore } from '../state/editor.store';
import { ToastStore } from '../state/toast.store';
import { OpenedFile } from '../io/file-system';

/** Where Ctrl/Cmd+Z belongs to the field, for its own text, not to the document. */
function isTextField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable) ||
    (target instanceof HTMLInputElement && !['checkbox', 'radio', 'button'].includes(target.type))
  );
}

/**
 * One tab's document: its toolbar, its bars, its tree and its row menu.
 *
 * Created by the shell inside the tab's own injector, so everything below it
 * -- this included -- injects that tab's stores. It is what the whole window
 * used to be before there were tabs, less what belongs to the window: the tab
 * strip, drag and drop, and the overlays drawn over every tab.
 */
@Component({
  selector: 'app-document-pane',
  imports: [
    JsonTree,
    AppToolbar,
    AppBreadcrumb,
    AppStatusBar,
    AppEmptyState,
    AppErrorPanel,
    AppJsonEditor,
    ContextMenu,
    AppIcon,
  ],
  templateUrl: './document-pane.html',
  styleUrl: './document-pane.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DocumentPane {
  protected readonly doc = inject(JsonDocumentStore);
  protected readonly store = inject(ViewerStore);
  protected readonly actions = inject(NodeActions);
  protected readonly shell = inject(ShellStore);
  private readonly editor = inject(EditorStore);
  private readonly toast = inject(ToastStore);
  private readonly tabs = inject(TabsStore);
  private readonly appRef = inject(ApplicationRef);
  private readonly id = inject(TAB_ID);

  private readonly tree = viewChild(JsonTree);
  private readonly toolbar = viewChild(AppToolbar);

  /** Inactive panes stay mounted, so each has to know whether it is the one on screen. */
  private readonly isActive = computed(() => this.tabs.activeId() === this.id);

  /** The row menu: which row, and where it was opened. */
  protected readonly rowMenu = signal<RowMenuRequest | null>(null);

  protected readonly menuItems = computed(() => {
    const request = this.rowMenu();
    return request ? this.actions.menuFor(request.index) : [];
  });

  protected readonly menuHeading = computed(() => {
    const request = this.rowMenu();
    return request ? this.actions.headingFor(request.index) : null;
  });

  protected readonly phaseLabel = computed(() => {
    switch (this.doc.phase()) {
      case 'reading': {
        const progress = this.doc.progress();
        return progress === null ? 'Reading file…' : `Reading file… ${Math.floor(progress * 100)}%`;
      }
      case 'parsing':
        return 'Parsing JSON…';
      case 'analyzing':
        return 'Analysing structure…';
      default:
        return '';
    }
  });

  constructor() {
    // A menu belongs to the tab it was opened in: leaving the tab closes it,
    // rather than keeping it to reappear, stale, when you come back.
    effect(() => {
      if (this.isActive()) return;
      this.rowMenu.set(null);
      this.toolbar()?.dismissPopover();
    });

    // Closing the JSON editor hands the keyboard back to the tree, on the
    // node it edited.
    let editing = false;
    effect(() => {
      const open = this.editor.jsonEdit() !== null;
      if (editing && !open && this.isActive()) this.tree()?.focus();
      editing = open;
    });
  }

  // --- the file -----------------------------------------------------------

  /** From the toolbar's picker: each file opens in a tab of its own. */
  protected open(files: OpenedFile[]): void {
    this.tabs.open(files);
  }

  protected close(): void {
    this.rowMenu.set(null);
    this.tabs.close(this.id);
  }

  // --- the row menu -------------------------------------------------------

  protected openRowMenu(request: RowMenuRequest): void {
    this.rowMenu.set(request);
  }

  protected runRowAction(id: string): void {
    const request = this.rowMenu();
    this.rowMenu.set(null);
    if (request) this.actions.run(id as NodeActionId, request.index);
    if (this.editor.inline()) {
      // The action opened a field in a row (rename, add a field): render it
      // now, so it is focused before the first key is typed into it.
      this.appRef.tick();
    } else if (!this.editor.jsonEdit()) {
      this.tree()?.focus();
    }
  }

  protected closeRowMenu(): void {
    this.rowMenu.set(null);
    this.tree()?.focus();
  }

  // --- shortcuts ----------------------------------------------------------

  /**
   * Ctrl/Cmd+F, S, Shift+S, Z, Shift+Z and Y, for the tab on screen. On the
   * document rather than the host, so they also work while the focus is on
   * the tab strip -- every pane hears them, and only the active one acts.
   */
  @HostListener('document:keydown', ['$event'])
  protected onDocumentKeydown(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    if (!this.isActive() || !this.doc.hasDocument()) return;
    switch (event.key.toLowerCase()) {
      case 'f':
        // The browser's own find would only see the ~40 virtualised rows in
        // the DOM, which is actively misleading -- so this shadows it.
        event.preventDefault();
        this.toolbar()?.focusSearch();
        return;
      case 's':
        // Shadows the browser's "save page", which would save the app itself.
        event.preventDefault();
        this.saveShortcut(event.shiftKey);
        return;
      case 'z':
        if (isTextField(event.target)) return;
        event.preventDefault();
        if (event.shiftKey) this.editor.redo();
        else this.editor.undo();
        return;
      case 'y':
        if (isTextField(event.target) || event.shiftKey) return;
        event.preventDefault();
        this.editor.redo();
        return;
    }
  }

  /** A value being typed in a row is applied first: it is part of what is saved. */
  private saveShortcut(saveAs: boolean): void {
    if (!this.editor.commitInline()) {
      const reason = this.editor.inline()?.error;
      if (reason) this.toast.show(`Not saved: ${reason}`);
      return;
    }
    void (saveAs ? this.doc.saveAs() : this.doc.save());
  }
}
