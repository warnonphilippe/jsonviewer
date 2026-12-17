import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { AppIcon } from '../ui/icon';
import { FocusOnInit } from '../ui/focus-on-init';
import { EditorStore } from '../state/editor.store';

/**
 * One node edited as JSON text.
 *
 * For what a one-line field cannot do: a container, a string with line
 * breaks, or a value whose type changes. The text is checked when it is
 * applied, and a syntax error is located exactly as a refused file's is --
 * the dialog stays open on it.
 */
@Component({
  selector: 'app-json-editor',
  imports: [AppIcon, FocusOnInit],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (editor.jsonEdit(); as editing) {
      <div class="backdrop" (mousedown)="onBackdrop($event)">
        <div
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="json-editor-title"
          (keydown)="onKeydown($event)"
        >
          <div class="head">
            <h2 id="json-editor-title">
              Edit <code>{{ editing.label }}</code>
            </h2>
            <button type="button" class="btn-icon" aria-label="Cancel" (click)="cancel()">
              <app-icon name="close" />
            </button>
          </div>
          <textarea
            #text
            appFocusOnInit
            spellcheck="false"
            autocomplete="off"
            aria-label="JSON"
            [attr.aria-invalid]="editing.error ? 'true' : null"
            [attr.aria-describedby]="editing.error ? 'json-editor-error' : null"
            [value]="editing.text"
            (input)="dirty.set(true)"
          ></textarea>
          @if (editing.error) {
            <p class="error" id="json-editor-error" role="alert">
              <app-icon name="warning" [size]="13" />
              {{ editing.error }}
            </p>
          }
          <div class="foot">
            <span class="hint"><kbd>Ctrl</kbd><kbd>Enter</kbd> apply · <kbd>Esc</kbd> cancel</span>
            <button type="button" class="btn" (click)="cancel()">Cancel</button>
            <button type="button" class="btn btn-primary" (click)="apply()">Apply</button>
          </div>
        </div>
      </div>
    }
  `,
  styles: `
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 60;
      display: grid;
      place-items: center;
      padding: 24px;
      background: color-mix(in srgb, var(--text) 32%, transparent);
    }
    .dialog {
      display: flex;
      flex-direction: column;
      gap: 10px;
      width: min(860px, 100%);
      height: min(640px, 100%);
      padding: 16px 18px 18px;
      background: var(--bg-overlay);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-xl);
      box-shadow: var(--shadow-3);
    }
    .head {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    h2 {
      flex: 1 1 auto;
      min-width: 0;
      margin: 0;
      overflow: hidden;
      font-size: var(--fs-lg);
      font-weight: 640;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    code {
      font-family: var(--font-mono);
      font-size: var(--fs-base);
      font-weight: 500;
      color: var(--key);
    }
    textarea {
      flex: 1 1 auto;
      min-height: 0;
      padding: 10px 12px;
      font: var(--fs-md) / 1.5 var(--font-mono);
      color: var(--text);
      background: var(--bg);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-md);
      resize: none;
      tab-size: 2;
    }
    textarea:focus {
      outline: 2px solid var(--accent);
      outline-offset: -1px;
    }
    .error {
      display: flex;
      gap: 6px;
      align-items: center;
      margin: 0;
      color: var(--danger);
      font-size: var(--fs-sm);
    }
    .foot {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .hint {
      flex: 1 1 auto;
      color: var(--text-muted);
      font-size: var(--fs-sm);
    }
  `,
})
export class AppJsonEditor {
  protected readonly editor = inject(EditorStore);

  private readonly text = viewChild<ElementRef<HTMLTextAreaElement>>('text');

  /** Something was typed: cancelling then asks before throwing it away. */
  protected readonly dirty = signal(false);

  constructor() {
    // A node newly opened starts clean; a refused Apply keeps what was typed.
    effect(() => {
      const editing = this.editor.jsonEdit();
      if (!editing || editing.error === null) untracked(() => this.dirty.set(false));
    });
  }

  protected apply(): void {
    this.editor.applyJson(this.text()?.nativeElement.value ?? '');
  }

  protected onKeydown(event: KeyboardEvent): void {
    // Nothing typed here reaches the tree or the window's shortcuts.
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancel();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.apply();
    }
  }

  protected onBackdrop(event: MouseEvent): void {
    if (event.target === event.currentTarget) this.cancel();
  }

  protected cancel(): void {
    if (this.dirty() && !confirm('Discard the changes made to this JSON?')) return;
    this.editor.cancelJson();
  }
}
