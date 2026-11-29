import { createCaptureManager } from './network/capture-manager.js';
export {
  CAPTURE_EXPIRY_ALARM,
  createCaptureManager,
} from './network/capture-manager.js';
export {
  sanitizeBodyView,
  sanitizeHeaders,
} from './network/exchange-serializer.js';

const defaultManager = createCaptureManager();

export const startNetworkCapture = (...args) => defaultManager.startNetworkCapture(...args);
export const stopNetworkCapture = (...args) => defaultManager.stopNetworkCapture(...args);
export const stopAllNetworkCaptures = (...args) => defaultManager.stopAllNetworkCaptures(...args);
export const stopCapturesForClient = (...args) => defaultManager.stopCapturesForClient(...args);
export const networkCaptureStatus = (...args) => defaultManager.networkCaptureStatus(...args);
export const listNetworkRequests = (...args) => defaultManager.listNetworkRequests(...args);
export const getNetworkExchange = (...args) => defaultManager.getNetworkExchange(...args);
export const hasActiveCapture = () => defaultManager.hasActiveCapture();
export const _getDefaultCaptureManager = () => defaultManager;
