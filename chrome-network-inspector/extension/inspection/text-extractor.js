import {
  DEFAULT_TEXT_MAX_CHARS,
  MAX_TEXT_MAX_CHARS,
  MIN_TEXT_MAX_CHARS,
} from '../protocol/constants.js';
import { createProtocolError } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';
import { extractAccessibilityOutline } from '../injected/outline-extractor.js';
import { isNoisyAwsConsoleFrame } from './tab-resolver.js';

const TEXT_SNAPSHOT_TTL_MS = 2 * 60 * 1000;
const MAX_SNAPSHOT_CHARS = 500_000;

export function normalizeExtractedText(text) {
  return String(text || '')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+\n/g, '\n')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncateLine(text, max = 280) {
  const normalized = normalizeExtractedText(text).replace(/\n+/g, ' / ');
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

function isDuplicateFrameText(text, existingParts) {
  if (!text) return true;
  if (text.length < 20) return true;

  for (const part of existingParts) {
    if (part === text) return true;
    if (text.length <= 2000 && part.includes(text)) return true;
    if (part.length <= 2000 && text.includes(part)) return true;
  }

  return false;
}

function joinFrameTexts(frames) {
  const usefulFrames = frames.filter((frame) => frame.text && !isNoisyAwsConsoleFrame(frame));
  const topFrame = usefulFrames.find((frame) => frame.frameId === 0 || frame.isTop);
  const sortedExtraFrames = usefulFrames
    .filter((frame) => frame !== topFrame)
    .sort((a, b) => (b.text?.length || 0) - (a.text?.length || 0));

  const parts = [];

  if (topFrame?.text) {
    parts.push(topFrame.text);
  }

  for (const frame of sortedExtraFrames) {
    if (isDuplicateFrameText(frame.text, parts)) continue;

    const label = frame.title || frame.url || `frame ${frame.frameId}`;
    parts.push(`[frame] ${truncateLine(label, 180)}\n${frame.text}`);
  }

  if (parts.length > 0) return normalizeExtractedText(parts.join('\n\n---\n\n'));

  const fallback = frames
    .filter((frame) => frame.text)
    .sort((a, b) => (b.text?.length || 0) - (a.text?.length || 0))[0];

  return fallback?.text || '';
}

function summarizeStats(frames) {
  return frames.reduce(
    (acc, frame) => {
      const stats = frame.stats || {};
      for (const key of ['buttons', 'links', 'inputs', 'headings', 'tables', 'treeItems', 'textLines']) {
        acc[key] += Number(stats[key] || 0);
      }
      return acc;
    },
    { buttons: 0, links: 0, inputs: 0, headings: 0, tables: 0, treeItems: 0, textLines: 0 },
  );
}

export function createTextExtractor({
  scriptingApi = globalThis.chrome?.scripting,
  tabResolver,
  permissionsGuard,
  snapshotStore,
  defaultOwner = 'extension-ui',
  snapshotTtlMs = TEXT_SNAPSHOT_TTL_MS,
  logger = { log() {}, warn() {}, error() {} },
  cryptoObj = globalThis.crypto,
} = {}) {
  const extractionPromises = new Map();

  async function extractActiveTabTextOnce(tabId) {
    const tab = await tabResolver.requireReadableTab(tabId);
    logger.log('extractActiveTabText start', tab.url);

    const snapshotId = cryptoObj.randomUUID();
    const results = await scriptingApi.executeScript({
      target: { tabId: tab.id, allFrames: true },
      args: [snapshotId],
      func: extractAccessibilityOutline,
    });

    const frames = (results || [])
      .filter((item) => item?.result)
      .map((item) => ({
        frameId: item.frameId,
        url: item.result.url || '',
        title: item.result.title || '',
        isTop: !!item.result.isTop,
        text: normalizeExtractedText(item.result.text || ''),
        stats: item.result.stats || {},
        visitedNodes: Number(item.result.visitedNodes || 0),
        durationMs: Number(item.result.durationMs || 0),
        truncationReasons: Array.isArray(item.result.truncationReasons) ? item.result.truncationReasons : [],
        truncated: !!item.result.truncated,
      }));

    const usefulFrames = frames.filter((frame) => frame.text && !isNoisyAwsConsoleFrame(frame));
    const truncationReasons = [...new Set(usefulFrames.flatMap((frame) => frame.truncationReasons))];
    const joinedText = joinFrameTexts(frames);
    const text = joinedText.slice(0, MAX_SNAPSHOT_CHARS);
    if (joinedText.length > text.length) truncationReasons.push('snapshot-char-limit');

    const capturedAt = new Date().toISOString();
    const payload = {
      snapshotId,
      tabId: tab.id,
      windowId: tab.windowId,
      capturedAt,
      expiresAt: new Date(Date.now() + snapshotTtlMs).toISOString(),
      url: sanitizeUrl(tab.url),
      title: tab.title || frames.find((frame) => frame.isTop)?.title || '',
      text,
      textMode: 'accessibility-outline-v2',
      frameCount: frames.length,
      usefulFrameCount: usefulFrames.length,
      skippedNoisyFrameCount: frames.filter(isNoisyAwsConsoleFrame).length,
      truncated: usefulFrames.some((frame) => frame.truncated) || joinedText.length > text.length,
      truncationReasons,
      extraction: {
        visitedNodes: usefulFrames.reduce((sum, frame) => sum + frame.visitedNodes, 0),
        durationMs: usefulFrames.reduce((sum, frame) => sum + frame.durationMs, 0),
      },
      stats: summarizeStats(usefulFrames),
    };

    logger.log(
      'extractActiveTabText done',
      payload.url,
      `len=${payload.text?.length || 0}`,
      `mode=${payload.textMode}`,
      `frames=${payload.frameCount}`,
      `skipped=${payload.skippedNoisyFrameCount}`,
    );
    return payload;
  }

  async function extractActiveTabText(tabId, ownerClientId = defaultOwner) {
    const tabKey = tabId === undefined || tabId === null ? 'active' : `tab:${tabId}`;
    const key = `${ownerClientId}:${tabKey}`;
    const existing = extractionPromises.get(key);
    if (existing) {
      logger.log('joining extraction already in progress', key);
      return existing;
    }

    const promise = extractActiveTabTextOnce(tabId);
    extractionPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      extractionPromises.delete(key);
    }
  }

  async function readTabText(options = {}) {
    await permissionsGuard.assertReadAllowed();
    snapshotStore.cleanup();

    const ownerClientId = options.clientId || defaultOwner;
    const requestedSnapshotId = typeof options.snapshotId === 'string' ? options.snapshotId.trim() : '';
    let snapshot;

    if (requestedSnapshotId) {
      snapshot = snapshotStore.get(requestedSnapshotId);
      if (!snapshot) throw createProtocolError('SNAPSHOT_EXPIRED', 'SNAPSHOT_EXPIRED');
      if (options.tabId !== undefined && Number(options.tabId) !== snapshot.tabId) {
        throw createProtocolError('SNAPSHOT_TAB_MISMATCH', 'SNAPSHOT_TAB_MISMATCH');
      }
      if (snapshot.ownerClientId !== ownerClientId) {
        throw createProtocolError('SNAPSHOT_NOT_OWNED', 'SNAPSHOT_NOT_OWNED');
      }
    } else {
      snapshot = await extractActiveTabText(options.tabId, ownerClientId);
      snapshotStore.set(snapshot, ownerClientId);
    }

    const rawOffset = Number.isInteger(options.offset) ? options.offset : 0;
    const rawMaxChars = Number.isInteger(options.maxChars) ? options.maxChars : DEFAULT_TEXT_MAX_CHARS;
    const offset = Math.min(Math.max(rawOffset, 0), snapshot.text.length);
    const maxChars = Math.min(Math.max(rawMaxChars, MIN_TEXT_MAX_CHARS), MAX_TEXT_MAX_CHARS);
    const text = snapshot.text.slice(offset, offset + maxChars);
    const nextOffset = offset + text.length < snapshot.text.length ? offset + text.length : undefined;
    const { expiresAtMs: _expiresAtMs, ownerClientId: _ownerClientId, ...metadata } = snapshot;

    return {
      ...metadata,
      text,
      sourceTextLength: snapshot.text.length,
      offset,
      returnedCharacters: text.length,
      nextOffset,
    };
  }

  return {
    extractActiveTabText,
    readTabText,
  };
}
