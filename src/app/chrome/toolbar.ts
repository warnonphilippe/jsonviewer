import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { AppIcon } from '../ui/icon';
import { ContextMenu, MenuItem } from '../ui/context-menu';
import { JsonDocumentStore } from '../state/json-document.store';
import { ViewKind, ViewerStore } from '../state/viewer.store';
import { ThemeStore } from '../state/theme.store';
import { ShellStore } from '../state/shell.store';
import { EditorStore } from '../state/editor.store';
import { INPUT_ACCEPT, OpenedFile, canSaveInPlace, pickFilesToOpen } from '../io/file-system';

/**
 * A tab's application bar: which view, and what you are searching for.
 *
 * What is open is the tab strip's to say now -- the file's name is on its tab,
 * its size and format in the tab's tooltip and the status bar -- so this bar
 * starts with the picker, which opens files in new tabs.
 *
 * Search is a permanent field rather than a drawer. On a two-million-line
 * export it is the primary tool, and a drawer that has to be summoned before
 * you can see whether anything matched is the wrong shape for that. Ctrl/Cmd+F
 * focuses it instead of opening it.
 *
 * Actions that act on the *focused row* are deliberately not here -- they live
 * on the row, in its context menu and in the breadcrumb bar, so this bar has no
 * buttons that spend most of their life disabled.
 */
@Component({
  selector: 'app-toolbar',
  imports: [AppIcon, ContextMenu],
  templateUrl: './toolbar.html',
  styleUrl: './toolbar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppToolbar {
  protected readonly doc = inject(JsonDocumentStore);
  protected readonly store = inject(ViewerStore);
  protected readonly themes = inject(ThemeStore);
  protected readonly editor = inject(EditorStore);
  private readonly shell = inject(ShellStore);

  readonly openFile = output<OpenedFile[]>();
  readonly closeFile = output<void>();
  readonly showShortcuts = output<void>();

  protected readonly accept = INPUT_ACCEPT;

  /**
   * Where the browser can save a file back, it is opened through its picker,
   * which gives a handle on it; elsewhere, through `<input type="file">`.
   */
  protected readonly picker = canSaveInPlace();

  /** What Save does, for its tooltip. */
  protected readonly saveTitle = computed(() => {
    const handle = this.doc.handle();
    if (handle) return `Save to ${handle.name} (Ctrl/Cmd+S)`;
    return this.picker
      ? 'Save as… (Ctrl/Cmd+S)'
      : 'Save — downloads a copy: this browser cannot write to files (Ctrl/Cmd+S)';
  });

  protected readonly busy = computed(() => this.doc.saving() !== null);

  private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('search');

  /** Which popover is open, and where. Null when none is. */
  protected readonly popover = signal<{
    kind: 'options' | 'overflow';
    x: number;
    y: number;
  } | null>(null);

  /** "3 of 1,284 · 67 ms", or the empty string when nothing is being searched. */
  protected readonly searchSummary = computed(() => {
    const result = this.store.searchResult();
    if (this.store.searchOptions().query === '') return '';
    if (result.total === 0) return 'no matches';
    const position = this.store.currentHit() + 1;
    return result.capped
      ? `${position} / ${result.hits.length.toLocaleString()} of ${result.total.toLocaleString()}`
      : `${position} / ${result.total.toLocaleString()}`;
  });

  protected readonly hasHits = computed(() => this.store.searchResult().total > 0);

  protected readonly themeIcon = computed(() => {
    const theme = this.themes.theme();
    return theme === 'light' ? 'sun' : theme === 'dark' ? 'moon' : 'monitor';
  });

  protected readonly optionItems = computed<MenuItem[]>(() => {
    const options = this.store.searchOptions();
    return [
      { id: 'inKeys', label: 'Search keys', checked: options.inKeys },
      { id: 'inValues', label: 'Search values', checked: options.inValues },
      { id: 'caseSensitive', label: 'Match case', checked: options.caseSensitive },
    ];
  });

  protected readonly overflowItems = computed<MenuItem[]>(() => {
    const theme = this.themes.theme();
    const editing: MenuItem[] = this.doc.hasDocument()
      ? [
          {
            id: 'save-as',
            label: this.picker ? 'Save as…' : 'Download a copy',
            icon: 'save',
            keyHint: this.picker ? '⇧ Ctrl S' : undefined,
            disabled: this.busy(),
          },
          {
            id: 'add-root',
            label: 'Add to the root',
            icon: 'plus',
            disabled: !this.editor.canAddToRoot(),
          },
        ]
      : [];
    return [
      ...editing,
      {
        id: 'theme-system',
        label: 'Theme: system',
        checked: theme === 'system',
        separatorBefore: editing.length > 0,
      },
      { id: 'theme-light', label: 'Theme: light', checked: theme === 'light' },
      { id: 'theme-dark', label: 'Theme: dark', checked: theme === 'dark' },
      {
        id: 'sticky',
        label: 'Pin ancestors while scrolling',
        checked: this.shell.stickyEnabled(),
        separatorBefore: true,
      },
      { id: 'shortcuts', label: 'Keyboard shortcuts', icon: 'keyboard', separatorBefore: true },
      ...(this.doc.hasDocument()
        ? [{ id: 'close', label: 'Close tab', icon: 'close' as const }]
        : []),
    ];
  });

  // --- the file ------------------------------------------------------------

  protected onFileInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    // Clear it so choosing the same file again still fires a change.
    input.value = '';
    if (files.length > 0) this.openFile.emit(files.map((file) => ({ file, handle: null })));
  }

  protected async pickFiles(): Promise<void> {
    try {
      const opened = await pickFilesToOpen();
      if (opened.length > 0) this.openFile.emit(opened);
    } catch (cause) {
      console.error(cause);
    }
  }

  // --- editing ---------------------------------------------------------------

  protected save(): void {
    void this.doc.save();
  }

  // --- the views -----------------------------------------------------------

  protected setView(view: ViewKind): void {
    this.store.view.set(view);
  }

  // --- search --------------------------------------------------------------

  /** Called by the shell for Ctrl/Cmd+F. */
  focusSearch(): void {
    const input = this.searchInput()?.nativeElement;
    input?.focus();
    input?.select();
  }

  protected onQuery(event: Event): void {
    this.store.setQuery((event.target as HTMLInputElement).value);
  }

  protected onSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) this.store.previousHit();
      else this.store.nextHit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.store.clearSearch();
      (event.target as HTMLInputElement).blur();
    }
  }

  protected clearSearch(): void {
    this.store.clearSearch();
    this.focusSearch();
  }

  // --- popovers ------------------------------------------------------------

  /** Called by the pane when its tab goes to the background. */
  dismissPopover(): void {
    this.popover.set(null);
  }

  protected togglePopover(kind: 'options' | 'overflow', event: MouseEvent): void {
    if (this.popover()?.kind === kind) {
      this.popover.set(null);
      return;
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    this.popover.set({ kind, x: rect.left, y: rect.bottom + 4 });
  }

  protected onPopoverAction(id: string): void {
    switch (id) {
      case 'inKeys':
      case 'inValues':
      case 'caseSensitive':
        this.store.setSearchOption(id, !this.store.searchOptions()[id]);
        // Toggling an option keeps the menu open: they are usually set together.
        return;
      case 'theme-system':
        this.themes.set('system');
        break;
      case 'theme-light':
        this.themes.set('light');
        break;
      case 'theme-dark':
        this.themes.set('dark');
        break;
      case 'sticky':
        this.shell.stickyEnabled.update((on) => !on);
        return;
      case 'shortcuts':
        this.showShortcuts.emit();
        break;
      case 'close':
        this.closeFile.emit();
        break;
      case 'save-as':
        void this.doc.saveAs();
        break;
      case 'add-root':
        this.editor.addToRoot();
        break;
    }
    this.popover.set(null);
  }
}
