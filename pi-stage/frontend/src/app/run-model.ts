export interface RunEvent {
  id: string;
  type: string;
  title?: string;
  detail?: string;
  thinking?: string;
  streaming?: boolean;
  ts?: number;
}

export type RunRole = 'SYSTEM' | 'CONTEXT' | 'USER' | 'ASSISTANT' | 'TOOL' | 'RESULT';

export interface RunMessage {
  id: string;
  role: RunRole;
  turn: number;
  step: number;
  title: string;
  detail: string;
  thinking: string;
  streaming: boolean;
  ts?: number;
  status: 'streaming' | 'completed';
  estimateTokens: number | null;
}

export interface RunSegment {
  id: string;
  role: RunRole;
  label: string;
  weight: number;
}

export interface RunView {
  turns: number;
  calls: number;
  durationMs: number | null;
  segments: RunSegment[];
  messages: RunMessage[];
}

export interface RunContext {
  cwd?: string;
  tools?: string[];
  systemTokens?: number;
  toolsTokens?: number;
  messageTokens?: number;
}

function estimate(text: string): number | null {
  const chars = text.trim().length;
  return chars ? Math.ceil(chars / 4) : null;
}

function roleOf(type: string): RunRole {
  if (type === 'user') return 'USER';
  if (type === 'assistant') return 'ASSISTANT';
  if (type === 'tool_call') return 'TOOL';
  if (type === 'tool_result') return 'RESULT';
  if (type === 'compact') return 'CONTEXT';
  return 'CONTEXT';
}

export function formatDuration(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function sessionStamp(path?: string): number | null {
  const name = String(path || '').split(/[\\/]/).pop() || '';
  const match = name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isFinite(ms) ? ms : null;
}

export function buildRun(events: RunEvent[] | null | undefined, context: RunContext = {}): RunView {
  const source = (events ?? []).filter((event) => event?.id);
  const messages: RunMessage[] = [];
  if (typeof context.systemTokens === 'number') {
    messages.push({
      id: 'context:system', role: 'SYSTEM', turn: 0, step: 0, title: 'System prompt',
      detail: `Provider breakdown estimate: ~${context.systemTokens} tokens. The full system prompt is not copied into the session journal.`,
      thinking: '', streaming: false, status: 'completed', estimateTokens: context.systemTokens,
    });
  }
  if (context.cwd || context.tools?.length || typeof context.toolsTokens === 'number') {
    messages.push({
      id: 'context:workspace', role: 'CONTEXT', turn: 0, step: 0, title: 'Workspace context',
      detail: [context.cwd, context.tools?.length ? `Tools: ${context.tools.join(', ')}` : '', typeof context.toolsTokens === 'number' ? `Tool schema estimate: ~${context.toolsTokens}` : ''].filter(Boolean).join('\n'),
      thinking: '', streaming: false, status: 'completed', estimateTokens: context.toolsTokens ?? null,
    });
  }
  let turn = 0;
  let step = 0;
  for (const event of source) {
    if (event.type === 'user') { turn += 1; step = 0; }
    if (event.type === 'assistant' || event.type === 'tool_call' || event.type === 'tool_result') step += 1;
    const detail = event.detail || '';
    messages.push({
      id: event.id, role: roleOf(event.type), turn, step, title: event.title || event.type,
      detail, thinking: event.thinking || '', streaming: event.streaming === true, ts: event.ts,
      status: event.streaming ? 'streaming' : 'completed', estimateTokens: estimate(`${detail}\n${event.thinking || ''}`),
    });
  }
  const stamps = source.map((event) => event.ts).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const segments = source.map((event, index) => {
    const next = source[index + 1]?.ts;
    const weight = typeof event.ts === 'number' && typeof next === 'number' ? Math.max(1, next - event.ts) : 1;
    return { id: event.id, role: roleOf(event.type), label: event.title || event.type, weight };
  });
  return {
    turns: source.filter((event) => event.type === 'user').length,
    calls: source.filter((event) => event.type === 'tool_call').length,
    durationMs: stamps.length >= 2 ? Math.max(0, stamps[stamps.length - 1] - stamps[0]) : null,
    segments, messages,
  };
}
