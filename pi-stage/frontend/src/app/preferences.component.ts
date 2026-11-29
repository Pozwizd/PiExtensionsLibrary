import { AfterViewChecked, Component, ElementRef, ViewChild, effect } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { StageManagement, StageService } from './stage.service';
import { ScrollRailDirective } from './scroll-rail';

@Component({
  selector: 'app-preferences',
  imports: [FormsModule, ScrollRailDirective],
  template: `
    <dialog #panel class="preferences" (cancel)="cancel($event)">
      @if (visible()) {
        <header><h2>{{ stage.ru ? 'Настройки Pi' : 'Pi preferences' }}</h2><button type="button" (click)="close()" aria-label="Close">×</button></header>
        <nav>
          <button type="button" [class.on]="stage.picker() === 'settings'" (click)="stage.picker.set('settings')">{{ stage.ru ? 'Настройки' : 'Settings' }}</button>
          <button type="button" [class.on]="stage.picker() === 'accounts'" (click)="stage.picker.set('accounts')">{{ stage.ru ? 'Аккаунты и подписки' : 'Accounts & subscriptions' }}</button>
        </nav>
        <div class="preferences-body" appScrollRail><div class="scroller">
        @if (stage.error()) { <p class="error">{{ stage.error() }}</p> }
        @if (stage.picker() === 'settings') {
          @if (view()?.settings; as settings) {
            <p class="muted">{{ stage.ru ? 'Сохраняется в общих глобальных настройках Pi. Настройки проекта могут иметь приоритет.' : 'Saved to shared global Pi settings. Project overrides may take precedence.' }}</p>
            <fieldset [disabled]="pending || stage.detail()?.running || !stage.detail()?.ready">
              <label><span>{{ stage.ru ? 'Автокомпактификация' : 'Automatic compaction' }}</span><input type="checkbox" [checked]="settings.compactionEnabled" (change)="update('compactionEnabled', checked($event))" /></label>
              <label><span>{{ stage.ru ? 'Повтор при временной ошибке' : 'Retry transient errors' }}</span><input type="checkbox" [checked]="settings.retryEnabled" (change)="update('retryEnabled', checked($event))" /></label>
              <label><span>{{ stage.ru ? 'Скрывать блоки размышлений' : 'Hide thinking blocks' }}</span><input type="checkbox" [checked]="settings.hideThinkingBlock" (change)="update('hideThinkingBlock', checked($event))" /></label>
              <label><span>{{ stage.ru ? 'Транспорт провайдера' : 'Provider transport' }}</span><select [value]="settings.transport" (change)="update('transport', value($event))"><option>auto</option><option>sse</option><option>websocket</option><option>websocket-cached</option></select></label>
            </fieldset>
            @if (settings.projectOverrides.length) { <p class="muted">Project overrides: {{ settings.projectOverrides.join(', ') }}</p> }
            <div class="actions"><button type="button" (click)="stage.openPicker('model')">{{ stage.ru ? 'Выбрать модель' : 'Select model' }}</button><button type="button" (click)="stage.openPicker('thinking')">{{ stage.ru ? 'Уровень размышлений' : 'Thinking level' }}</button></div>
          }
        } @else {
          <p class="muted">{{ stage.ru ? 'OAuth-вход использует подписку только у поддерживающего её провайдера. Ограничения тарифа и возможные доплаты определяет провайдер.' : 'OAuth uses a subscription only where supported. Plan limits and possible extra charges are provider-defined.' }}</p>
          @if (view()?.flow; as flow) {
            <section class="auth-flow" [attr.data-status]="flow.status">
              <h3>{{ flow.providerId }} · {{ flow.status }}</h3>
              @for (event of flow.events; track $index) {
                @if (event.message) { <p>{{ event.message }}</p> }
                @if (event.url) { <a [href]="event.url" target="_blank" rel="noopener noreferrer">{{ stage.ru ? 'Открыть страницу авторизации ↗' : 'Open authorization page ↗' }}</a> }
                @if (event.userCode) { <pre class="device-code">{{ event.userCode }}</pre> }
                @for (link of event.links || []; track link.url) { <a [href]="link.url" target="_blank" rel="noopener noreferrer">{{ link.label || link.url }}</a> }
              }
              @if (flow.prompt; as prompt) {
                <form (ngSubmit)="answer()" autocomplete="off">
                  <label class="prompt"><span>{{ prompt.message }}</span>
                    @if (prompt.type === 'select') {
                      <select [(ngModel)]="response" name="authResponse" required><option value="" disabled>{{ stage.ru ? 'Выберите…' : 'Select…' }}</option>@for (option of prompt.options || []; track option.id) { <option [value]="option.id">{{ option.label }} {{ option.description }}</option> }</select>
                    } @else {
                      <input #authInput [type]="prompt.type === 'secret' || prompt.type === 'manual_code' ? 'password' : 'text'" [(ngModel)]="response" name="authResponse" [placeholder]="prompt.placeholder || ''" autocomplete="off" spellcheck="false" maxlength="16000" required />
                    }
                  </label>
                  <button type="submit" [disabled]="pending || !response">{{ stage.ru ? 'Продолжить' : 'Continue' }}</button>
                </form>
              }
              @if (flow.message) { <p>{{ flow.message }}</p> }
              @if (flow.status === 'running') { <button type="button" (click)="cancelLogin()">{{ stage.ru ? 'Отменить вход' : 'Cancel login' }}</button> }
              @if (flow.status === 'succeeded' || flow.status === 'warning') { <button type="button" (click)="stage.openPicker('model')">{{ stage.ru ? 'Выбрать модель' : 'Select model' }}</button> }
            </section>
          }
          <div class="providers">
            @for (provider of view()?.providers || []; track provider.id) {
              <article class="provider">
                <h3>{{ provider.name }} @if (provider.subscription) { <span class="badge">{{ stage.ru ? 'Подписка' : 'Subscription' }}</span> }</h3>
                <p class="muted">{{ provider.id }} · {{ provider.storedType ? (stage.ru ? 'Сохранён вход: ' : 'Stored login: ') + provider.storedType : (provider.configured ? (stage.ru ? 'Настроен извне' : 'Configured externally') : (stage.ru ? 'Не настроен' : 'Not configured')) }}</p>
                <div class="actions">
                  @if (provider.oauth) { <button type="button" [disabled]="busy()" (click)="login(provider.id, 'oauth')">{{ provider.oauthLabel || 'OAuth login' }}</button> }
                  @if (provider.apiKey) { <button type="button" [disabled]="busy()" (click)="login(provider.id, 'api_key')">API key</button> }
                  @if (provider.storedType) { <button type="button" [disabled]="busy()" (click)="logout(provider.id)">{{ stage.ru ? 'Выйти' : 'Logout' }}</button> }
                </div>
              </article>
            } @empty { <p class="muted">{{ stage.ru ? 'Провайдеры недоступны.' : 'Providers unavailable.' }}</p> }
          </div>
          <p class="muted">{{ stage.ru ? 'Данные входа сохраняются в общем auth.json Pi. Logout удаляет сохранённый вход, но не переменные окружения и не отзывает разрешение на сайте провайдера.' : 'Credentials are saved in shared Pi auth.json. Logout removes stored login, not environment credentials or provider-side authorization.' }}</p>
        }
        </div></div>
      }
    </dialog>
  `,
  styles: [`
    .preferences { color:var(--paper); background:var(--bg); border:1px solid var(--line); border-radius:18px; width:min(720px,92vw); max-height:90vh; padding:24px; overflow:hidden; }
    .preferences-body { position:relative; min-height:0; } .scroller { max-height:calc(90vh - 170px); overflow:auto; padding-right:12px; }
    .preferences::backdrop { background:#0009; backdrop-filter:blur(5px); }
    header,nav,.actions { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
    nav { justify-content:flex-start; margin:16px 0; }
    h2,h3,p { margin:0 0 12px; } h2 { font-size:18px; } h3 { font-size:14px; }
    button,input,select { font:inherit; color:inherit; background:transparent; border:1px solid var(--line); border-radius:8px; padding:8px 12px; }
    button { cursor:pointer; } button.on,.auth-flow { border-color:var(--accent); } button:disabled { opacity:.4; cursor:default; }
    fieldset { border:0; padding:0; margin:0 0 20px; } label { display:flex; align-items:center; justify-content:space-between; gap:16px; padding:12px 0; }
    .prompt { display:flex; align-items:stretch; flex-direction:column; } .muted { opacity:.65; font-size:11px; line-height:1.7; }
    .provider,.auth-flow { border:1px solid var(--line); border-radius:12px; padding:16px; margin:12px 0; }
    .auth-flow { border-color:var(--accent); } .badge { color:var(--accent); font-size:10px; } .actions { justify-content:flex-start; }
    a { display:block; color:var(--accent); overflow-wrap:anywhere; margin:8px 0; } .error { color:#d87373; } .device-code { font-size:20px; user-select:all; }
  `],
})
export class PreferencesComponent implements AfterViewChecked {
  @ViewChild('panel', { static: true }) panel!: ElementRef<HTMLDialogElement>;
  @ViewChild('authInput') authInput?: ElementRef<HTMLInputElement>;
  response = '';
  pending = false;
  private promptId = '';
  constructor(readonly stage: StageService) {
    effect(() => {
      const next = this.view()?.flow?.prompt?.id || '';
      if (next !== this.promptId) { this.promptId = next; this.response = ''; queueMicrotask(() => this.authInput?.nativeElement.focus()); }
    });
  }
  visible() { return ['settings', 'accounts'].includes(this.stage.picker()); }
  view(): StageManagement | null | undefined { return this.stage.detail()?.management || this.stage.consoleState()?.management; }
  ngAfterViewChecked() {
    const dialog = this.panel.nativeElement;
    if (this.visible() && !dialog.open) dialog.showModal();
    else if (!this.visible() && dialog.open) { this.response = ''; dialog.close(); }
  }
  checked(event: Event) { return (event.target as HTMLInputElement).checked; }
  value(event: Event) { return (event.target as HTMLSelectElement).value; }
  busy() { return this.pending || !this.stage.detail()?.ready || this.stage.detail()?.running; }
  async update(key: string, value: unknown) { this.pending = true; try { await this.stage.control('settings', { patch: { [key]: value } }); } finally { this.pending = false; } }
  async login(providerId: string, method: string) { this.pending = true; try { await this.stage.control('login', { providerId, method }); } finally { this.pending = false; } }
  async logout(providerId: string) { this.pending = true; try { await this.stage.control('logout', { providerId }); } finally { this.pending = false; } }
  async answer() {
    const flow = this.view()?.flow;
    if (!flow?.prompt || !this.response || this.pending) return;
    const value = this.response;
    this.response = ''; this.pending = true;
    try { await this.stage.control('auth-response', { flowId: flow.id, promptId: flow.prompt.id, value }); }
    finally { this.pending = false; }
  }
  cancelLogin() { const flow = this.view()?.flow; this.response = ''; if (flow?.status === 'running') void this.stage.control('auth-cancel', { flowId: flow.id }); }
  close() { this.cancelLogin(); this.stage.picker.set(''); }
  cancel(event: Event) { event.preventDefault(); this.close(); }
}
