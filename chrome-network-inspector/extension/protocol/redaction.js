const TERMINAL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

export const SENSITIVE_NAME_RE =
  /(^|[-_])(authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|token|secret|credential|password|passwd|session|jwt|csrf|xsrf|signature)([-_]|$)/i;

export const SENSITIVE_QUERY_RE =
  /token|secret|credential|authorization|api[-_]?key|access[-_]?key|signature|session|jwt|auth|code|password|passwd/i;

export function sanitizeUrl(value, includeSensitive = false) {
  if (includeSensitive) return String(value || '');
  try {
    const url = new URL(String(value || ''));
    url.hash = '';
    if (url.password) url.password = '[redacted]';
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) {
        url.searchParams.set(key, '[redacted]');
      }
    }
    return url.toString();
  } catch {
    return String(value || '');
  }
}

export function oneLine(value, max = 120) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(TERMINAL_CONTROL_RE, '').replace(/\s+/g, ' ').trim();
  const limit = Number.isInteger(max) && max > 0 ? max : 120;
  return normalized.length > limit ? `${normalized.slice(0, Math.max(0, limit - 1))}…` : normalized;
}

function parseIpv4Octets(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function isPrivateIpv4Octets([a, b]) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

function parseIpv6Groups(rawHost) {
  const withoutZone = rawHost.split('%')[0];
  if (!withoutZone.includes(':')) return null;

  const doubleColonParts = withoutZone.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0]);
  const tail = parseSegmentList(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

export function isLoopbackOrPrivateHost(hostname) {
  const raw = String(hostname || '').trim().toLowerCase();
  if (!raw) return false;

  const stripped = (raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw).replace(/\.+$/, '');
  if (!stripped) return false;

  if (
    stripped === 'localhost' ||
    stripped.endsWith('.localhost') ||
    stripped.endsWith('.local') ||
    stripped.endsWith('.internal') ||
    stripped.endsWith('.home.arpa')
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(stripped);
  if (ipv4) {
    return isPrivateIpv4Octets(ipv4);
  }

  const ipv6 = parseIpv6Groups(stripped);
  if (ipv6) {
    const isAllZeroPrefix = ipv6.slice(0, 7).every((g) => g === 0);
    if (isAllZeroPrefix && (ipv6[7] === 0 || ipv6[7] === 1)) {
      return true; // :: or ::1
    }

    // IPv4-mapped IPv6 ::ffff:a.b.c.d
    const isIpv4Mapped = ipv6.slice(0, 5).every((g) => g === 0) && ipv6[5] === 0xffff;
    if (isIpv4Mapped) {
      const mappedOctets = [
        (ipv6[6] >> 8) & 0xff,
        ipv6[6] & 0xff,
        (ipv6[7] >> 8) & 0xff,
        ipv6[7] & 0xff,
      ];
      return isPrivateIpv4Octets(mappedOctets);
    }

    // Unique local fc00::/7
    if ((ipv6[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((ipv6[0] & 0xffc0) === 0xfe80) return true;
    // Deprecated site-local fec0::/10
    if ((ipv6[0] & 0xffc0) === 0xfec0) return true;

    return false;
  }

  return false;
}

function defaultPortForScheme(scheme) {
  if (scheme === 'http:') return '80';
  if (scheme === 'https:') return '443';
  return '';
}

function parseOriginPatternSpec(pattern) {
  const raw = String(pattern || '').trim().toLowerCase();
  if (!raw || /\s/.test(raw)) return null;

  let scheme = null;
  let rest = raw;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//.exec(rest);
  if (schemeMatch) {
    scheme = `${schemeMatch[1]}:`;
    if (scheme !== 'http:' && scheme !== 'https:') return null;
    rest = rest.slice(schemeMatch[0].length);
  }

  // Strip any path/query/hash suffix.
  const slashIndex = rest.search(/[/?#]/);
  if (slashIndex !== -1) {
    rest = rest.slice(0, slashIndex);
  }
  if (!rest) return null;

  let wildcard = false;
  if (rest.startsWith('*.')) {
    wildcard = true;
    rest = rest.slice(2);
    if (!rest || rest.includes('*')) return null;
  } else if (rest.includes('*')) {
    return null;
  }

  // Parse host and optional port via URL parser.
  const hasExplicitPort = rest.startsWith('[')
    ? /\]:\d+$/.test(rest)
    : /:\d+$/.test(rest);

  let parsed;
  try {
    parsed = new URL(`${scheme || 'http:'}//${rest}`);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;

  // Wildcard patterns should not wrap IP addresses.
  if (wildcard && (host.startsWith('[') || parseIpv4Octets(host))) return null;

  let port = null;
  if (hasExplicitPort) {
    port = parsed.port || defaultPortForScheme(scheme || 'http:');
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  } else if (scheme) {
    port = defaultPortForScheme(scheme);
  }

  return { scheme, wildcard, host, port, hasExplicitPort };
}

export function normalizeOriginPattern(pattern) {
  const spec = parseOriginPatternSpec(pattern);
  if (!spec) return null;

  const hostPart = spec.wildcard ? `*.${spec.host}` : spec.host;
  if (spec.scheme) {
    const defaultPort = defaultPortForScheme(spec.scheme);
    const portSuffix = spec.port && spec.port !== defaultPort ? `:${spec.port}` : '';
    return `${spec.scheme}//${hostPart}${portSuffix}`;
  }

  const portSuffix = spec.hasExplicitPort && spec.port ? `:${spec.port}` : '';
  return `${hostPart}${portSuffix}`;
}

export function matchesOriginList(url, list) {
  if (!url || !Array.isArray(list) || list.length === 0) return false;

  let target;
  try {
    target = new URL(String(url));
  } catch {
    return false;
  }

  const targetScheme = target.protocol.toLowerCase();
  const targetHost = target.hostname.toLowerCase();
  const targetPort = target.port || defaultPortForScheme(targetScheme);

  for (const item of list) {
    const spec = parseOriginPatternSpec(item);
    if (!spec) continue;

    if (spec.scheme && spec.scheme !== targetScheme) continue;
    if (spec.port !== null && spec.port !== targetPort) continue;

    if (spec.wildcard) {
      if (targetHost.endsWith(`.${spec.host}`)) return true;
    } else if (targetHost === spec.host) {
      return true;
    }
  }

  return false;
}
