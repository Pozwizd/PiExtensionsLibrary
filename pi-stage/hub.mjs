export function createHub() {
  const sessions = new Map();
  const listeners = new Set();
  const inboxes = new Map();

  function emit(event) {
    for (const listener of listeners) listener(event);
  }

  function summary(row) {
    return {
      id: row.id,
      pid: row.pid,
      name: row.name ?? null,
      cwd: row.cwd ?? "",
      model: row.model ?? "",
      running: row.running === true,
      connected: row.connected === true,
      mode: row.mode ?? null,
      updatedAt: row.updatedAt,
    };
  }

  function list() {
    return [...sessions.values()].map(summary).sort((left, right) => (left.pid ?? 0) - (right.pid ?? 0) || left.id.localeCompare(right.id));
  }

  function touch(id) {
    emit({ type: "sessions", sessions: list() });
    emit({ type: "touch", id });
  }

  function boxFor(id) {
    let box = inboxes.get(id);
    if (!box) {
      box = { prompts: [], abort: false, waiters: [] };
      inboxes.set(id, box);
    }
    return box;
  }

  function wake(box) {
    const waiter = box.waiters.shift();
    if (waiter) waiter();
  }

  return {
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    list,
    get(id) {
      return sessions.get(id) ?? null;
    },
    upsert(input) {
      const id = String(input?.id || "");
      if (!id) return null;
      const prev = sessions.get(id);
      const row = {
        id,
        pid: input.pid ?? prev?.pid,
        name: input.name ?? prev?.name ?? null,
        cwd: input.cwd ?? prev?.cwd ?? "",
        model: input.model ?? prev?.model ?? "",
        thinking: input.thinking ?? prev?.thinking ?? "",
        ready: input.ready ?? prev?.ready ?? true,
        ui: input.ui ?? prev?.ui ?? { dialogs: [], notices: [], statuses: {} },
        management: input.management ?? prev?.management ?? null,
        running: input.running === true,
        connected: input.connected !== false,
        mode: input.mode ?? prev?.mode ?? null,
        context: input.context ?? prev?.context ?? null,
        stats: input.stats ?? prev?.stats ?? null,
        tools: Array.isArray(input.tools) ? input.tools : prev?.tools ?? [],
        commands: Array.isArray(input.commands) ? input.commands : prev?.commands ?? [],
        events: Array.isArray(input.events) ? input.events : prev?.events ?? [],
        updatedAt: Date.now(),
      };
      sessions.set(id, row);
      touch(id);
      return row;
    },
    disconnect(id) {
      const row = sessions.get(id);
      if (!row) return false;
      row.connected = false;
      row.running = false;
      row.updatedAt = Date.now();
      touch(id);
      return true;
    },
    enqueuePrompt(id, text) {
      const row = sessions.get(id);
      if (!row?.connected) return false;
      const box = boxFor(id);
      box.prompts.push(text);
      wake(box);
      return true;
    },
    enqueueAbort(id) {
      const row = sessions.get(id);
      if (!row?.connected) return false;
      const box = boxFor(id);
      box.abort = true;
      wake(box);
      return true;
    },
    waitInbox(id, timeoutMs = 20000) {
      const box = boxFor(id);
      const take = () => {
        const prompts = box.prompts.splice(0);
        const abort = box.abort;
        box.abort = false;
        return { prompts, abort };
      };
      if (box.prompts.length || box.abort) return Promise.resolve(take());
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          box.waiters = box.waiters.filter((item) => item !== finish);
          resolve({ prompts: [], abort: false });
        }, timeoutMs);
        const finish = () => {
          clearTimeout(timer);
          resolve(take());
        };
        box.waiters.push(finish);
      });
    },
  };
}
