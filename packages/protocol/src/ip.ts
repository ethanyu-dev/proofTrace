/**
 * Pure IPv4 / IPv6 normalization and CIDR whitelist matching utilities shared by
 * backend enforcement and frontend validation.
 */

const IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/;
const HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;

export function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!IPV4_PART_RE.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value >>> 0;
}

function uint32ToIpv4(value: number): string {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join('.');
}

export function parseIpv6ToBigInt(rawIp: string): bigint | null {
  const zoneIdx = rawIp.indexOf('%');
  let ip = (zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp).trim().toLowerCase();
  if (!ip || !ip.includes(':')) return null;

  // Handle embedded IPv4 tail e.g. ::ffff:192.0.2.128
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4ToUint32(tail);
    if (v4 === null) return null;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  let groups: string[];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  }

  if (groups.length !== 8) return null;
  let result = 0n;
  for (const g of groups) {
    if (!HEX_GROUP_RE.test(g)) return null;
    result = (result << 16n) | BigInt(parseInt(g, 16));
  }
  return result;
}

const IPV4_MAPPED_PREFIX = 0xffffn << 32n;
const IPV4_MAPPED_MASK = ~0xffffffffn;

/**
 * Extracts and normalizes a client IP string (strips ports, brackets, zone IDs,
 * and collapses IPv4-mapped IPv6 `::ffff:a.b.c.d` into canonical IPv4 `a.b.c.d`).
 * Returns `''` if the value is not a valid IPv4 or IPv6 address.
 */
export function normalizeIpAddress(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw.split(',')[0]?.trim() ?? '';
  if (!cleaned) return '';

  // Strip surrounding quotes if present (e.g. Forwarded header values)
  cleaned = cleaned.replace(/^"+|"+$/g, '').trim();

  // Strip bracketed IPv6 + optional port: [2001:db8::1]:443
  const bracketMatch = cleaned.match(/^\[([^\]]+)\](?::\d{1,5})?$/);
  if (bracketMatch) {
    cleaned = bracketMatch[1];
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(cleaned)) {
    cleaned = cleaned.slice(0, cleaned.lastIndexOf(':'));
  }

  const v4 = parseIpv4ToUint32(cleaned);
  if (v4 !== null) {
    return uint32ToIpv4(v4);
  }

  const v6 = parseIpv6ToBigInt(cleaned);
  if (v6 !== null) {
    // Collapse IPv4-mapped IPv6 (::ffff:0:0/96) to IPv4 so reverse-proxy & Node sockets match
    if ((v6 & IPV4_MAPPED_MASK) === IPV4_MAPPED_PREFIX) {
      return uint32ToIpv4(Number(v6 & 0xffffffffn));
    }
    const zoneIdx = cleaned.indexOf('%');
    return (zoneIdx >= 0 ? cleaned.slice(0, zoneIdx) : cleaned).toLowerCase();
  }

  return '';
}

interface ParsedIpRule {
  family: 4 | 6;
  bits: bigint;
  prefix: number;
  normalized: string;
}

function parseIpOrCidrRule(raw: string): ParsedIpRule | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;

  const slashIdx = trimmed.indexOf('/');
  const hasCidr = slashIdx >= 0;
  const rawAddr = hasCidr ? trimmed.slice(0, slashIdx).trim() : trimmed;
  const rawPrefix = hasCidr ? trimmed.slice(slashIdx + 1).trim() : '';

  if (hasCidr && !/^\d{1,3}$/.test(rawPrefix)) return null;

  // Check IPv4 directly first (and IPv4-mapped IPv6 only when non-CIDR)
  const v4 = parseIpv4ToUint32(rawAddr);
  if (v4 !== null) {
    const prefix = hasCidr ? Number(rawPrefix) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const canonicalIp = uint32ToIpv4(v4);
    return {
      family: 4,
      bits: BigInt(v4),
      prefix,
      normalized: hasCidr ? `${canonicalIp}/${prefix}` : canonicalIp,
    };
  }

  const v6 = parseIpv6ToBigInt(rawAddr);
  if (v6 !== null) {
    // Collapse non-CIDR IPv4-mapped IPv6 entry to IPv4
    if (!hasCidr && (v6 & IPV4_MAPPED_MASK) === IPV4_MAPPED_PREFIX) {
      const mappedV4 = Number(v6 & 0xffffffffn);
      return {
        family: 4,
        bits: BigInt(mappedV4),
        prefix: 32,
        normalized: uint32ToIpv4(mappedV4),
      };
    }
    const prefix = hasCidr ? Number(rawPrefix) : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    const zoneIdx = rawAddr.indexOf('%');
    const cleanAddr = (zoneIdx >= 0 ? rawAddr.slice(0, zoneIdx) : rawAddr).toLowerCase();
    return {
      family: 6,
      bits: v6,
      prefix,
      normalized: hasCidr ? `${cleanAddr}/${prefix}` : cleanAddr,
    };
  }

  return null;
}

export function normalizeIpOrCidr(raw: string): string | null {
  return parseIpOrCidrRule(raw)?.normalized ?? null;
}

export function isValidIpOrCidr(raw: string): boolean {
  return parseIpOrCidrRule(raw) !== null;
}

/**
 * Checks whether `clientIp` is permitted by `allowedIps` (exact IPv4/IPv6 or CIDR).
 * An empty allowlist means unrestricted (returns `true`).
 * A non-empty allowlist fails closed if `clientIp` is empty or unparseable.
 */
export function isIpAllowedByWhitelist(
  clientIp: string | undefined | null,
  allowedIps: readonly string[] | undefined | null
): boolean {
  if (!allowedIps || allowedIps.length === 0) return true;
  const normalizedClient = normalizeIpAddress(clientIp);
  if (!normalizedClient) return false;

  const clientV4 = parseIpv4ToUint32(normalizedClient);
  const clientFamily: 4 | 6 = clientV4 !== null ? 4 : 6;
  const clientBits =
    clientV4 !== null ? BigInt(clientV4) : parseIpv6ToBigInt(normalizedClient);
  if (clientBits === null) return false;

  for (const entry of allowedIps) {
    const rule = parseIpOrCidrRule(entry);
    if (!rule) continue;
    if (rule.family !== clientFamily) continue;
    if (rule.prefix === 0) return true;

    const totalBits = rule.family === 4 ? 32n : 128n;
    const shift = totalBits - BigInt(rule.prefix);
    if ((clientBits >> shift) === (rule.bits >> shift)) {
      return true;
    }
  }
  return false;
}
