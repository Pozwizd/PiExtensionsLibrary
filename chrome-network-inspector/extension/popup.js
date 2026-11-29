const statusEl = document.getElementById('status');
const bridgeEl = document.getElementById('bridge');
const modeButtons = Array.from(document.querySelectorAll('.mode-btn'));
const emergencyResetButton = document.getElementById('emergency-reset');
const modeResultEl = document.getElementById('mode-result');

const originPolicyModeEl = document.getElementById('origin-policy-mode');
const originPolicyListEl = document.getElementById('origin-policy-list');
const originPolicySaveButton = document.getElementById('origin-policy-save');
const originPolicyStatusEl = document.getElementById('origin-policy-status');

const locksListEl = document.getElementById('locks-list');
const auditListEl = document.getElementById('audit-list');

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

let accessMode = 'off';
let originPolicy = { mode: 'denylist', protectedOrigins: [], allowedOrigins: [] };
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
    disabled: 'Bridge выключен',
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
  pairingClearButton.disabled = !paired;
}

function renderOriginPolicyEditor() {
  originPolicyModeEl.value = originPolicy.mode === 'allowlist' ? 'allowlist' : 'denylist';
  const activeList = originPolicy.mode === 'allowlist'
    ? originPolicy.allowedOrigins
    : originPolicy.protectedOrigins;
  originPolicyListEl.value = (activeList || []).join('\n');
  originPolicyStatusEl.textContent =
    originPolicy.mode === 'allowlist'
      ? `Allowlist: разрешено ${originPolicy.allowedOrigins.length} origin(s)`
      : `Denylist: защищено ${originPolicy.protectedOrigins.length} origin(s)`;
}

function renderAccess() {
  const enabled = accessMode !== 'off';
  const labels = {
    off: 'Доступ агента выключен',
    'read-only': 'Режим: Только чтение (Read-Only)',
    'tab-control': 'Режим: Управление вкладками (Tab Control)',
    'full-control': 'Режим: Полный контроль (Full Control)',
  };
  statusEl.textContent = labels[accessMode] || labels.off;
  statusEl.dataset.mode = accessMode;

  for (const btn of modeButtons) {
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === accessMode));
  }
  emergencyResetButton.disabled = accessMode !== 'tab-control' && accessMode !== 'full-control';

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

function renderLocks(locks) {
  locksListEl.replaceChildren();
  if (!Array.isArray(locks) || locks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'Нет активных блокировок';
    locksListEl.appendChild(empty);
    return;
  }

  for (const lease of locks) {
    const row = document.createElement('div');
    row.className = 'list-item';

    const main = document.createElement('div');
    main.className = 'list-item-main mono';
    const remainingSec = Math.max(0, Math.ceil((Date.parse(lease.expiresAt) - Date.now()) / 1000));
    const ownerShort = String(lease.ownerClientId || '').slice(0, 18);
    main.textContent = `tab #${lease.tabId} · ${ownerShort}${lease.createdByAgent ? ' [agent]' : ''} · ${remainingSec}s`;

    const releaseBtn = document.createElement('button');
    releaseBtn.type = 'button';
    releaseBtn.className = 'btn-small btn-secondary';
    releaseBtn.textContent = 'Release';
    releaseBtn.addEventListener('click', async () => {
      releaseBtn.disabled = true;
      try {
        await send('RELEASE_LOCK', { tabId: lease.tabId });
        await refreshLocksAndAudit();
      } finally {
        releaseBtn.disabled = false;
      }
    });

    row.append(main, releaseBtn);
    locksListEl.appendChild(row);
  }
}

function renderAuditLog(entries) {
  auditListEl.replaceChildren();
  if (!Array.isArray(entries) || entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'Нет записей';
    auditListEl.appendChild(empty);
    return;
  }

  const latest = [...entries].reverse().slice(0, 20);
  for (const entry of latest) {
    const row = document.createElement('div');
    row.className = 'list-item';

    const main = document.createElement('div');
    main.className = 'list-item-main mono';
    const targetBits = [];
    if (entry.target?.tabId !== undefined) targetBits.push(`tab:${entry.target.tabId}`);
    if (entry.target?.windowId !== undefined) targetBits.push(`win:${entry.target.windowId}`);
    const targetText = targetBits.length ? ` (${targetBits.join(',')})` : '';
    const timeShort = typeof entry.timestamp === 'string' ? entry.timestamp.slice(11, 19) : '';
    main.textContent = `${timeShort} ${entry.action}${targetText}`;
    if (entry.target?.url) main.title = entry.target.url;

    const badge = document.createElement('span');
    badge.className = `outcome-${entry.outcome || 'ok'}`;
    badge.textContent = entry.errorCode ? `${entry.outcome}:${entry.errorCode}` : entry.outcome || 'ok';

    row.append(main, badge);
    auditListEl.appendChild(row);
  }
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

async function refreshLocksAndAudit() {
  try {
    const [locksResp, auditResp] = await Promise.all([
      send('GET_LOCKS'),
      send('GET_AUDIT_LOG', { limit: 20 }),
    ]);
    if (locksResp?.ok) renderLocks(locksResp.locks);
    if (auditResp?.ok) renderAuditLog(auditResp.entries);
  } catch {
    // Ignore transient polling failures.
  }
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

async function applyAccessMode(nextMode) {
  modeResultEl.textContent = '';
  for (const btn of modeButtons) btn.disabled = true;
  emergencyResetButton.disabled = true;
  try {
    const response = await send('SET_ACCESS_MODE', { accessMode: nextMode });
    if (!response?.ok) throw new Error(response?.error || 'Не удалось изменить режим');
    accessMode = response.accessMode || 'off';
    renderAccess();
    await refreshBridge();
    await refreshLocksAndAudit();
  } catch (error) {
    modeResultEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  } finally {
    for (const btn of modeButtons) btn.disabled = false;
    renderAccess();
  }
}

async function init() {
  const [settings, pairing, identity] = await Promise.all([
    send('GET_SETTINGS'),
    send('GET_PAIRING_STATUS'),
    send('GET_BROWSER_IDENTITY'),
    refreshBridge(),
    refreshTab(),
    refreshNetworkCapture(),
    refreshLocksAndAudit(),
  ]);
  if (!settings?.ok) throw new Error(settings?.error || 'Не удалось получить настройки');
  if (!pairing?.ok) throw new Error(pairing?.error || 'Не удалось получить pairing status');
  if (!identity?.ok) throw new Error(identity?.error || 'Не удалось получить идентификатор браузера');

  accessMode = settings.accessMode || (settings.enabled ? 'read-only' : 'off');
  originPolicy = settings.originPolicy || { mode: 'denylist', protectedOrigins: [], allowedOrigins: [] };
  paired = !!pairing.paired;

  renderPairing();
  renderBrowserIdentity(identity);
  renderOriginPolicyEditor();
  renderAccess();

  pollTimer = setInterval(() => {
    refreshBridge();
    refreshNetworkCapture();
    refreshLocksAndAudit();
  }, 1500);
}

for (const btn of modeButtons) {
  btn.addEventListener('click', () => {
    const targetMode = btn.dataset.mode;
    if (targetMode && targetMode !== accessMode) {
      applyAccessMode(targetMode);
    }
  });
}

emergencyResetButton.addEventListener('click', async () => {
  emergencyResetButton.disabled = true;
  modeResultEl.textContent = '';
  try {
    const response = await send('EMERGENCY_RESET_READ_ONLY');
    if (!response?.ok) throw new Error(response?.error || 'Не удалось сбросить режим');
    accessMode = response.accessMode || 'read-only';
    modeResultEl.textContent = 'Режим сброшен в Read-Only';
    renderAccess();
    await refreshBridge();
    await refreshLocksAndAudit();
  } catch (error) {
    modeResultEl.textContent = `Ошибка: ${error?.message || String(error)}`;
    renderAccess();
  }
});

originPolicyModeEl.addEventListener('change', () => {
  const selectedMode = originPolicyModeEl.value === 'allowlist' ? 'allowlist' : 'denylist';
  const list = selectedMode === 'allowlist' ? originPolicy.allowedOrigins : originPolicy.protectedOrigins;
  originPolicyListEl.value = (list || []).join('\n');
});

originPolicySaveButton.addEventListener('click', async () => {
  originPolicySaveButton.disabled = true;
  originPolicyStatusEl.textContent = 'Сохранение…';
  try {
    const selectedMode = originPolicyModeEl.value === 'allowlist' ? 'allowlist' : 'denylist';
    const entries = originPolicyListEl.value
      .split(/[\r\n,]+/)
      .map((line) => line.trim())
      .filter(Boolean);
    const nextPolicy = {
      mode: selectedMode,
      protectedOrigins: selectedMode === 'denylist' ? entries : originPolicy.protectedOrigins,
      allowedOrigins: selectedMode === 'allowlist' ? entries : originPolicy.allowedOrigins,
    };
    const response = await send('SET_ORIGIN_POLICY', { originPolicy: nextPolicy });
    if (!response?.ok) throw new Error(response?.error || 'Не удалось сохранить политику');
    originPolicy = response.originPolicy;
    renderOriginPolicyEditor();
    await refreshBridge();
  } catch (error) {
    originPolicyStatusEl.textContent = `Ошибка: ${error?.message || String(error)}`;
  } finally {
    originPolicySaveButton.disabled = false;
  }
});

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
  testButton.disabled = true;
  networkButton.disabled = true;
});
