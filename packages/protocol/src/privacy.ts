const DEFAULT_SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'password',
  'passwd',
  'pwd',
  'secret',
  'api_key',
  'apikey',
  'auth',
  'authorization',
  'code',
  'session_token',
  'credit_card',
  'card_number',
  'cvv',
  'cvc',
  'ssn',
  'phone',
  'mobile',
  'tel',
  'email',
  'invite',
  'ws_invite',
  'jwt',
  'bearer',
  'signature',
  'sig',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'cookie',
  'sid',
  'sessionid',
  'otp',
  'pin',
]);

function isSensitiveKey(key: string, sensitiveSet: Set<string>): boolean {
  const lower = key.toLowerCase();
  return (
    sensitiveSet.has(lower) ||
    lower.includes('token') ||
    lower.includes('secret') ||
    lower.includes('password') ||
    lower.includes('passwd')
  );
}

function sanitizeHashFragment(hash: string, sensitiveSet: Set<string>): { hash: string; mutated: boolean } {
  if (!hash || hash === '#') return { hash, mutated: false };
  const body = hash.slice(1);
  // Case 1: Hash router URL with query string e.g. #/reset?token=abc
  const qIdx = body.indexOf('?');
  if (qIdx >= 0) {
    const prefix = body.slice(0, qIdx);
    const queryStr = body.slice(qIdx + 1);
    const sp = new URLSearchParams(queryStr);
    let mutated = false;
    for (const key of Array.from(sp.keys())) {
      if (isSensitiveKey(key, sensitiveSet)) {
        sp.set(key, '[REDACTED]');
        mutated = true;
      }
    }
    return mutated ? { hash: `#${prefix}?${sp.toString()}`, mutated: true } : { hash, mutated: false };
  }
  // Case 2: OAuth implicit / magic-link fragment e.g. #access_token=abc&token_type=bearer
  if (body.includes('=')) {
    const sp = new URLSearchParams(body);
    let mutated = false;
    for (const key of Array.from(sp.keys())) {
      if (isSensitiveKey(key, sensitiveSet)) {
        sp.set(key, '[REDACTED]');
        mutated = true;
      }
    }
    return mutated ? { hash: `#${sp.toString()}`, mutated: true } : { hash, mutated: false };
  }
  return { hash, mutated: false };
}

/**
 * Strips sensitive query parameters, OAuth hash fragments, and embedded URL credentials
 * before ingestion or display.
 */
export function sanitizeUrl(rawUrl: string, extraSensitiveKeys?: string[]): {
  url: string;
  path: string;
  origin: string;
} {
  if (!rawUrl) {
    return { url: '', path: '/', origin: '' };
  }

  const sensitiveSet = extraSensitiveKeys
    ? new Set([...DEFAULT_SENSITIVE_QUERY_KEYS, ...extraSensitiveKeys.map((k) => k.toLowerCase())])
    : DEFAULT_SENSITIVE_QUERY_KEYS;

  try {
    const parsed = new URL(rawUrl);
    let mutated = false;

    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      mutated = true;
    }

    for (const key of Array.from(parsed.searchParams.keys())) {
      if (isSensitiveKey(key, sensitiveSet)) {
        parsed.searchParams.set(key, '[REDACTED]');
        mutated = true;
      }
    }

    if (parsed.hash) {
      const cleanedHash = sanitizeHashFragment(parsed.hash, sensitiveSet);
      if (cleanedHash.mutated) {
        parsed.hash = cleanedHash.hash;
        mutated = true;
      }
    }

    return {
      url: mutated ? parsed.toString() : rawUrl,
      path: parsed.pathname || '/',
      origin: parsed.origin,
    };
  } catch {
    // Relative path fallback: strip both query and hash fragments
    const [withoutHash] = rawUrl.split('#');
    const [pathPart] = withoutHash.split('?');
    return {
      url: pathPart.slice(0, 2048),
      path: (pathPart || '/').slice(0, 512),
      origin: '',
    };
  }
}

export function extractDomain(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function expandIpv6(ip: string): string[] | null {
  const zoneIdx = ip.indexOf('%');
  const bare = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<string>(missing).fill('0'), ...right];
}

/**
 * Masks IPv4 to /24 and IPv6 to /48 for GDPR / PIPL privacy compliance.
 * Raw IPs are never persisted to ClickHouse or PostgreSQL.
 */
export function maskIpAddress(ip?: string): string {
  if (!ip) return '';
  let cleaned = ip.split(',')[0].trim();
  // Strip bracketed IPv6 + optional port: [2001:db8::1]:443
  const bracketMatch = cleaned.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketMatch) {
    cleaned = bracketMatch[1];
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(cleaned)) {
    // Strip IPv4:port
    cleaned = cleaned.slice(0, cleaned.lastIndexOf(':'));
  }
  cleaned = cleaned.replace(/^::ffff:/i, '');

  if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
    }
  }
  if (cleaned.includes(':')) {
    const expanded = expandIpv6(cleaned);
    if (!expanded) return '';
    const prefix = expanded.slice(0, 3);
    if (prefix.every((g) => /^0+$/.test(g))) {
      return '::';
    }
    return `${prefix.join(':')}::`;
  }
  return '';
}

export function truncateString(value: string, maxLen = 2048): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 3) return value.slice(0, Math.max(0, maxLen));
  return `${value.slice(0, maxLen - 3)}...`;
}
