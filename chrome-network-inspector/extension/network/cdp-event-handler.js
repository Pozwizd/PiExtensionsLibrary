import {
  headerValue,
  inferFormat,
  normalizeHeaders,
  truncateUtf8,
} from './exchange-serializer.js';
import {
  addRecord,
  appendStreamItem,
  applyBodyLimit,
  clearPendingExtrasForRequest,
  createRecord,
  currentRecord,
  markRedirect,
  queuePendingExtra,
} from './record-store.js';

function isTextualResponse(record) {
  const mime = record?.response?.mimeType || headerValue(record?.response?.headers, 'content-type');
  return inferFormat(mime, '', record?.request?.url) !== 'binary';
}

function decodeBase64Utf8(value) {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function createCdpEventHandler({
  debuggerApi = globalThis.chrome?.debugger,
  getSessionByTabId,
  now = () => Date.now(),
} = {}) {
  async function fetchRequestPostData(session, record) {
    if (!record?.request?.hasPostData) {
      if (record) record.requestBodyState = 'none';
      return;
    }
    if (record.request.postData) {
      record.requestBodyState = 'ready';
      return;
    }
    if (!session?.active) {
      record.requestBodyState = 'unavailable';
      return;
    }
    record.requestBodyState = 'pending';
    try {
      const result = await debuggerApi.sendCommand(session.debuggee, 'Network.getRequestPostData', {
        requestId: record.cdpRequestId,
      });
      if (typeof result?.postData === 'string') {
        record.request.postData = result.postData;
        applyBodyLimit(record.request, 'postData', session.maxBodyBytes);
      }
      record.requestBodyState = 'ready';
    } catch (error) {
      record.request.postDataError = error?.message || String(error);
      record.requestBodyState = 'failed';
    }
  }

  async function fetchResponseBody(session, record) {
    if (!record) return;
    if (!isTextualResponse(record)) {
      record.responseBodyState = 'binary-omitted';
      return;
    }
    if (!session?.active) {
      record.responseBodyState = 'unavailable';
      return;
    }
    record.responseBodyState = 'pending';
    try {
      const result = await debuggerApi.sendCommand(session.debuggee, 'Network.getResponseBody', {
        requestId: record.cdpRequestId,
      });
      let body = typeof result?.body === 'string' ? result.body : '';
      if (result?.base64Encoded && body) body = decodeBase64Utf8(body);
      const limited = truncateUtf8(body, session.maxBodyBytes);
      record.responseBody = {
        text: limited.text,
        bytes: limited.bytes,
        truncated: limited.truncated,
        base64EncodedByCdp: result?.base64Encoded === true,
      };
      record.responseBodyState = 'ready';
    } catch (error) {
      record.responseBody = {
        text: '',
        bytes: 0,
        truncated: false,
        error: error?.message || String(error),
      };
      record.responseBodyState = 'failed';
    }
  }

  function handleEvent(source, method, params) {
    const session = getSessionByTabId(source?.tabId);
    if (!session?.active) return;

    if (method === 'Network.requestWillBeSent') {
      const previous = currentRecord(session, params.requestId);
      if (params.redirectResponse && previous) markRedirect(previous, params.redirectResponse);
      const record = createRecord(session, params);
      addRecord(session, record);
      record.requestBodyPromise = fetchRequestPostData(session, record);
      return;
    }

    if (method === 'Network.requestWillBeSentExtraInfo') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.requestExtraInfos.push(params);
      } else {
        queuePendingExtra(session.pendingRequestExtras, params.requestId, params, now());
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.response = params.response || null;
        record.resourceType = params.type || record.resourceType;
        record.state = 'response-received';
      }
      return;
    }

    if (method === 'Network.responseReceivedExtraInfo') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.responseExtraInfos.push(params);
      } else {
        queuePendingExtra(session.pendingResponseExtras, params.requestId, params, now());
      }
      return;
    }

    if (method === 'Network.dataReceived') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.encodedDataLength += Number(params.encodedDataLength || params.dataLength || 0);
      }
      return;
    }

    if (method === 'Network.loadingFinished') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.state = 'finished';
        record.finishedAt = new Date().toISOString();
        record.encodedDataLength = Number(params.encodedDataLength || record.encodedDataLength || 0);
        record.responseBodyPromise = fetchResponseBody(session, record);
      }
      clearPendingExtrasForRequest(session, params.requestId);
      return;
    }

    if (method === 'Network.loadingFailed') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.state = params.canceled ? 'cancelled' : 'failed';
        record.finishedAt = new Date().toISOString();
        record.error = {
          errorText: params.errorText,
          blockedReason: params.blockedReason,
          corsErrorStatus: params.corsErrorStatus,
          canceled: params.canceled === true,
        };
      }
      clearPendingExtrasForRequest(session, params.requestId);
      return;
    }

    if (method === 'Network.eventSourceMessageReceived') {
      appendStreamItem(currentRecord(session, params.requestId), {
        direction: 'received',
        kind: 'sse-event',
        timestamp: params.timestamp,
        eventName: params.eventName,
        eventId: params.eventId,
        data: params.data,
      });
      return;
    }

    if (method === 'Network.webSocketCreated') {
      if (!currentRecord(session, params.requestId)) {
        addRecord(session, createRecord(session, params, 'websocket'));
      }
      return;
    }

    if (method === 'Network.webSocketWillSendHandshakeRequest') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.request.headers = normalizeHeaders(params.request?.headers);
        record.request.webSocketHeadersText = params.request?.headersText;
      }
      return;
    }

    if (method === 'Network.webSocketHandshakeResponseReceived') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.response = params.response || null;
        record.state = 'websocket-open';
      }
      return;
    }

    if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      appendStreamItem(currentRecord(session, params.requestId), {
        direction: method.endsWith('Sent') ? 'sent' : 'received',
        kind: 'websocket-frame',
        timestamp: params.timestamp,
        opcode: params.response?.opcode,
        mask: params.response?.mask,
        payloadData: params.response?.payloadData,
      });
      return;
    }

    if (method === 'Network.webSocketFrameError') {
      appendStreamItem(currentRecord(session, params.requestId), {
        direction: 'received',
        kind: 'websocket-error',
        timestamp: params.timestamp,
        data: params.errorMessage,
      });
      return;
    }

    if (method === 'Network.webSocketClosed') {
      const record = currentRecord(session, params.requestId);
      if (record) {
        record.state = 'websocket-closed';
        record.finishedAt = new Date().toISOString();
      }
    }
  }

  return { handleEvent };
}
