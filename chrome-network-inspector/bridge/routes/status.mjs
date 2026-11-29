import { BRIDGE_PROTOCOL_VERSION, CAPABILITIES } from '../../extension/protocol/constants.js';

export async function handleStatusRoutes(ctx) {
  if (ctx.method === 'GET' && ctx.pathname === '/status') {
    const payload = {
      ok: true,
      bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION,
      bridgeCapabilities: [...CAPABILITIES],
      authentication: 'bearer',
      ...ctx.registry.getStatus(),
    };
    ctx.logger.log('HTTP /status', { connected: payload.connected, browserCount: payload.browserCount });
    ctx.respondJson(200, payload);
    return true;
  }

  if (ctx.method === 'POST' && ctx.pathname === '/admin/shutdown' && typeof ctx.requestShutdown === 'function') {
    ctx.logger.log('HTTP /admin/shutdown requested');
    let triggered = false;
    const trigger = () => {
      if (triggered) return;
      triggered = true;
      setImmediate(() => {
        ctx.requestShutdown();
      });
    };
    ctx.res.once('finish', trigger);
    setTimeout(trigger, 50);
    ctx.respondJson(200, { ok: true, shuttingDown: true });
    return true;
  }

  if (ctx.method === 'GET' && ctx.pathname === '/browsers') {
    ctx.logger.log('HTTP /browsers');
    if (ctx.registry.listConnected().length === 0) {
      await ctx.registry.waitForBrowserConnection('').catch(() => {});
      if (ctx.registry.listConnected().length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    ctx.respondJson(200, { ok: true, browsers: ctx.registry.listConnected() });
    return true;
  }

  return false;
}
