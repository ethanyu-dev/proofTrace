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
  'ssn',
  'phone',
  'email',
]);

/**
 * Strips sensitive query parameters from URLs before ingestion or display.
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
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (
        sensitiveSet.has(lower) ||
        lower.includes('token') ||
        lower.includes('secret') ||
        lower.includes('password')
      ) {
        parsed.searchParams.set(key, '[REDACTED]');
        mutated = true;
      }
    }
    return {
      url: mutated ? parsed.toString() : rawUrl,
      path: parsed.pathname || '/',
      origin: parsed.origin,
    };
  } catch {
    // Relative path fallback
    const [pathPart] = rawUrl.split('?');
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

/**
 * Masks IPv4 to /24 and IPv6 to /48 for GDPR / PIPL privacy compliance.
 * Raw IPs are never persisted to ClickHouse or PostgreSQL.
 */
export function maskIpAddress(ip?: string): string {
  if (!ip) return '';
  const cleaned = ip.split(',')[0].trim().replace(/^::ffff:/i, '');
  if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
    }
  }
  if (cleaned.includes(':')) {
    const parts = cleaned.split(':');
    return `${parts.slice(0, 3).join(':')}::`;
  }
  return '';
}

export function truncateString(value: string, maxLen = 2048): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 3)}...`;
}
