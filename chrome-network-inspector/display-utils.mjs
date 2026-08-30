const TERMINAL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

export function oneLine(value, maxLength) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(TERMINAL_CONTROL_RE, '').replace(/\s+/g, ' ').trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}
