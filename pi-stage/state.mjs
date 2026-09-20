export const MAX_EVENTS = 500;
export const MAX_DETAIL_CHARS = 2_000;
export const MAX_MESSAGE_CHARS = 48 * 1024;

export function clip(value, max = MAX_DETAIL_CHARS) {
  const text = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export class StageState {
  events = [];
  snapshot = {};
  listeners = new Set();

  upsert(partial) {
    const event = {
      id: partial.id ?? `${Date.now()}-${this.events.length}`,
      ts: partial.ts ?? Date.now(),
      type: String(partial.type || "event"),
      title: partial.title ? clip(partial.title, 200) : undefined,
      detail: partial.detail ? clip(partial.detail, partial.maxDetailChars ?? MAX_DETAIL_CHARS) : undefined,
      thinking: partial.thinking ? clip(partial.thinking, MAX_DETAIL_CHARS) : undefined,
      streaming: partial.streaming === true,
    };
    const existing = this.events.findIndex((item) => item.id === event.id);
    if (existing >= 0) this.events[existing] = event;
    else this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.emit(event);
    return event;
  }

  push(partial) {
    return this.upsert({ ...partial, id: partial.id ?? `${Date.now()}-${this.events.length}-${Math.random().toString(16).slice(2)}` });
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  replace(events) {
    this.events = Array.isArray(events) ? events.slice(-MAX_EVENTS) : [];
    this.emit({ type: "snapshot", payload: this.toJSON() });
    return this.events;
  }

  emit(event) {
    for (const fn of this.listeners) fn(event);
  }

  mergeSnapshot(patch) {
    this.snapshot = { ...this.snapshot, ...patch };
  }

  toJSON() {
    return { ...this.snapshot, events: this.events };
  }

  reset() {
    this.events = [];
    this.snapshot = {};
    this.listeners.clear();
  }
}

export const stageState = new StageState();
