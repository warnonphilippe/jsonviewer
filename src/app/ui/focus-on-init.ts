import { Directive, ElementRef, afterNextRender, inject } from '@angular/core';

/**
 * Focus a field as soon as it is rendered, with its text selected so typing
 * replaces it.
 *
 * For the fields that appear in a tree row when it is edited. The row they
 * sit in may only be rendered once the viewport has scrolled to it, so the
 * field focuses itself on arrival rather than being focused by whoever
 * started the edit.
 */
@Directive({ selector: '[appFocusOnInit]' })
export class FocusOnInit {
  constructor() {
    const element = inject<ElementRef<HTMLInputElement | HTMLTextAreaElement>>(ElementRef);
    afterNextRender(() => {
      element.nativeElement.focus();
      element.nativeElement.select();
    });
  }
}
