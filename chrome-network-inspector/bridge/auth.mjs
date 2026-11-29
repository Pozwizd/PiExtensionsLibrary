import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_TOKEN_LENGTH, MIN_TOKEN_LENGTH } from '../extension/protocol/constants.js';

export const DEFAULT_TOKEN_FILE = join(
  homedir(),
  '.pi',
  'agent',
  'chrome-network-inspector',
  'bridge-token',
);

export function validateBridgeToken(value) {
  const token = String(value || '').trim();
  return token.length >= MIN_TOKEN_LENGTH && token.length <= MAX_TOKEN_LENGTH;
}

export function loadOrCreateBridgeToken({ token, tokenFile } = {}) {
  const configured = String(token || '').trim();
  if (configured) {
    if (!validateBridgeToken(configured)) {
      throw new Error(
        `Bridge token must contain between ${MIN_TOKEN_LENGTH} and ${MAX_TOKEN_LENGTH} characters.`,
      );
    }
    return { token: configured, tokenFile: tokenFile || DEFAULT_TOKEN_FILE };
  }

  const targetFile = tokenFile || DEFAULT_TOKEN_FILE;
  if (existsSync(targetFile)) {
    const existing = readFileSync(targetFile, 'utf8').trim();
    if (validateBridgeToken(existing)) {
      return { token: existing, tokenFile: targetFile };
    }
    throw new Error(`Bridge token file is invalid: ${targetFile}`);
  }

  const generated = randomBytes(32).toString('hex');
  try {
    mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
    writeFileSync(targetFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return { token: generated, tokenFile: targetFile };
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const existing = readFileSync(targetFile, 'utf8').trim();
      if (validateBridgeToken(existing)) {
        return { token: existing, tokenFile: targetFile };
      }
    }
    throw error;
  }
}

export function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ''), 'utf8');
  const rightBuffer = Buffer.from(String(right || ''), 'utf8');
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function isAuthorizedBearer(authorizationHeader, expectedToken) {
  return safeEqual(String(authorizationHeader || ''), `Bearer ${expectedToken}`);
}

export function isAllowedExtensionOrigin(origin, expectedExtensionOrigin = '') {
  const normalized = String(origin || '').replace(/\/$/, '');
  const configured = String(expectedExtensionOrigin || '').replace(/\/$/, '');
  if (configured) return safeEqual(normalized, configured);
  return /^chrome-extension:\/\/[a-p]{32}$/.test(normalized);
}

export function isValidBrowserId(browserId) {
  return /^[a-f\d-]{36}:(regular|incognito)$/i.test(String(browserId || '').trim());
}

export function isAllowedLoopbackHost(hostHeader) {
  if (!hostHeader) return true;
  const host = String(hostHeader).trim().toLowerCase();
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(host);
}

export function isAllowedHttpOrigin(originHeader, expectedExtensionOrigin = '') {
  if (!originHeader) return true;
  const normalized = String(originHeader).trim().replace(/\/$/, '');
  if (isAllowedExtensionOrigin(normalized, expectedExtensionOrigin)) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i.test(normalized);
}
