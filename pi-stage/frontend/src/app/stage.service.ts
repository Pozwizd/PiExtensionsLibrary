import { Injectable, NgZone, signal } from '@angular/core';

export interface StageEvent { id: string; type: string; title?: string; detail?: string; thinking?: string; streaming?: boolean; }
export interface StageDialog { id: string; method: 'select' | 'confirm' | 'input' | 'editor'; title: string; message?: string; options?: string[]; placeholder?: string; prefill?: string; expiresAt: number; }
export interface StageSession {
  id: string; pid?: number; name: string; cwd: string; model: string; running: boolean; connected: boolean; ready: boolean;
  events: StageEvent[]; tools: string[]; commands: { name: string; description?: string; source?: string }[];
  mode?: string; thinking?: string;
  ui?: { dialogs: StageDialog[]; notices: { id: string; message: string; type: string }[]; statuses: Record<string, string> };
  context?: { occupancy?: { percent: number; usedTokens: number; contextWindow: number } | null; breakdown?: { systemTokens: number; toolsTokens: number; messageTokens: number } } | null;
}
export interface StageConsole {
  id: string; model: string; thinking: string; levels: string[];
  models: { provider: string; id: string; name: string }[];
  sessions: { id: string; name?: string | null; cwd?: string; path?: string }[];
}

@Injectable({ providedIn: 'root' })
export class StageService {
  readonly ru = (navigator.language || '').toLowerCase().startsWith('ru');
  readonly sessions = signal<StageSession[]>([]);
  readonly selectedId = signal('');
  readonly detail = signal<StageSession | null>(null);
  readonly tab = signal<'traj' | 'ctx' | 'tree'>('traj');
  readonly tree = signal<{ leafId: string | null; nodes: { id: string; depth: number; label: string; role?: string; type?: string }[] } | null>(null);
  readonly consoleState = signal<StageConsole | null>(null);
  readonly picker = signal<'model' | 'thinking' | 'resume' | 'name' | ''>('');
  readonly pane = signal<'sessions' | 'chat' | 'side'>('chat');
  readonly error = signal('');
  readonly connected = signal(false);
  readonly editorText = signal('');
  private readonly token = location.pathname.match(/\/t\/([a-fA-F0-9]{32,})/)?.[1] || new URLSearchParams(location.search).get('token') || '';
  private source?: EventSource;
  private selectionVersion = 0;
  private loadVersion = 0;
  private replacingFrom = '';
  constructor(private readonly zone: NgZone) {}
  get hasToken() { return Boolean(this.token); }

  start() {
    if (!this.token || this.source) return;
    this.source = new EventSource(this.url('/events'));
    this.source.onopen = () => this.zone.run(() => { this.connected.set(true); void this.load(); });
    this.source.onerror = () => this.zone.run(() => this.connected.set(false));
    this.source.onmessage = (event) => this.zone.run(() => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'sessions') void this.load();
        if (data.type === 'touch' && data.id === this.selectedId()) void this.select(data.id);
      } catch { /* malformed frame */ }
    });
    void this.load();
  }

  async select(id: string) {
    const changed = id !== this.selectedId();
    const version = ++this.selectionVersion;
    this.selectedId.set(id);
    if (changed) { this.detail.set(null); this.tree.set(null); this.picker.set(''); this.consoleState.set(null); }
    try {
      const row = await this.request(`/sessions/${encodeURIComponent(id)}`);
      if (version === this.selectionVersion && id === this.selectedId()) this.detail.set(this.asSession(row));
    } catch (error) { if (version === this.selectionVersion) this.showError(error); }
  }

  async loadTree() {
    const id = this.selectedId();
    this.tab.set('tree'); this.pane.set('side');
    if (!id) return false;
    try {
      const data = await this.request(`/sessions/${encodeURIComponent(id)}/tree`);
      if (id === this.selectedId()) { this.tree.set(data); this.error.set(''); }
      return true;
    } catch (error) { this.showError(error); return false; }
  }

  async openPicker(kind: 'model' | 'thinking' | 'resume' | 'name') {
    const id = this.selectedId();
    if (!id) return false;
    try {
      const data = await this.request(`/sessions/${encodeURIComponent(id)}/console`);
      if (id !== this.selectedId()) return false;
      this.consoleState.set(data); this.picker.set(kind); this.error.set(''); return true;
    } catch (error) { this.showError(error); return false; }
  }

  private async applyResult(data: any, id: string) {
    if (data.cancelled) { this.error.set(this.ru ? 'Действие отменено.' : 'Action cancelled.'); return false; }
    if (id !== this.selectedId()) return true; // Never redirect another selected session.
    if (data.tree) return this.loadTree();
    if (data.picker) return this.openPicker(data.picker);
    if (data.id && data.id !== id) await this.select(data.id);
    if (data.editorText) this.editorText.set(data.editorText);
    return true;
  }

  async control(action: string, extra: Record<string, unknown> = {}) {
    const id = this.selectedId();
    if (!id) return false;
    const replacement = ['new', 'switch', 'fork', 'clone'].includes(action);
    if (replacement) this.replacingFrom = id;
    try {
      const data = await this.request(`/sessions/${encodeURIComponent(id)}/control`, { action, ...extra });
      this.error.set(''); this.picker.set('');
      const ok = await this.applyResult(data, id);
      if (ok && this.tab() === 'tree') await this.loadTree();
      return ok;
    } catch (error) { this.showError(error); return false; }
    finally { if (replacement) this.replacingFrom = ''; }
  }

  async send(text: string) {
    const id = this.selectedId();
    if (!text.trim() || !id) return false;
    const replacement = /^\/(new|clone)\s*$/.test(text.trim());
    if (replacement) this.replacingFrom = id;
    try {
      const data = await this.request(`/sessions/${encodeURIComponent(id)}/prompt`, { text: text.trim() });
      this.error.set('');
      return await this.applyResult(data, id);
    } catch (error) { this.showError(error); return false; }
    finally { if (replacement) this.replacingFrom = ''; }
  }

  async abort() {
    const id = this.selectedId();
    if (!id) return;
    try { await this.request(`/sessions/${encodeURIComponent(id)}/abort`, {}); }
    catch (error) { this.showError(error); }
  }

  async answerDialog(dialog: StageDialog, response: Record<string, unknown>) {
    const id = this.selectedId();
    try {
      await this.request(`/sessions/${encodeURIComponent(id)}/ui-response`, { id: dialog.id, ...response });
      if (id === this.selectedId()) await this.select(id);
      return true;
    } catch (error) { this.showError(error); return false; }
  }

  private async load() {
    const version = ++this.loadVersion;
    try {
      const data = await this.request('/sessions');
      if (version !== this.loadVersion) return;
      const sessions = (data.sessions || []).filter((item: any) => item.connected && item.mode === 'sdk').map((item: any) => this.asSession(item));
      this.sessions.set(sessions);
      // Only choose automatically on first load. Session replacement is explicit via control().
      if (!this.selectedId() && sessions[0]) await this.select(sessions[0].id);
      else if (this.replacingFrom === this.selectedId() && !sessions.some((item: StageSession) => item.id === this.selectedId()) && sessions.length === 1) {
        // User explicitly requested replacement. Surface the new session's startup dialogs
        // before the control response completes (bindExtensions may await those dialogs).
        await this.select(sessions[0].id);
      } else if (this.selectedId()) await this.select(this.selectedId());
    } catch (error) { this.showError(error); }
  }

  private asSession(data: any): StageSession {
    const folder = String(data.cwd || '').split(/[\\/]/).filter(Boolean).at(-1);
    return { ...data, name: data.name || `${folder || 'Stage'} · ${data.id.slice(0, 8)}`, ready: data.ready === true,
      events: data.events || [], tools: data.tools || [], commands: data.commands || [] };
  }
  private showError(error: unknown) { this.error.set(error instanceof Error ? error.message : String(error)); }
  private async request(path: string, body?: unknown) {
    const response = await fetch(this.url(path), body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }
  private url(path: string) { const url = new URL(path, location.href); url.searchParams.set('token', this.token); return url.href; }
}
