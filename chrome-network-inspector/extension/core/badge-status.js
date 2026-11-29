export function resolveBadgePresentation({
  accessMode = 'off',
  connectionState = 'disconnected',
  active = false,
} = {}) {
  if (accessMode === 'off') {
    return {
      text: 'OFF',
      color: '#6b7280',
      title: 'Agent access: OFF',
    };
  }

  const modeLabel =
    accessMode === 'full-control'
      ? 'Full Control'
      : accessMode === 'tab-control'
        ? 'Tab Control'
        : 'Read-Only';

  if (connectionState !== 'connected') {
    const isError = connectionState === 'auth-failed' || connectionState === 'update-required';
    return {
      text: '!',
      color: isError ? '#b42318' : '#b45309',
      title: `Agent access: ${modeLabel} — ${connectionState}`,
    };
  }

  if (active) {
    return {
      text: 'ACT',
      color: '#7c3aed',
      title: `Agent access: ${modeLabel} — active session`,
    };
  }

  if (accessMode === 'full-control') {
    return {
      text: 'FULL',
      color: '#ea580c',
      title: 'Agent access: Full Control — bridge connected',
    };
  }

  if (accessMode === 'tab-control') {
    return {
      text: 'CTL',
      color: '#2563eb',
      title: 'Agent access: Tab Control — bridge connected',
    };
  }

  return {
    text: 'RD',
    color: '#16803a',
    title: 'Agent access: Read-Only — bridge connected',
  };
}

export function createBadgeStatus({
  actionApi = globalThis.chrome?.action,
  getAccessMode,
  getConnectionState,
  hasActiveActivity = () => false,
} = {}) {
  async function update(overrides = {}) {
    if (!actionApi) return null;

    const accessMode = overrides.accessMode ?? (getAccessMode ? await getAccessMode() : 'off');
    const connectionState =
      overrides.connectionState ?? (getConnectionState ? getConnectionState() : 'disconnected');
    const active = overrides.active ?? Boolean(hasActiveActivity ? hasActiveActivity() : false);

    const presentation = resolveBadgePresentation({ accessMode, connectionState, active });
    await Promise.all([
      actionApi.setBadgeBackgroundColor({ color: presentation.color }),
      actionApi.setBadgeText({ text: presentation.text }),
      actionApi.setTitle({ title: presentation.title }),
    ]);
    return presentation;
  }

  return { update };
}
