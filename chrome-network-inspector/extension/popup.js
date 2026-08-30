const toggle = document.getElementById('toggle');
const statusEl = document.getElementById('status');
const bridgeEl = document.getElementById('bridge');
const tabTitleEl = document.getElementById('tab-title');
const tabUrlEl = document.getElementById('tab-url');
const testButton = document.getElementById('test');
const testResultEl = document.getElementById('test-result');
const networkButton = document.getElementById('network-toggle');
const networkStatusEl = document.getElementById('network-status');
const pairingTokenInput = document.getElementById('pairing-token');
const pairingSaveButton = document.getElementById('pairing-save');
const pairingClearButton = document.getElementById('pairing-clear');
const pairingStatusEl = document.getElementById('pairing-status');
const browserLabelInput = document.getElementById('browser-label');
const browserLabelSaveButton = document.getElementById('browser-label-save');
const browserIdentityEl = document.getElementById('browser-identity');

let enabled = false;
let activeTabSupported = false;
let networkCaptureActive = false;
let networkRequestCount = 0;
let networkExpiresAt = '';
let networkDetachReason = '';
let pollTimer = null;
let paired = false;

function send(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload });
}

function setBridgeStatus(status) {
  const state = status?.connectionState || (status?.connected ? 'connected' : 'disconnected');
  const labels = {
    connected: 'Bridge подключён',
    probing: 'Проверка bridge…',
    connecting: 'Bridge подключается…',
    authenticating: 'Bridge проверяет pairing…',
    unpaired: 'Bridge требует pairing token',
    'auth-failed': 'Pairing token отклонён',
    'update-required': 'Bridge и расширение несовместимы — обновите bridge',
    disconnected: 'Bridge недоступен',
    disabled: 'Bridge выключен'
  };
  bridgeEl.textContent = labels[state] || `Bridge: ${state}`;
  bridgeEl.dataset.state = state;
  bridgeEl.title = status?.lastError || '';
}

function renderBrowserIdentity(identity) {
  browserLabelInput.value = identity?.label || '';
  const shortId = typeof identity?.browserId === 'string' ? identity.browserId.slice(0, 8) : 'unknown';
  browserIdentityEl.textContent = `${identity?.product || 'Chromium'} · ${identity?.context || 'regular'} · id ${shortId}`;
}

function renderPairing() {
  pairingStatusEl.textContent = paired ? 'Pairing token сохранён' : 'Pairing не настроен';
  pairingStatusEl.dataset.enabled = String(paired);
  pairingClearButton.disabled = !paired;
}

function renderAccess() {
  toggle.checked = enabled;
  statusEl.textContent = enabled ? 'Доступ агента включён' : 'Доступ агента выключен';
  statusEl.dataset.enabled = String(enabled);
  testButton.disabled = !enabled || !activeTabSupported;
  networkButton.disabled = !enabled || (!activeTabSupported && !networkCaptureActive);
  networkButton.textContent = networkCaptureActive
    ? 'Остановить запись сетевых запросов'
    : 'Начать запись сетевых запросов';
  networkStatusEl.dataset.active = String(networkCaptureActive);
  const remainingSeconds = networkExpiresAt
    ? Math.max(0, Math.ceil((Date.parse(networkExpiresAt) - Date.now()) / 1000))
    : 0;
  networkStatusEl.textContent = networkCaptureActive
    ? `Сетевая запись активна: ${networkRequestCount} запросов; автостоп через ${remainingSeconds} с`
    : networkRequestCount > 0
      ? `Запись остановлена: сохранено ${networkRequestCount} запросов${networkDetachReason ? `; причина: ${networkDetachReason}` : ''}`
      : 'Сетевая запись не запущена';
}

async function refreshBridge() {
  try {
    const response = await send('GET_BRIDGE_STATUS');
    setBridgeStatus(response?.ok ? response : { connectionState: 'disconnected' });
  } catch (error) {
    setBridgeStatus({ connectionState: 'disconnected', lastError: error?.message || String(error) });
  }
}

async function refreshNetworkCapture() {
  try {
    const response = await send('GET_NETWORK_CAPTURE_STATUS');
    if (!response?.ok) throw new Error(response?.error || 'Не удалось получить состояние записи');
    networkCaptureActive = !!response.active;
    networkRequestCount = Number(response.requestCount || 0);
    networkExpiresAt = typeof response.expiresAt === 'string' ? response.expiresAt : '';
    networkDetachReason = typeof response.detachReason === 'string' ? response.detachReason : '';
  } catch {
    networkCaptureActive = false;
    networkExpiresAt = '';
  }
  renderAccess();
}

async function refreshTab() {
  try {
    const tab = await send('GET_ACTIVE_TAB_INFO');
    if (!tab?.ok) throw new Error(tab?.error || 'Не удалось определить вкладку');
    activeTabSupported = !!tab.supported;
    tabTitleEl.textContent = tab.title || '(без заголовка)';
    tabUrlEl.textContent = tab.url || '';
    tabUrlEl.title = tab.url || '';
    if (!activeTabSupported) {
      testResultEl.textContent = 'Эта служебная страница Chrome недоступна для чтения.';
    }
  } catch (error) {
    activeTabSupported = false;
    tabTitleEl.textContent = 'Вкладка недоступна';
    tabUrlEl.textContent = '';
    testResultEl.textContent = error?.message || String(error);
  }
  renderAccess();
}

async function init() {
  const [access, pairing, identity] = await Promise.all([
    send('GET_ENABLED'),
    send('GET_PAIRING_STATUS'),
    send('GET_BROWSER_IDENTITY'),
    refreshBridge(),
    refreshTab(),
    refreshNetworkCapture()
  ]);
  if (!access?.ok) throw new Error(access?.error || 'Не удалось получить состояние');
  if (!pairing?.ok) throw new Error(pairing?.error || 'Не удалось получить pairing status');
  if (!identity?.ok) throw new Error(identity?.error || 'Не удалось получить идентификатор браузера');
  enabled = !!access.enabled;
  paired = !!pairing.paired;
  renderPairing();
  renderBrowserIdentity(identity);
  renderAccess();
  pollTimer = setInterval(() => {
    refreshBridge();
    refreshNetworkCapture();
  }, 1500);
}

browserLabelSaveButton.addEventListener('click', async () => {
  browserLabelSaveButton.disabled = true;
  browserIdentityEl.textContent = 'Сохранение имени…';
  try {
    const response = await send('SET_BROWSER_LABEL', { label: browserLabelInput.value });
    if (!response?.ok) throw new Error(response?.error || 'Не удалось сохранить имя браузера');
    renderBrowserIdentity(response);
    await refreshBridge();
  } catch (error) {
    browserIdentityEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  } finally {
    browserLabelSaveButton.disabled = false;
  }
});

browserLabelInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') browserLabelSaveButton.click();
});

pairingSaveButton.addEventListener('click', async () => {
  const token = pairingTokenInput.value.trim();
  pairingSaveButton.disabled = true;
  pairingStatusEl.textContent = 'Сохранение pairing token…';
  try {
    const response = await send('SET_PAIRING_TOKEN', { token });
    if (!response?.ok) throw new Error(response?.error || 'Не удалось сохранить pairing token');
    paired = !!response.paired;
    pairingTokenInput.value = '';
    renderPairing();
    await refreshBridge();
  } catch (error) {
    pairingStatusEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  } finally {
    pairingSaveButton.disabled = false;
  }
});

pairingClearButton.addEventListener('click', async () => {
  pairingClearButton.disabled = true;
  try {
    const response = await send('SET_PAIRING_TOKEN', { token: '' });
    if (!response?.ok) throw new Error(response?.error || 'Не удалось удалить pairing token');
    paired = false;
    renderPairing();
    await refreshBridge();
  } catch (error) {
    pairingStatusEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  }
});

pairingTokenInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') pairingSaveButton.click();
});

toggle.addEventListener('change', async () => {
  const previous = enabled;
  toggle.disabled = true;
  testResultEl.textContent = '';
  try {
    const response = await send('SET_ENABLED', { enabled: toggle.checked });
    if (!response?.ok) throw new Error(response?.error || 'Не удалось изменить доступ');
    enabled = !!response.enabled;
    renderAccess();
    await refreshBridge();
  } catch (error) {
    enabled = previous;
    renderAccess();
    testResultEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  } finally {
    toggle.disabled = false;
  }
});

testButton.addEventListener('click', async () => {
  testButton.disabled = true;
  testResultEl.textContent = 'Чтение страницы…';
  try {
    const result = await send('TEST_ACTIVE_TAB');
    if (!result?.ok) throw new Error(result?.error || 'Не удалось прочитать страницу');
    const reasons = Array.isArray(result.truncationReasons) && result.truncationReasons.length
      ? `; ограничение: ${result.truncationReasons.join(', ')}`
      : '';
    testResultEl.textContent = `Готово: ${result.textLength || 0} символов, frames ${result.usefulFrameCount || 0}/${result.frameCount || 0}${reasons}`;
  } catch (error) {
    testResultEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  } finally {
    renderAccess();
  }
});

networkButton.addEventListener('click', async () => {
  networkButton.disabled = true;
  networkStatusEl.textContent = networkCaptureActive ? 'Остановка записи…' : 'Запуск записи…';
  try {
    const result = await send(networkCaptureActive ? 'STOP_NETWORK_CAPTURE' : 'START_NETWORK_CAPTURE');
    if (!result?.ok) throw new Error(result?.error || 'Не удалось изменить состояние сетевой записи');
    networkCaptureActive = !!result.active;
    networkRequestCount = Number(result.requestCount || 0);
    networkExpiresAt = typeof result.expiresAt === 'string' ? result.expiresAt : '';
    networkDetachReason = typeof result.detachReason === 'string' ? result.detachReason : '';
  } catch (error) {
    networkStatusEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  } finally {
    renderAccess();
  }
});

window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
});

init().catch((error) => {
  statusEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  toggle.disabled = true;
  testButton.disabled = true;
  networkButton.disabled = true;
});
