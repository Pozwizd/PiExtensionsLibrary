import { randomUUID } from 'node:crypto';

const SETTINGS = {
  compactionEnabled: ['getCompactionEnabled', 'setCompactionEnabled', 'compaction'],
  retryEnabled: ['getRetryEnabled', 'setRetryEnabled', 'retry'],
  hideThinkingBlock: ['getHideThinkingBlock', 'setHideThinkingBlock', 'hideThinkingBlock'],
  transport: ['getTransport', 'setTransport', 'transport'],
};
const bounded = (value) => String(value ?? '').slice(0, 4000);
function safeUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href.length < 16000 ? url.href : undefined;
  } catch { return undefined; }
}

// Only metadata leaves the host. Never serialize login()'s Credential return value,
// resolved auth, provider configuration, settings.json as a whole, or raw auth errors.
export function createManagement({ models, settings, changed = () => {}, timeoutMs = 600000 }) {
  let providers = [], preferences, flow, job, closed = false;
  function readSettings() {
    const values = Object.fromEntries(Object.entries(SETTINGS).map(([key, [get]]) => [key, settings[get]() ]));
    const project = settings.isProjectTrusted() ? settings.getProjectSettings() : {};
    return { ...values, scope: 'global', projectOverrides: Object.entries(SETTINGS).filter(([key, [, , field]]) =>
      ['compactionEnabled', 'retryEnabled'].includes(key) ? typeof project[field]?.enabled === 'boolean' : project[field] !== undefined
    ).map(([key]) => key) };
  }
  async function catalog() {
    let credentials;
    try { credentials = await models.listCredentials(); }
    catch { throw new Error('AUTH_STATUS_UNAVAILABLE'); }
    providers = models.getProviders().map((provider) => {
      const stored = credentials.find((item) => item.providerId === provider.id);
      return { id: provider.id, name: bounded(provider.name),
        oauth: !!provider.auth?.oauth, subscription: provider.auth?.oauth?.isSubscription === true,
        oauthLabel: bounded(provider.auth?.oauth?.loginLabel || provider.auth?.oauth?.name),
        apiKey: typeof provider.auth?.apiKey?.login === 'function',
        storedType: ['oauth', 'api_key'].includes(stored?.type) ? stored.type : null,
        configured: models.hasConfiguredAuth(provider.id) === true };
    }).sort((a, b) => Number(b.subscription) - Number(a.subscription) || a.name.localeCompare(b.name));
    preferences = readSettings();
    return snapshot();
  }
  function snapshot() { return structuredClone({ providers, settings: preferences, flow: flow?.view ?? null }); }
  function clearPrompt() { if (flow) flow.view.prompt = null; changed(); }
  function prompt(input, active) {
    if (closed || active.controller.signal.aborted) return Promise.reject(new Error('AUTH_CANCELLED'));
    if (!['text', 'secret', 'select', 'manual_code'].includes(input?.type) || active.pending) return Promise.reject(new Error('AUTH_PROMPT_INVALID'));
    const signals = [active.controller.signal, input.signal].filter(Boolean);
    const signal = AbortSignal.any(signals);
    if (signal.aborted) return Promise.reject(new Error('AUTH_PROMPT_CANCELLED'));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const options = input.type === 'select' ? input.options.slice(0, 100).map((item) => ({ id: String(item.id), label: bounded(item.label), description: bounded(item.description) })) : undefined;
      const finish = (value, error) => {
        signal.removeEventListener('abort', abort);
        active.pending = undefined;
        clearPrompt();
        if (error) reject(error); else resolve(value);
      };
      const abort = () => finish(undefined, new Error('AUTH_PROMPT_CANCELLED'));
      active.pending = { id, options, finish };
      active.view.prompt = { id, type: input.type, message: bounded(input.message), placeholder: bounded(input.placeholder), options };
      signal.addEventListener('abort', abort, { once: true });
      changed();
    });
  }
  function notify(event, active) {
    if (active !== flow || active.controller.signal.aborted || closed) return;
    let view;
    if (event.type === 'auth_url') {
      const url = safeUrl(event.url);
      if (url) view = { type: event.type, url, message: bounded(event.instructions) };
    } else if (event.type === 'device_code') {
      const url = safeUrl(event.verificationUri);
      if (url) view = { type: event.type, url, userCode: bounded(event.userCode), message: 'Waiting for device authorization' };
    } else if (['info', 'progress'].includes(event.type)) {
      view = { type: event.type, message: bounded(event.message), links: (event.links || []).slice(0, 5).map((link) => ({ url: safeUrl(link.url), label: bounded(link.label) })).filter((link) => link.url) };
    }
    if (view) { active.view.events.push(view); active.view.events = active.view.events.slice(-20); changed(); }
  }
  return {
    catalog, snapshot,
    get busy() { return !!job; },
    login(providerId, method = 'oauth') {
      if (closed || job) throw new Error('AUTH_BUSY');
      const provider = models.getProvider(providerId);
      if (!provider || !['oauth', 'api_key'].includes(method) ||
        (method === 'oauth' ? !provider.auth?.oauth : typeof provider.auth?.apiKey?.login !== 'function')) throw new Error('AUTH_METHOD_UNAVAILABLE');
      const controller = new AbortController();
      const active = { controller, view: { id: randomUUID(), providerId, method, status: 'running', prompt: null, events: [], message: '' } };
      flow = active;
      const timer = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs, 1), 600000));
      job = Promise.resolve().then(async () => {
        try {
          await models.login(providerId, method, { signal: controller.signal,
            prompt: (input) => prompt(input, active), notify: (event) => notify(event, active) },
          { getDeviceId: () => settings.getOrCreateDeviceId() });
          active.view.status = 'succeeded';
          active.view.message = 'Login saved in Pi auth storage.';
        } catch (error) {
          if (error?.name === 'CredentialSynchronizationError') {
            active.view.status = 'warning'; active.view.message = 'Credentials were saved, but model availability could not be synchronized. Reopen the model menu or restart Stage.';
          } else {
            active.view.status = controller.signal.aborted ? 'cancelled' : 'failed';
            active.view.message = controller.signal.aborted ? 'Login cancelled or timed out.' : 'AUTH_FAILED: login did not complete. No secret error details are shown.';
          }
        } finally {
          clearTimeout(timer);
          controller.abort();
          active.view.prompt = null; active.view.events = [];
          try { await catalog(); } catch { active.view.message += ' AUTH_STATUS_UNAVAILABLE.'; }
          job = undefined;
          changed();
        }
      });
      changed();
      return { accepted: true, flowId: active.view.id };
    },
    answer(body) {
      if (!job || !flow?.pending || body?.flowId !== flow.view.id || body?.promptId !== flow.pending.id) throw new Error('AUTH_PROMPT_EXPIRED');
      if (body.cancelled === true) { flow.controller.abort(); return; }
      if (typeof body.value !== 'string' || !body.value.length || body.value.length > 16000) throw new Error('AUTH_RESPONSE_INVALID');
      if (flow.pending.options && !flow.pending.options.some((item) => item.id === body.value)) throw new Error('AUTH_OPTION_INVALID');
      flow.pending.finish(body.value);
    },
    cancel(id) {
      if (id !== flow?.view.id || !job) throw new Error('AUTH_FLOW_EXPIRED');
      flow.controller.abort();
    },
    async logout(providerId) {
      if (job || closed) throw new Error('AUTH_BUSY');
      if (!models.getProvider(providerId)) throw new Error('PROVIDER_NOT_FOUND');
      try { await models.logout(providerId); }
      catch (error) {
        if (error?.name === 'CredentialSynchronizationError') throw new Error('LOGOUT_SAVED_BUT_MODEL_SYNC_FAILED');
        throw new Error('LOGOUT_FAILED');
      }
      await catalog(); changed();
    },
    async updateSettings(patch) {
      if (job || closed) throw new Error('AUTH_BUSY');
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw new Error('INVALID_SETTINGS');
      for (const [key, value] of Object.entries(patch)) {
        if (!Object.hasOwn(SETTINGS, key) || (key === 'transport' ? !['auto', 'sse', 'websocket', 'websocket-cached'].includes(value) : typeof value !== 'boolean')) throw new Error('INVALID_SETTINGS');
      }
      // Flush existing SDK writes and don't hide pre-existing storage errors.
      await settings.flush();
      if (settings.drainErrors().length) throw new Error('SETTINGS_SAVE_FAILED');
      for (const [key, value] of Object.entries(patch)) settings[SETTINGS[key][1]](value);
      await settings.flush();
      preferences = readSettings(); changed();
      if (settings.drainErrors().length) throw new Error('SETTINGS_SAVE_FAILED');
      return preferences;
    },
    abort() { flow?.controller.abort(); },
    async dispose() { closed = true; flow?.controller.abort(); await job; },
  };
}
