import { createServer } from 'node:http';
import {
  MAX_CLIENT_ID_LENGTH,
  MAX_HTTP_BODY_BYTES,
} from '../extension/protocol/constants.js';
import {
  createProtocolError,
  extractErrorCode,
  httpStatusForErrorCode,
} from '../extension/protocol/errors.js';
import {
  isAllowedHttpOrigin,
  isAllowedLoopbackHost,
  isAuthorizedBearer,
} from './auth.mjs';
import { handleControlRoutes } from './routes/control.mjs';
import { handleInspectionRoutes } from './routes/inspection.mjs';
import { handleNetworkRoutes } from './routes/network.mjs';
import { handleStatusRoutes } from './routes/status.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

function parseClientId(headerValue) {
  if (headerValue === undefined) return '';
  if (Array.isArray(headerValue)) {
    throw createProtocolError('MISSING_CLIENT_ID');
  }
  const trimmed = String(headerValue).trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_CLIENT_ID_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw createProtocolError('MISSING_CLIENT_ID');
  }
  return trimmed;
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    const hardAbortBytes = Math.max(maxBytes * 16, 4 * 1024 * 1024);
    let exceeded = Number.isFinite(contentLength) && contentLength > maxBytes;
    let totalBytes = 0;
    const chunks = [];
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        if (totalBytes > hardAbortBytes) {
          req.destroy();
          finish(reject, createProtocolError('PAYLOAD_TOO_LARGE'));
        }
        return;
      }
      if (!exceeded) {
        chunks.push(chunk);
      }
    });

    req.on('error', (error) => {
      finish(reject, createProtocolError('INVALID_REQUEST', error?.message || 'INVALID_REQUEST'));
    });

    req.on('end', () => {
      if (exceeded) {
        finish(reject, createProtocolError('PAYLOAD_TOO_LARGE'));
        return;
      }

      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        finish(resolve, {});
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        finish(reject, createProtocolError('INVALID_JSON'));
        return;
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish(reject, createProtocolError('INVALID_REQUEST'));
        return;
      }

      finish(resolve, parsed);
    });
  });
}

function resolveBrowserId(url, body) {
  const queryValue = url.searchParams.get('browserId');
  const bodyValue = body?.browserId;

  if (bodyValue !== undefined && typeof bodyValue !== 'string') {
    throw createProtocolError('INVALID_REQUEST');
  }

  const fromQuery = typeof queryValue === 'string' ? queryValue.trim() : '';
  const fromBody = typeof bodyValue === 'string' ? bodyValue.trim() : '';

  if (fromQuery && fromBody && fromQuery !== fromBody) {
    throw createProtocolError('INVALID_REQUEST');
  }

  return fromBody || fromQuery;
}

export function createHttpRouter({
  host = '127.0.0.1',
  port = 0,
  token,
  expectedExtensionOrigin = '',
  registry,
  maxHttpBodyBytes = MAX_HTTP_BODY_BYTES,
  requestShutdown = null,
  logger = { log() {}, warn() {}, error() {} },
}) {
  let server = null;
  let boundPort = port;

  const routeHandlers = [
    handleStatusRoutes,
    handleInspectionRoutes,
    handleNetworkRoutes,
    handleControlRoutes,
  ];

  async function handleRequest(req, res) {
    const respondJson = (statusCode, payload, extraHeaders = {}) => {
      if (res.headersSent) return;
      res.writeHead(statusCode, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...extraHeaders,
      });
      res.end(JSON.stringify(payload));
    };

    const respondExtension = (response) => {
      const { type: _type, id: _id, ok: _ok, ...payload } = response || {};
      respondJson(200, { ok: true, ...payload });
    };

    const respondError = (error) => {
      const errorCode = error?.errorCode || extractErrorCode(error);
      const message = (typeof error?.message === 'string' && error.message) || errorCode;
      const details =
        error?.details && typeof error.details === 'object' && !Array.isArray(error.details)
          ? error.details
          : undefined;
      const statusCode = httpStatusForErrorCode(errorCode || message);
      respondJson(statusCode, {
        ok: false,
        error: message,
        errorCode,
        ...(details ? { details } : {}),
      });
    };

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const method = String(req.method || 'GET').toUpperCase();

    if (!isAllowedLoopbackHost(req.headers.host)) {
      logger.warn('HTTP host rejected', { host: req.headers.host, path: url.pathname });
      respondJson(403, { ok: false, error: 'ORIGIN_NOT_ALLOWED', errorCode: 'ORIGIN_NOT_ALLOWED' });
      return;
    }

    if (!isAllowedHttpOrigin(req.headers.origin, expectedExtensionOrigin)) {
      logger.warn('HTTP origin rejected', { origin: req.headers.origin, path: url.pathname });
      respondJson(403, { ok: false, error: 'ORIGIN_NOT_ALLOWED', errorCode: 'ORIGIN_NOT_ALLOWED' });
      return;
    }

    if (!isAuthorizedBearer(req.headers.authorization, token)) {
      logger.warn('HTTP authentication failed', { method, path: url.pathname });
      respondJson(
        401,
        { ok: false, error: 'UNAUTHORIZED', errorCode: 'UNAUTHORIZED' },
        { 'www-authenticate': 'Bearer' },
      );
      return;
    }

    try {
      const body =
        method === 'POST' || method === 'PUT' || method === 'PATCH'
          ? await readJsonBody(req, maxHttpBodyBytes)
          : {};

      const clientId = parseClientId(req.headers['x-pi-client-id']);
      const browserId = resolveBrowserId(url, body);

      const ctx = {
        req,
        res,
        url,
        method,
        pathname: url.pathname,
        body,
        browserId,
        clientId,
        registry,
        logger,
        requestShutdown,
        respondJson,
        respondExtension,
        respondError,
        requireClientId() {
          if (!clientId) {
            throw createProtocolError('MISSING_CLIENT_ID');
          }
          return clientId;
        },
      };

      for (const handler of routeHandlers) {
        const handled = await handler(ctx);
        if (handled) return;
      }

      logger.warn('HTTP 404', method, url.pathname);
      respondJson(404, { ok: false, error: 'NOT_FOUND', errorCode: 'NOT_FOUND' });
    } catch (error) {
      logger.warn('HTTP request failed', {
        method,
        path: url.pathname,
        error: error?.message || String(error),
      });
      respondError(error);
    }
  }

  async function start() {
    if (server) return { port: boundPort };

    return new Promise((resolve, reject) => {
      const httpServer = createServer((req, res) => {
        handleRequest(req, res).catch((error) => {
          logger.error('Unhandled HTTP router error', error?.message || String(error));
          if (!res.headersSent) {
            res.writeHead(500, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
            res.end(JSON.stringify({ ok: false, error: 'INTERNAL_ERROR', errorCode: 'INTERNAL_ERROR' }));
          }
        });
      });

      const onError = (error) => {
        httpServer.off('listening', onListening);
        reject(error);
      };

      const onListening = () => {
        httpServer.off('error', onError);
        server = httpServer;
        const addr = httpServer.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : port;
        httpServer.on('error', (error) => {
          logger.error('HTTP server error', error?.message || String(error));
        });
        resolve({ port: boundPort });
      };

      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });
  }

  async function close() {
    if (!server) return;
    const httpServer = server;
    server = null;
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
    });
  }

  return {
    start,
    close,
    get port() {
      return boundPort;
    },
  };
}
