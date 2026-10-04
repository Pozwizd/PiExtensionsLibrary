import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildContext } from './context.mjs';
import { eventsFromSessionBranch, messageText } from './journal.mjs';
import { flattenTree, resolvePiCli } from './sdk-utils.mjs';
import { availableCommands, parseHostCommand } from './commands.mjs';
import { acquireSessionStore } from './session-ownership.mjs';
import { createWebUI } from './web-ui.mjs';

export function createSdkAgent(options = {}) {
  let sdk = options.sdk;
  let runtime, store, hub, unsubscribe, ui, refreshTimer;
  let sessionId = '', liveMessage, operation = false, stopping = false, ready = false;
  const tasks = new Set();
  const cwd = options.cwd || process.cwd();

  function current(id) {
    if (!runtime || stopping) throw new Error('STAGE_AGENT_NOT_READY');
    if (id && id !== runtime.session.sessionId) throw new Error('STALE_SESSION');
    return runtime.session;
  }
  function changed() {
    if (stopping || refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = undefined; refresh(); }, 50);
  }
  function refresh() {
    if (!runtime || !hub || stopping) return null;
    const session = runtime.session;
    const previous = sessionId;
    sessionId = session.sessionId;
    if (previous && previous !== sessionId) hub.disconnect(previous);
    const events = eventsFromSessionBranch(session.sessionManager.getBranch());
    if (liveMessage) events.push({ id: 'live:assistant', type: 'assistant', title: 'Assistant',
      detail: messageText(liveMessage), thinking: messageText(liveMessage, 'thinking'), streaming: true });
    const active = new Set(session.getActiveToolNames());
    let context = null;
    try {
      context = buildContext({ systemPrompt: session.systemPrompt,
        tools: session.getAllTools().filter((tool) => active.has(tool.name)),
        branch: session.sessionManager.getBranch(), usage: session.getContextUsage() });
    } catch { /* usage can be unavailable during startup */ }
    return hub.upsert({ id: sessionId, pid: process.pid, cwd: session.sessionManager.getCwd(),
      name: session.sessionManager.getSessionName() || null, model: session.model?.id || '',
      running: !session.isIdle || tasks.size > 0 || operation, connected: true, ready,
      mode: 'sdk', thinking: session.thinkingLevel, tools: [...active], context, events,
      commands: availableCommands(session), ui: ui?.snapshot() });
  }
  function report(error) { ui?.context.notify(error instanceof Error ? error.message : String(error), 'error'); }
  async function bind() {
    ready = false;
    ui?.dispose();
    unsubscribe?.();
    liveMessage = undefined;
    const session = current();
    // Theme text helpers only. Terminal component factories are explicitly unsupported.
    const theme = Object.fromEntries(['fg', 'bg'].map((key) => [key, (_color, text) => text]));
    for (const key of ['bold', 'italic', 'dim', 'underline', 'inverse', 'strikethrough']) theme[key] = (text) => text;
    ui = createWebUI({ changed, theme, defaultTimeout: options.dialogTimeout });
    unsubscribe = session.subscribe((event) => {
      if (event.type === 'message_update' && event.message?.role === 'assistant') liveMessage = event.message;
      if (event.type === 'message_end' && event.message?.role === 'assistant') liveMessage = undefined;
      if (event.type === 'agent_settled') liveMessage = undefined;
      changed();
    });
    refresh(); // Startup dialogs must be reachable before bindExtensions resolves.
    const useHostControls = async () => { throw new Error('Use Stage session controls for session replacement/reload'); };
    await session.bindExtensions({ mode: 'rpc', uiContext: ui.context,
      abortHandler: () => { ui.cancelAll(); void session.abort().catch(report); },
      shutdownHandler: () => { ui.context.notify('Stop Stage with Ctrl+C in its launcher.', 'warning'); },
      commandContextActions: { waitForIdle: () => session.waitForIdle(),
        newSession: useHostControls, switchSession: useHostControls, fork: useHostControls,
        navigateTree: useHostControls, reload: useHostControls },
      onError: (error) => report(error.error || error) });
    ready = true;
    refresh();
  }
  function assertIdle(id) {
    const session = current(id);
    if (!ready || operation || tasks.size || !session.isIdle || session.isBashRunning) throw new Error('AGENT_BUSY');
    return session;
  }
  async function control(id, body) {
    const session = assertIdle(id);
    operation = true;
    let result;
    try {
      switch (body?.action) {
        case 'navigate':
          if (!session.sessionManager.getEntry(body.entryId)) throw new Error('ENTRY_NOT_FOUND');
          result = await session.navigateTree(body.entryId, { summarize: body.summarize === true }); break;
        case 'model': {
          const models = await runtime.services.modelRuntime.getAvailable();
          const model = models.find((item) => item.provider === body.provider && item.id === body.modelId);
          if (!model) throw new Error('MODEL_NOT_FOUND');
          await session.setModel(model); break;
        }
        case 'thinking':
          if (!session.getAvailableThinkingLevels().includes(body.level)) throw new Error('INVALID_THINKING_LEVEL');
          session.setThinkingLevel(body.level); break;
        case 'new': result = await runtime.newSession(); break;
        case 'switch': result = await runtime.switchSession(store.assertOwned(body.path)); break;
        case 'fork':
          if (!session.getUserMessagesForForking().some((entry) => entry.entryId === body.entryId)) throw new Error('INVALID_FORK_ENTRY');
          result = await runtime.fork(body.entryId); break;
        case 'clone': {
          const leaf = session.sessionManager.getLeafId();
          if (!leaf) throw new Error('NO_LEAF');
          result = await runtime.fork(leaf, { position: 'at' }); break;
        }
        case 'compact': result = await session.compact(typeof body.text === 'string' ? body.text : undefined); break;
        case 'name':
          if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 256) throw new Error('INVALID_SESSION_NAME');
          session.setSessionName(body.name.trim()); break;
        default: throw new Error('UNKNOWN_ACTION');
      }
      return { ok: true, id: current().sessionId, cancelled: result?.cancelled === true,
        editorText: result?.editorText ?? result?.selectedText };
    } finally { operation = false; refresh(); }
  }
  return {
    owns: (id) => !stopping && !!runtime && runtime.session.sessionId === id,
    async start(targetHub) {
      hub = targetHub;
      store = acquireSessionStore(options.sessionDir);
      try {
        if (!sdk) {
          process.env.PI_STAGE_RPC = '1';
          const root = join(dirname(resolvePiCli(options.cliPath)), '..', '..');
          sdk = await import(pathToFileURL(join(root, 'dist', 'index.js')).href);
        }
        const createRuntime = async ({ cwd: nextCwd, sessionManager, sessionStartEvent }) => {
          const services = await sdk.createAgentSessionServices({ cwd: nextCwd, ...options.servicesOptions });
          try { return { ...(await sdk.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })), services, diagnostics: services.diagnostics }; }
          catch (error) { throw error; }
        };
        // Never continueRecent: console sessions may still have a live writer.
        const manager = options.session ? sdk.SessionManager.open(store.assertOwned(options.session), store.root)
          : sdk.SessionManager.create(cwd, store.root);
        runtime = await sdk.createAgentSessionRuntime(createRuntime, { cwd: manager.getCwd(), agentDir: sdk.getAgentDir(), sessionManager: manager });
        runtime.setBeforeSessionInvalidate(() => { ready = false; ui?.dispose(); unsubscribe?.(); liveMessage = undefined; });
        runtime.setRebindSession(bind);
        await bind();
        return refresh();
      } catch (error) { await this.stop(); throw error; }
    },
    async prompt(id, text) {
      const session = current(id);
      if (!ready || operation) throw new Error('AGENT_BUSY');
      const parsed = parseHostCommand(text, availableCommands(session));
      if (parsed?.picker || parsed?.tree) return parsed;
      if (parsed?.action) return control(id, parsed);
      // Accepted != finished. Keep errors after acceptance visible in the session.
      if (tasks.size || !session.isIdle) throw new Error('AGENT_BUSY');
      let accept, reject, accepted = false;
      const acknowledgement = new Promise((resolve, fail) => { accept = resolve; reject = fail; });
      const task = Promise.resolve().then(async () => {
        if (text.startsWith('!')) { accepted = true; accept({ accepted: true }); await session.executeBash(text.slice(1).trim()); }
        else await session.prompt(text, { preflightResult: (disposition) => { accepted = true; accept({ disposition }); } });
      });
      tasks.add(task);
      task.then(() => { if (!accepted) accept({ disposition: 'handled' }); }, (error) => { if (accepted) report(error); else reject(error); })
        .finally(() => { tasks.delete(task); changed(); });
      refresh();
      return acknowledgement;
    },
    async abort(id) { const session = current(id); ui?.cancelAll(); session.abortBash(); await session.abort(); refresh(); },
    async tree(id) {
      const session = current(id);
      return { leafId: session.sessionManager.getLeafId(), nodes: flattenTree(session.sessionManager.getTree()) };
    },
    async console(id) {
      const session = current(id);
      const [models, sessions] = await Promise.all([runtime.services.modelRuntime.getAvailable(), sdk.SessionManager.listAll(store.root)]);
      current(id); // Reject stale responses after a session replacement.
      return { id, model: session.model ? `${session.model.provider}/${session.model.id}` : '',
        thinking: session.thinkingLevel, levels: session.getAvailableThinkingLevels(),
        models: models.map(({ provider, id, name }) => ({ provider, id, name })),
        sessions: sessions.map(({ id, name, cwd, path }) => ({ id, name, cwd, path })) };
    },
    control,
    async answer(id, body) { current(id); ui.answer(body); refresh(); return { ok: true }; },
    async stop() {
      if (stopping) return;
      stopping = true;
      clearTimeout(refreshTimer);
      ui?.dispose(); unsubscribe?.();
      try {
        if (runtime) { runtime.session.abortBash(); await runtime.session.abort(); await Promise.allSettled([...tasks]); await runtime.dispose(); }
      } finally { runtime = undefined; store?.release(); if (sessionId) hub?.disconnect(sessionId); }
    },
  };
}
