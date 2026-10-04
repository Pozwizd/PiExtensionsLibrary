import { AfterViewChecked, Component, ElementRef, OnInit, QueryList, ViewChild, ViewChildren } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ScrollRailDirective } from './scroll-rail';
import { ExtensionUiComponent } from './extension-ui.component';
import { StageEvent, StageService } from './stage.service';

@Component({
  selector: 'app-root',
  imports: [FormsModule, ScrollRailDirective, ExtensionUiComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent implements OnInit, AfterViewChecked {
  private readonly drafts = new Map<string, string>();
  get draft() { return this.drafts.get(this.stage.selectedId()) || ''; }
  set draft(value: string) { this.drafts.set(this.stage.selectedId(), value); }
  sending = false;
  nameDraft = '';
  menuIndex = 0;
  menuClosed = false;
  readonly openSteps = new Set<string>();
  away = false;
  private stickToBottom = true;
  private lastCount = 0;
  @ViewChild('log') private log?: ElementRef<HTMLElement>;
  @ViewChild('box') private box?: ElementRef<HTMLTextAreaElement>;
  @ViewChildren('option') private options?: QueryList<ElementRef<HTMLButtonElement>>;

  constructor(readonly stage: StageService) {}

  ngAfterViewChecked() {
    const pane = this.log?.nativeElement;
    if (!pane) return;
    const count = pane.querySelectorAll('article').length;
    if (count === this.lastCount) return;
    this.lastCount = count;
    if (this.stickToBottom) pane.scrollTop = pane.scrollHeight;
  }

  onLogScroll() {
    const pane = this.log?.nativeElement;
    if (!pane) return;
    this.stickToBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
    this.away = !this.stickToBottom;
  }

  jumpLatest() {
    const pane = this.log?.nativeElement;
    if (!pane) return;
    this.stickToBottom = true;
    this.away = false;
    pane.scrollTo({ top: pane.scrollHeight, behavior: 'smooth' });
  }

  ngOnInit() {
    this.stage.start();
  }

  chatEvents(events?: StageEvent[] | null) {
    return (events ?? []).filter((event) => ['user', 'assistant', 'tool_call', 'tool_result'].includes(event.type));
  }

  trackEvent(_index: number, event: StageEvent) {
    return event.id;
  }

  toggleStep(id: string) {
    if (this.openSteps.has(id)) this.openSteps.delete(id);
    else this.openSteps.add(id);
  }

  toolLabel(event: StageEvent) {
    const title = this.plain(event.title) || 'tool';
    const detail = this.plain(event.detail);
    const path = detail.match(/"path"\s*:\s*"([^"\\]+)"/)?.[1];
    const file = path?.split(/[\\/]/).filter(Boolean).at(-1);
    return file ? `${title} · ${file}` : title;
  }

  commandOpen() {
    return this.draft.startsWith('/') && !this.draft.includes(' ') && !this.draft.includes('\n') && !this.menuClosed;
  }

  commandMatches() {
    if (!this.draft.startsWith('/') || this.draft.includes(' ') || this.draft.includes('\n')) return [];
    const query = this.draft.slice(1).toLowerCase();
    const merged = new Map<string, { name: string; description?: string }>();
    for (const command of this.stage.detail()?.commands ?? []) merged.set(command.name, command);
    return [...merged.values()]
      .filter((command) => !query || command.name.toLowerCase().includes(query))
      .sort((left, right) => Number(!left.name.toLowerCase().startsWith(query)) - Number(!right.name.toLowerCase().startsWith(query)) || left.name.localeCompare(right.name));
  }

  useCommand(name: string, send = false) {
    this.draft = `/${name}${send ? '' : ' '}`;
    this.menuClosed = true;
    queueMicrotask(() => this.box?.nativeElement.focus());
    if (send) void this.submit();
  }

  fitComposer() {
    const field = this.box?.nativeElement;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, 180)}px`;
  }

  async submit() {
    const text = this.draft;
    const id = this.stage.selectedId();
    if (!text.trim() || this.sending) return;
    this.sending = true;
    try {
      const accepted = await this.stage.send(text);
      if (accepted && this.drafts.get(id) === text) this.drafts.set(id, '');
      this.stickToBottom = accepted;
      queueMicrotask(() => this.fitComposer());
    } finally { this.sending = false; }
  }

  selectedIndex() {
    return Math.min(this.menuIndex, Math.max(this.commandMatches().length - 1, 0));
  }

  followMenu() {
    queueMicrotask(() => {
      this.options?.get(this.selectedIndex())?.nativeElement.scrollIntoView({ block: 'nearest' });
    });
  }

  onKeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault(); this.menuClosed = true; this.stage.picker.set(''); return;
    }
    if (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete') {
      this.menuIndex = 0; this.menuClosed = false;
    }
    const matches = this.commandOpen() ? this.commandMatches() : [];
    const selected = matches[Math.min(this.menuIndex, Math.max(matches.length - 1, 0))];
    if (matches.length && event.key === 'ArrowDown') {
      event.preventDefault();
      this.menuIndex = Math.min(this.menuIndex + 1, matches.length - 1);
      this.followMenu();
      return;
    }
    if (matches.length && event.key === 'ArrowUp') {
      event.preventDefault();
      this.menuIndex = Math.max(this.menuIndex - 1, 0);
      this.followMenu();
      return;
    }
    if (matches.length && event.key === 'Escape') {
      event.preventDefault();
      return;
    }
    if (selected && event.key === 'Tab') {
      event.preventDefault();
      this.useCommand(selected.name);
      return;
    }
    if (selected && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.useCommand(selected.name, true);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.submit();
    }
  }

  plain(value?: string) {
    return String(value ?? '')
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
      .replace(/\[(?:\d{1,3};){0,6}\d{1,3}m/g, '');
  }

  tokens(value?: number) {
    if (typeof value !== 'number') return '—';
    if (value < 1000) return String(value);
    return `${Math.round(value / 100) / 10}K`;
  }

  rows() {
    const ru = this.stage.ru;
    return [
      ['systemTokens', ru ? 'Системный промпт' : 'System prompt', 'var(--system)'],
      ['toolsTokens', ru ? 'Инструменты' : 'Tools', 'var(--tools)'],
      ['messageTokens', ru ? 'Сообщения' : 'Messages', 'var(--messages)'],
    ] as const;
  }

  breakdownValue(key: string) {
    return (this.stage.detail()?.context?.breakdown as Record<string, number> | undefined)?.[key];
  }

  width(key: string) {
    const breakdown = this.stage.detail()?.context?.breakdown;
    const occupancy = this.stage.detail()?.context?.occupancy;
    if (!breakdown || !occupancy) return 0;
    const total = breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens;
    if (!total) return 0;
    return (occupancy.percent * ((breakdown as Record<string, number>)[key] || 0)) / total;
  }
}
