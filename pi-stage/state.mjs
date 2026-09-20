export const MAX_EVENTS = 500;
export const MAX_DETAIL_CHARS = 2_000;

export function clip(value, max = MAX_DETAIL_CHARS) {
  const text = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export class StageState {
  events = [];
  snapshot = {};
  listeners = new Set();

  push(partial) {
    const event = {
      id: partial.id ?? `${Date.now()}-${this.events.length}`,
      ts: partial.ts ?? Date.now(),
      type: String(partial.type || "event"),
      title: partial.title ? clip(partial.title, 200) : undefined,
      detail: partial.detail ? clip(partial.detail) : undefined,
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    for (const fn of this.listeners) fn(event);
    return event;
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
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
