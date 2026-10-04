import { AfterViewChecked, Component, ElementRef, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { StageService } from './stage.service';

@Component({
  selector: 'app-extension-ui', imports: [FormsModule],
  template: `
    <dialog #modal (cancel)="cancel($event)" aria-labelledby="dialog-title">
      @if (active(); as item) {
        <h2 id="dialog-title">{{ item.title }}</h2>
        @if (item.message) { <p>{{ item.message }}</p> }
        <p class="muted">{{ stage.ru ? 'Запрос расширения · ограничен по времени' : 'Extension request · time limited' }}</p>
        <form (ngSubmit)="answer(item.method === 'confirm' ? {confirmed: true} : {value: value})">
          @if (item.method === 'select') {
            <div class="choices">
              @for (option of item.options; track $index) {
                <button type="button" [disabled]="busy" (click)="answer({value: option})">{{ option }}</button>
              }
            </div>
          } @else if (item.method === 'input' || item.method === 'editor') {
            <textarea [(ngModel)]="value" name="value" [rows]="item.method === 'editor' ? 8 : 2" [placeholder]="item.placeholder || ''" aria-labelledby="dialog-title"></textarea>
          }
          @if (stage.error()) { <p role="alert">{{ stage.error() }}</p> }
          <footer>
            <button type="button" [disabled]="busy" (click)="answer({cancelled: true})">{{ stage.ru ? 'Отмена' : 'Cancel' }}</button>
            @if (item.method !== 'select') {
              <button type="submit" [disabled]="busy">{{ item.method === 'confirm' ? (stage.ru ? 'Подтвердить' : 'Confirm') : 'OK' }}</button>
            }
          </footer>
        </form>
      }
    </dialog>
    <section class="notices" aria-live="polite">
      @for (notice of notices(); track notice.id) {
        <p [class.error]="notice.type === 'error'">{{ notice.message }} <button (click)="dismissed.add(notice.id)" aria-label="Dismiss">×</button></p>
      }
    </section>
  `,
  styles: [`
    dialog { max-width: min(640px, 90vw); width: 600px; max-height: 85vh; overflow: auto; border: 1px solid var(--accent); border-radius: 12px; background: var(--elev); color: var(--paper); font: inherit; }
    dialog::backdrop { background: #0009; }
    h2 { font-size: 16px; } p { white-space: pre-wrap; overflow-wrap: anywhere; }
    .muted { color: var(--muted); font-size: 11px; }
    textarea { width: 100%; background: var(--bg); color: inherit; font: inherit; padding: 10px; }
    button { background: var(--bg); color: inherit; border: 1px solid var(--line); padding: 8px 12px; cursor: pointer; font: inherit; }
    button:focus-visible { outline: 2px solid var(--accent); }
    footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 14px; }
    .choices { display: flex; flex-direction: column; gap: 6px; max-height: 50vh; overflow: auto; }
    .notices { position: fixed; right: 12px; top: 12px; z-index: 20; max-width: min(450px, 90vw); max-height: 40vh; overflow: auto; }
    .notices p { background: var(--elev); border: 1px solid var(--line); padding: 10px; margin: 4px; }
    .notices .error { border-color: var(--danger); }
  `],
})
export class ExtensionUiComponent implements AfterViewChecked {
  @ViewChild('modal') modal?: ElementRef<HTMLDialogElement>;
  value = ''; busy = false; private dialogId = '';
  readonly dismissed = new Set<string>();
  constructor(readonly stage: StageService) {}
  active() { return this.stage.detail()?.ui?.dialogs?.[0]; }
  notices() { return (this.stage.detail()?.ui?.notices || []).filter((notice) => !this.dismissed.has(notice.id)).slice(-4); }
  ngAfterViewChecked() {
    const item = this.active(); const modal = this.modal?.nativeElement;
    const nextId = item?.id || '';
    if (nextId !== this.dialogId) {
      this.dialogId = nextId;
      // Do not change a bound value during the current Angular check.
      queueMicrotask(() => { this.value = item?.prefill || ''; this.busy = false; });
    }
    if (item && modal && !modal.open) modal.showModal();
    if (!item && modal?.open) modal.close();
  }
  cancel(event: Event) { event.preventDefault(); void this.answer({ cancelled: true }); }
  async answer(response: Record<string, unknown>) {
    const item = this.active(); if (!item || this.busy) return;
    this.busy = true;
    try { await this.stage.answerDialog(item, response); } finally { this.busy = false; }
  }
}
