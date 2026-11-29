import { JsonPipe } from '@angular/common';
import { AfterViewChecked, Component, ElementRef, OnDestroy, OnInit, QueryList, ViewChild, ViewChildren } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ScrollRailDirective } from './scroll-rail';
import { ExtensionUiComponent } from './extension-ui.component';
import { PreferencesComponent } from './preferences.component';
import { RunMessage, buildRun, formatDuration, sessionStamp } from './run-model';
import { StageEvent, StageLibraryItem, StageService } from './stage.service';
import { TimelineComponent } from './timeline.component';

@Component({
  selector: 'app-root',
  imports: [FormsModule, JsonPipe, ScrollRailDirective, ExtensionUiComponent, PreferencesComponent, TimelineComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent implements OnInit, AfterViewChecked, OnDestroy {
  private readonly drafts = new Map<string, string>();
  get draft() { return this.drafts.get(this.stage.selectedId()) || ''; }
  set draft(value: string) { this.drafts.set(this.stage.selectedId(), value); }
  sending = false;
  nameDraft = '';
  menuIndex = 0;
  resumeIndex = 0;
  menuClosed = false;
  query = '';
  leftOpen = true;
  rightOpen = true;
  leftWidth = 248;
  rightWidth = 340;
  wide = false;
  pluginsOpen = false;
  selectedEventId = '';
  inspectorTab: 'summary' | 'preview' | 'raw' = 'summary';
  private media?: MediaQueryList;
  private readonly onMedia = () => { this.wide = this.media?.matches === true; };
  readonly openSteps = new Set<string>();
  away = false;
  private stickToBottom = true;
  private lastCount = 0;
  @ViewChild('log') private log?: ElementRef<HTMLElement>;
  @ViewChild('box') private box?: ElementRef<HTMLTextAreaElement>;
  @ViewChildren('option') private options?: QueryList<ElementRef<HTMLButtonElement>>;
  @ViewChildren('resumeOption') private resumeOptions?: QueryList<ElementRef<HTMLButtonElement>>;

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
    this.media = window.matchMedia('(min-width: 901px)');
    this.onMedia();
    this.media.addEventListener('change', this.onMedia);
  }

  ngOnDestroy() { this.media?.removeEventListener('change', this.onMedia); }

  grid() {
    const nav = this.leftOpen ? `${this.leftWidth}px` : '0px';
    const inspect = this.rightOpen ? `${this.rightWidth}px` : '0px';
    return `${nav} 6px minmax(0,1fr) 6px ${inspect}`;
  }

  run() {
    const detail = this.stage.detail();
    return buildRun(detail?.events, {
      cwd: detail?.cwd, tools: detail?.tools,
      systemTokens: detail?.context?.breakdown?.systemTokens,
      toolsTokens: detail?.context?.breakdown?.toolsTokens,
    });
  }

  selectedMessage(): RunMessage | null {
    return this.run().messages.find((item) => item.id === this.selectedEventId) || null;
  }

  selectEvent(id: string) {
    this.selectedEventId = id;
    this.rightOpen = true;
    if (!this.wide) this.stage.pane.set('side');
  }

  durationLabel() { return formatDuration(this.run().durationMs); }

  savedRows(): Array<StageLibraryItem & { live: boolean; stamp: number | null }> {
    const live = new Set(this.stage.sessions().map((item) => item.id));
    const rows = [
      ...this.stage.sessions().map((item) => ({ id: item.id, name: item.name, cwd: item.cwd, path: '', live: true, stamp: null as number | null })),
      ...this.stage.library().filter((item) => !live.has(item.id)).map((item) => ({ ...item, live: false, stamp: sessionStamp(item.path) })),
    ];
    const query = this.query.trim().toLowerCase();
    return rows.filter((item) => !query || `${item.name || ''} ${item.cwd || ''} ${item.id}`.toLowerCase().includes(query));
  }

  openSaved(item: StageLibraryItem & { live: boolean }) {
    if (item.live) void this.stage.select(item.id);
    else if (item.path) void this.stage.control('switch', { path: item.path });
  }

  folderName() {
    return this.stage.detail()?.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || '—';
  }

  workspaceMatch() {
    const cwd = this.stage.detail()?.cwd || '';
    const query = this.query.trim().toLowerCase();
    return !query || cwd.toLowerCase().includes(query);
  }

  resize(edge: 'left' | 'right', event: PointerEvent) {
    if (!this.wide) return;
    const startX = event.clientX;
    const start = edge === 'left' ? this.leftWidth : this.rightWidth;
    const move = (next: PointerEvent) => {
      const delta = next.clientX - startX;
      if (edge === 'left') this.leftWidth = Math.min(420, Math.max(188, start + delta));
      else this.rightWidth = Math.min(560, Math.max(240, start - delta));
    };
    const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  }

  stamp(value?: number | null) {
    if (typeof value !== 'number') return '—';
    return new Date(value).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  formatCost(value?: number | null) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    if (value === 0) return '$0';
    return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
  }

  statusEntries() { return Object.entries(this.stage.detail()?.ui?.statuses || {}); }

  contextNotes() { return this.run().messages.filter((item) => item.role === 'SYSTEM' || item.role === 'CONTEXT'); }
  dialogue() { return this.run().messages.filter((item) => item.role !== 'SYSTEM' && item.role !== 'CONTEXT'); }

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

  resumeSessions() {
    return (this.stage.consoleState()?.sessions ?? []).filter((item) => item.path && item.id !== this.stage.selectedId());
  }

  resumeSelectedIndex() {
    return Math.min(this.resumeIndex, Math.max(0, this.resumeSessions().length - 1));
  }

  onResumeKeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault(); this.stage.picker.set(''); this.box?.nativeElement.focus(); return;
    }
    const rows = this.resumeSessions();
    if (!rows.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.resumeIndex = Math.max(0, Math.min(rows.length - 1, this.resumeSelectedIndex() + (event.key === 'ArrowDown' ? 1 : -1)));
      queueMicrotask(() => this.resumeOptions?.get(this.resumeSelectedIndex())?.nativeElement.scrollIntoView({ block: 'nearest' }));
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.stage.control('switch', { path: rows[this.resumeSelectedIndex()].path });
    }
  }

  onKeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault(); this.menuClosed = true; this.stage.picker.set(''); return;
    }
    if (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete') {
      this.menuIndex = 0; this.menuClosed = false;
    }
    if (this.stage.picker() === 'resume') { this.onResumeKeydown(event); return; }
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
