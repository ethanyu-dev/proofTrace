export interface ReplayCssDiagnostics {
  inlined_stylesheets: number;
  allowed_external_stylesheets: number;
  blocked_external_stylesheets: number;
  blocked_imports: number;
  blocked_origins: string[];
}

export interface SanitizeReplayCssOptions {
  /** Project-level allowed_origins (e.g. ['https://example.com', '*.example.com']) */
  allowedOrigins?: string[];
  /** Optional operator-configured global trusted style origins */
  extraTrustedOrigins?: string[];
  /** Allow https://fonts.googleapis.com by default (default true) */
  allowGoogleFonts?: boolean;
  /**
   * When true (default), wildcard '*' in allowedOrigins is ignored so a project with
   * allowed_origins: ['*'] does not silently allow arbitrary third-party stylesheets.
   */
  disallowWildcardAll?: boolean;
  /** Allow explicit http://localhost / http://127.0.0.1 / http://[::1] origins (default true) */
  allowLocalhostHttp?: boolean;
}

export interface SanitizeReplayCssResult<T = Record<string, unknown>> {
  events: T[];
  diagnostics: ReplayCssDiagnostics;
}

interface CompiledOriginRule {
  kind: 'exact' | 'subdomain';
  origin?: string;
  suffix?: string;
  allowHttpLocalhost?: boolean;
}

interface SerializedNodeLike {
  type?: number;
  id?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SerializedNodeLike[];
  textContent?: string;
  [key: string]: unknown;
}

interface TrackedLinkState {
  rel: string;
  as: string;
  href: string;
  hasCssText: boolean;
}

const DEFAULT_GOOGLE_FONTS_ORIGIN = 'https://fonts.googleapis.com';
const MAX_BLOCKED_ORIGINS = 20;
const CSS_WS_OR_COMMENT = '(?:\\s|/\\*[\\s\\S]*?\\*/)';
const CSS_IMPORT_RULE_RE = new RegExp(
  `@import(?:${CSS_WS_OR_COMMENT}+url\\(${CSS_WS_OR_COMMENT}*(?:"([^"]+)"|'([^']+)'|([^)\\s"']+))${CSS_WS_OR_COMMENT}*\\)|${CSS_WS_OR_COMMENT}*(?:"([^"]+)"|'([^']+)'))([^;\\r\\n}]*)(?:;|(?=[}\\r\\n])|$)`,
  'gi'
);

function isLocalhostHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function parseTrustedOriginRule(
  rawEntry: string,
  allowLocalhostHttp: boolean
): CompiledOriginRule | null {
  const trimmed = rawEntry.trim();
  if (!trimmed || trimmed === '*') return null;
  if (/[\s;,'"`]/.test(trimmed)) return null;

  // Pattern 1: Wildcard subdomain with or without https:// prefix (e.g. '*.example.com' or 'https://*.example.com')
  const wildcardMatch = trimmed.match(/^(?:https:\/\/)?\*\.([a-z0-9.-]+)$/i);
  if (wildcardMatch) {
    const baseDomain = wildcardMatch[1].toLowerCase().replace(/^\.+|\.+$/g, '');
    // Require at least two labels (e.g. example.com) so overly broad '*.com' is rejected
    if (!baseDomain || !baseDomain.includes('.') || baseDomain.includes('..')) {
      return null;
    }
    return {
      kind: 'subdomain',
      suffix: `.${baseDomain}`,
    };
  }

  // Pattern 2: Exact origin URL
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;

  if (parsed.protocol === 'https:') {
    if (!parsed.hostname || parsed.hostname.includes('*')) return null;
    return {
      kind: 'exact',
      origin: parsed.origin.toLowerCase(),
    };
  }

  if (parsed.protocol === 'http:' && allowLocalhostHttp && isLocalhostHost(parsed.hostname)) {
    return {
      kind: 'exact',
      origin: parsed.origin.toLowerCase(),
      allowHttpLocalhost: true,
    };
  }

  return null;
}

export function compileTrustedReplayStyleOrigins(
  options: SanitizeReplayCssOptions = {}
): CompiledOriginRule[] {
  const allowGoogleFonts = options.allowGoogleFonts !== false;
  const allowLocalhostHttp = options.allowLocalhostHttp !== false;
  const disallowWildcardAll = options.disallowWildcardAll !== false;

  const rawList: string[] = [];
  if (allowGoogleFonts) {
    rawList.push(DEFAULT_GOOGLE_FONTS_ORIGIN);
  }
  for (const entry of options.extraTrustedOrigins ?? []) {
    if (typeof entry === 'string') rawList.push(entry);
  }
  for (const entry of options.allowedOrigins ?? []) {
    if (typeof entry !== 'string') continue;
    if (disallowWildcardAll && entry.trim() === '*') continue;
    rawList.push(entry);
  }

  const seen = new Set<string>();
  const compiled: CompiledOriginRule[] = [];
  for (const raw of rawList) {
    const rule = parseTrustedOriginRule(raw, allowLocalhostHttp);
    if (!rule) continue;
    const key = rule.kind === 'exact' ? `exact:${rule.origin}` : `sub:${rule.suffix}`;
    if (seen.has(key)) continue;
    seen.add(key);
    compiled.push(rule);
  }
  return compiled;
}

export function resolveReplayCssUrl(rawUrl: string, baseHref: string | null): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Reject dangerous or non-external schemes upfront
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('file:') ||
    lower.startsWith('about:')
  ) {
    return null;
  }

  try {
    if (trimmed.startsWith('//')) {
      const base = baseHref || 'https://placeholder.invalid/';
      return new URL(trimmed, base).href;
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return new URL(trimmed).href;
    }
    if (!baseHref) return null;
    return new URL(trimmed, baseHref).href;
  } catch {
    return null;
  }
}

export function isTrustedReplayCssUrl(
  resolvedUrl: string,
  rules: CompiledOriginRule[],
  allowLocalhostHttp = true
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(resolvedUrl);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) return false;

  const proto = parsed.protocol;
  const host = parsed.hostname.toLowerCase();
  const origin = parsed.origin.toLowerCase();

  if (proto !== 'https:' && !(proto === 'http:' && allowLocalhostHttp && isLocalhostHost(host))) {
    return false;
  }

  for (const rule of rules) {
    if (rule.kind === 'exact') {
      if (origin === rule.origin) return true;
    } else if (rule.kind === 'subdomain' && rule.suffix) {
      if (proto === 'https:' && host.endsWith(rule.suffix) && host.length > rule.suffix.length) {
        return true;
      }
    }
  }
  return false;
}

function describeBlockedOrigin(rawUrl: string, resolvedUrl: string | null): string {
  const candidate = resolvedUrl || rawUrl.trim();
  try {
    const parsed = new URL(candidate);
    if (parsed.origin && parsed.origin !== 'null') return parsed.origin;
    return parsed.protocol;
  } catch {
    const schemeMatch = candidate.match(/^([a-z][a-z0-9+.-]*:)/i);
    return schemeMatch ? schemeMatch[1].toLowerCase() : 'relative/invalid';
  }
}

function getAttrCaseInsensitive(attrs: Record<string, unknown>, targetLower: string): string {
  for (const [k, v] of Object.entries(attrs)) {
    if (k.toLowerCase() === targetLower && typeof v === 'string') {
      return v;
    }
  }
  return '';
}

function deleteAttrsCaseInsensitive(attrs: Record<string, unknown>, namesLower: Set<string>): boolean {
  let changed = false;
  for (const k of Object.keys(attrs)) {
    const lower = k.toLowerCase();
    if (namesLower.has(lower) || lower.startsWith('on')) {
      delete attrs[k];
      changed = true;
    }
  }
  return changed;
}

function isStylesheetRel(rel: string, asAttr: string): boolean {
  const tokens = rel
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.includes('stylesheet')) return true;
  if (tokens.includes('preload') && asAttr.trim().toLowerCase() === 'style') return true;
  return false;
}

/**
 * Parses a comma/whitespace-separated origin env string into clean entries.
 */
export function parseOriginListEnv(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Sanitizes external stylesheet references (<link rel="stylesheet">, <link rel="preload" as="style">,
 * and CSS @import rules) across rrweb replay events using a project-scoped trusted origin allowlist.
 *
 * - Trusted external stylesheets are preserved with relative hrefs resolved, `crossorigin`/`integrity`
 *   stripped (preventing cross-origin replay CORS failures), `on*` handlers stripped, and
 *   `referrerpolicy="no-referrer"` injected.
 * - Untrusted external stylesheets and @import rules are neutralized and recorded in `diagnostics`.
 */
export function sanitizeReplayEventsCss<T extends Record<string, unknown>>(
  events: T[],
  options: SanitizeReplayCssOptions = {}
): SanitizeReplayCssResult<T> {
  const allowLocalhostHttp = options.allowLocalhostHttp !== false;
  const rules = compileTrustedReplayStyleOrigins(options);

  const diagnostics: ReplayCssDiagnostics = {
    inlined_stylesheets: 0,
    allowed_external_stylesheets: 0,
    blocked_external_stylesheets: 0,
    blocked_imports: 0,
    blocked_origins: [],
  };
  const blockedOriginSet = new Set<string>();
  const recordBlockedOrigin = (rawUrl: string, resolvedUrl: string | null) => {
    if (blockedOriginSet.size >= MAX_BLOCKED_ORIGINS) return;
    const label = describeBlockedOrigin(rawUrl, resolvedUrl);
    if (!blockedOriginSet.has(label)) {
      blockedOriginSet.add(label);
      diagnostics.blocked_origins.push(label);
    }
  };

  // Seed fallback baseHref from the first Meta event in case a FullSnapshot precedes Meta
  let currentBaseHref: string | null = null;
  for (const ev of events) {
    if (ev && ev.type === 4 && ev.data && typeof ev.data === 'object') {
      const href = (ev.data as Record<string, unknown>).href;
      if (typeof href === 'string' && /^https?:\/\//i.test(href.trim())) {
        currentBaseHref = href.trim();
        break;
      }
    }
  }

  const linkStates = new Map<number, TrackedLinkState>();
  const styleTextNodeIds = new Set<number>();

  const sanitizeCssImports = (cssText: string): { cssText: string; changed: boolean } => {
    if (!cssText || !/@import/i.test(cssText)) {
      return { cssText, changed: false };
    }
    let changed = false;
    const rewritten = cssText.replace(
      CSS_IMPORT_RULE_RE,
      (
        match,
        urlDq: string | undefined,
        urlSq: string | undefined,
        urlBare: string | undefined,
        strDq: string | undefined,
        strSq: string | undefined,
        trailing: string | undefined
      ) => {
        const rawTarget = (urlDq ?? urlSq ?? urlBare ?? strDq ?? strSq ?? '').trim();
        const resolved = resolveReplayCssUrl(rawTarget, currentBaseHref);
        if (resolved && isTrustedReplayCssUrl(resolved, rules, allowLocalhostHttp)) {
          if (resolved !== rawTarget) {
            changed = true;
            const suffix = trailing ? trailing : '';
            const endsWithSemicolon = match.trimEnd().endsWith(';');
            return `@import url("${resolved}")${suffix}${endsWithSemicolon ? ';' : ''}`;
          }
          return match;
        }
        changed = true;
        diagnostics.blocked_imports++;
        recordBlockedOrigin(rawTarget, resolved);
        return '/* blocked untrusted @import */';
      }
    );
    return { cssText: rewritten, changed };
  };

  const sanitizeLinkElement = (node: SerializedNodeLike): SerializedNodeLike => {
    const rawAttrs = node.attributes;
    if (!rawAttrs || typeof rawAttrs !== 'object') return node;

    const rel = getAttrCaseInsensitive(rawAttrs, 'rel');
    const asAttr = getAttrCaseInsensitive(rawAttrs, 'as');
    const rawHref = getAttrCaseInsensitive(rawAttrs, 'href');
    const rawCssText = typeof rawAttrs._cssText === 'string' ? rawAttrs._cssText : null;

    if (typeof node.id === 'number') {
      linkStates.set(node.id, {
        rel,
        as: asAttr,
        href: rawHref,
        hasCssText: Boolean(rawCssText && rawCssText.length > 0),
      });
    }

    // Already inlined by rrweb -> count & sanitize @import rules inside _cssText
    if (rawCssText && rawCssText.length > 0) {
      diagnostics.inlined_stylesheets++;
      const imp = sanitizeCssImports(rawCssText);
      const hasEventHandler = Object.keys(rawAttrs).some((k) => k.toLowerCase().startsWith('on'));
      if (!imp.changed && !hasEventHandler) return node;
      const nextAttrs: Record<string, unknown> = { ...rawAttrs, _cssText: imp.cssText };
      deleteAttrsCaseInsensitive(nextAttrs, new Set());
      return { ...node, attributes: nextAttrs };
    }

    if (!isStylesheetRel(rel, asAttr)) {
      return node;
    }

    const nextAttrs: Record<string, unknown> = { ...rawAttrs };
    // Always strip inline event handlers (onload / onerror) and cross-origin blockers
    deleteAttrsCaseInsensitive(
      nextAttrs,
      new Set(['crossorigin', 'integrity', 'referrerpolicy'])
    );

    // Dynamically inserted <link rel="stylesheet"> with href not yet assigned: strip handlers/crossorigin
    // and wait for subsequent attribute mutation to validate the assigned href.
    if (!rawHref.trim()) {
      return { ...node, attributes: nextAttrs };
    }

    const resolved = resolveReplayCssUrl(rawHref, currentBaseHref);
    if (resolved && isTrustedReplayCssUrl(resolved, rules, allowLocalhostHttp)) {
      // Replace any case-variant href with canonical lowercase `href`
      deleteAttrsCaseInsensitive(nextAttrs, new Set(['href']));
      nextAttrs.href = resolved;
      nextAttrs.referrerpolicy = 'no-referrer';
      diagnostics.allowed_external_stylesheets++;
      if (typeof node.id === 'number') {
        linkStates.set(node.id, { rel, as: asAttr, href: resolved, hasCssText: false });
      }
      return { ...node, attributes: nextAttrs };
    }

    // Untrusted external stylesheet -> neutralize so browser never fetches it
    deleteAttrsCaseInsensitive(nextAttrs, new Set(['href', 'rel', 'as']));
    nextAttrs['data-pt-blocked-stylesheet'] = 'untrusted';
    diagnostics.blocked_external_stylesheets++;
    recordBlockedOrigin(rawHref, resolved);
    if (typeof node.id === 'number') {
      linkStates.set(node.id, { rel: '', as: '', href: '', hasCssText: false });
    }
    return { ...node, attributes: nextAttrs };
  };

  const sanitizeStyleElement = (node: SerializedNodeLike): SerializedNodeLike => {
    let nextNode = node;
    const rawAttrs = node.attributes;
    let countedInline = false;

    if (rawAttrs && typeof rawAttrs._cssText === 'string' && rawAttrs._cssText.length > 0) {
      diagnostics.inlined_stylesheets++;
      countedInline = true;
      const imp = sanitizeCssImports(rawAttrs._cssText);
      if (imp.changed) {
        nextNode = {
          ...nextNode,
          attributes: { ...rawAttrs, _cssText: imp.cssText },
        };
      }
    }

    if (Array.isArray(nextNode.childNodes) && nextNode.childNodes.length > 0) {
      let childrenChanged = false;
      const nextChildren = nextNode.childNodes.map((child) => {
        if (!child || typeof child !== 'object') return child;
        if (child.type === 3) {
          if (typeof child.id === 'number') styleTextNodeIds.add(child.id);
          if (typeof child.textContent === 'string' && child.textContent.length > 0) {
            if (!countedInline) {
              diagnostics.inlined_stylesheets++;
              countedInline = true;
            }
            const imp = sanitizeCssImports(child.textContent);
            if (imp.changed) {
              childrenChanged = true;
              return { ...child, textContent: imp.cssText };
            }
          }
        }
        return child;
      });
      if (childrenChanged) {
        nextNode = { ...nextNode, childNodes: nextChildren };
      }
    }

    return nextNode;
  };

  const walkNode = (node: SerializedNodeLike): SerializedNodeLike => {
    if (!node || typeof node !== 'object') return node;

    let current = node;
    if (current.type === 2 && typeof current.tagName === 'string') {
      const tag = current.tagName.toLowerCase();
      if (tag === 'link') {
        current = sanitizeLinkElement(current);
      } else if (tag === 'style') {
        current = sanitizeStyleElement(current);
        return current;
      }
    }

    if (Array.isArray(current.childNodes) && current.childNodes.length > 0) {
      let changed = false;
      const nextChildren = current.childNodes.map((child) => {
        const sanitizedChild = walkNode(child);
        if (sanitizedChild !== child) changed = true;
        return sanitizedChild;
      });
      if (changed) {
        current = { ...current, childNodes: nextChildren };
      }
    }

    return current;
  };

  const sanitizeAttributeMutation = (
    item: Record<string, unknown>
  ): Record<string, unknown> => {
    const id = typeof item.id === 'number' ? item.id : null;
    const rawAttrs = item.attributes;
    if (!rawAttrs || typeof rawAttrs !== 'object') return item;

    const attrsObj = rawAttrs as Record<string, unknown>;
    let nextAttrs: Record<string, unknown> | null = null;
    const ensureNext = () => {
      if (!nextAttrs) nextAttrs = { ...attrsObj };
      return nextAttrs;
    };

    if (typeof attrsObj._cssText === 'string' && attrsObj._cssText.length > 0) {
      diagnostics.inlined_stylesheets++;
      const imp = sanitizeCssImports(attrsObj._cssText);
      if (imp.changed) {
        ensureNext()._cssText = imp.cssText;
      }
      if (id !== null && linkStates.has(id)) {
        const prev = linkStates.get(id)!;
        linkStates.set(id, { ...prev, hasCssText: true });
      }
    }

    if (id !== null && linkStates.has(id)) {
      const prev = linkStates.get(id)!;
      const mutatedRel = getAttrCaseInsensitive(attrsObj, 'rel');
      const mutatedAs = getAttrCaseInsensitive(attrsObj, 'as');
      const mutatedHref = getAttrCaseInsensitive(attrsObj, 'href');
      const hasHrefKey = Object.keys(attrsObj).some((k) => k.toLowerCase() === 'href');
      const hasRelKey = Object.keys(attrsObj).some((k) => k.toLowerCase() === 'rel');
      const hasAsKey = Object.keys(attrsObj).some((k) => k.toLowerCase() === 'as');

      const nextRel = hasRelKey ? mutatedRel : prev.rel;
      const nextAs = hasAsKey ? mutatedAs : prev.as;
      const nextHref = hasHrefKey ? mutatedHref : prev.href;

      if (Object.keys(attrsObj).some((k) => k.toLowerCase().startsWith('on'))) {
        deleteAttrsCaseInsensitive(ensureNext(), new Set());
      }

      if (!prev.hasCssText && isStylesheetRel(nextRel, nextAs) && (hasHrefKey || hasRelKey || hasAsKey)) {
        const resolved = nextHref ? resolveReplayCssUrl(nextHref, currentBaseHref) : null;
        if (resolved && isTrustedReplayCssUrl(resolved, rules, allowLocalhostHttp)) {
          const target = ensureNext();
          deleteAttrsCaseInsensitive(target, new Set(['href', 'crossorigin', 'integrity', 'referrerpolicy']));
          target.href = resolved;
          target.crossorigin = null;
          target.integrity = null;
          target.referrerpolicy = 'no-referrer';
          diagnostics.allowed_external_stylesheets++;
          linkStates.set(id, { rel: nextRel, as: nextAs, href: resolved, hasCssText: false });
        } else if (nextHref) {
          const target = ensureNext();
          deleteAttrsCaseInsensitive(target, new Set(['href', 'rel', 'as', 'crossorigin', 'integrity']));
          target.href = null;
          target.rel = null;
          target.as = null;
          target['data-pt-blocked-stylesheet'] = 'untrusted';
          diagnostics.blocked_external_stylesheets++;
          recordBlockedOrigin(nextHref, resolved);
          linkStates.set(id, { rel: '', as: '', href: '', hasCssText: false });
        }
      } else {
        linkStates.set(id, { ...prev, rel: nextRel, as: nextAs, href: nextHref });
      }
    }

    return nextAttrs ? { ...item, attributes: nextAttrs } : item;
  };

  const sanitizedEvents = events.map((ev): T => {
    if (!ev || typeof ev !== 'object') return ev;

    // EventType.Meta === 4
    if (ev.type === 4 && ev.data && typeof ev.data === 'object') {
      const href = (ev.data as Record<string, unknown>).href;
      if (typeof href === 'string' && /^https?:\/\//i.test(href.trim())) {
        currentBaseHref = href.trim();
      }
      return ev;
    }

    // EventType.FullSnapshot === 2
    if (ev.type === 2 && ev.data && typeof ev.data === 'object') {
      const data = ev.data as Record<string, unknown>;
      if (!data.node || typeof data.node !== 'object') return ev;
      const sanitizedRoot = walkNode(data.node as SerializedNodeLike);
      if (sanitizedRoot === data.node) return ev;
      return {
        ...ev,
        data: { ...data, node: sanitizedRoot },
      };
    }

    // EventType.IncrementalSnapshot === 3
    if (ev.type === 3 && ev.data && typeof ev.data === 'object') {
      const data = ev.data as Record<string, unknown>;

      // IncrementalSource.Mutation === 0
      if (data.source === 0) {
        let dataChanged = false;
        let nextAdds = data.adds;
        let nextAttributes = data.attributes;
        let nextTexts = data.texts;

        if (Array.isArray(data.adds) && data.adds.length > 0) {
          let addsChanged = false;
          const mappedAdds = data.adds.map((addItem) => {
            if (!addItem || typeof addItem !== 'object') return addItem;
            const rec = addItem as Record<string, unknown>;
            if (!rec.node || typeof rec.node !== 'object') return addItem;
            const nextNode = walkNode(rec.node as SerializedNodeLike);
            if (nextNode !== rec.node) {
              addsChanged = true;
              return { ...rec, node: nextNode };
            }
            return addItem;
          });
          if (addsChanged) {
            nextAdds = mappedAdds;
            dataChanged = true;
          }
        }

        if (Array.isArray(data.attributes) && data.attributes.length > 0) {
          let attrsChanged = false;
          const mappedAttrs = data.attributes.map((attrItem) => {
            if (!attrItem || typeof attrItem !== 'object') return attrItem;
            const nextItem = sanitizeAttributeMutation(attrItem as Record<string, unknown>);
            if (nextItem !== attrItem) attrsChanged = true;
            return nextItem;
          });
          if (attrsChanged) {
            nextAttributes = mappedAttrs;
            dataChanged = true;
          }
        }

        if (Array.isArray(data.texts) && data.texts.length > 0) {
          let textsChanged = false;
          const mappedTexts = data.texts.map((textItem) => {
            if (!textItem || typeof textItem !== 'object') return textItem;
            const rec = textItem as Record<string, unknown>;
            const tid = typeof rec.id === 'number' ? rec.id : null;
            if (tid !== null && styleTextNodeIds.has(tid) && typeof rec.value === 'string') {
              const imp = sanitizeCssImports(rec.value);
              if (imp.changed) {
                textsChanged = true;
                return { ...rec, value: imp.cssText };
              }
            }
            return textItem;
          });
          if (textsChanged) {
            nextTexts = mappedTexts;
            dataChanged = true;
          }
        }

        if (!dataChanged) return ev;
        return {
          ...ev,
          data: {
            ...data,
            adds: nextAdds,
            attributes: nextAttributes,
            texts: nextTexts,
          },
        };
      }

      // IncrementalSource.StyleSheetRule === 8
      if (data.source === 8 && Array.isArray(data.adds) && data.adds.length > 0) {
        let changed = false;
        const nextAdds = data.adds.map((addItem) => {
          if (!addItem || typeof addItem !== 'object') return addItem;
          const rec = addItem as Record<string, unknown>;
          if (typeof rec.rule === 'string') {
            const imp = sanitizeCssImports(rec.rule);
            if (imp.changed) {
              changed = true;
              return { ...rec, rule: imp.cssText };
            }
          }
          return addItem;
        });
        if (!changed) return ev;
        return { ...ev, data: { ...data, adds: nextAdds } };
      }

      // IncrementalSource.AdoptedStyleSheet === 15
      if (data.source === 15 && Array.isArray(data.styles) && data.styles.length > 0) {
        let changed = false;
        const nextStyles = data.styles.map((styleItem) => {
          if (!styleItem || typeof styleItem !== 'object') return styleItem;
          const rec = styleItem as Record<string, unknown>;
          if (!Array.isArray(rec.rules)) return styleItem;
          let rulesChanged = false;
          const nextRules = rec.rules.map((r) => {
            if (!r || typeof r !== 'object') return r;
            const ruleRec = r as Record<string, unknown>;
            if (typeof ruleRec.rule === 'string') {
              const imp = sanitizeCssImports(ruleRec.rule);
              if (imp.changed) {
                rulesChanged = true;
                return { ...ruleRec, rule: imp.cssText };
              }
            }
            return r;
          });
          if (rulesChanged) {
            changed = true;
            return { ...rec, rules: nextRules };
          }
          return styleItem;
        });
        if (!changed) return ev;
        return { ...ev, data: { ...data, styles: nextStyles } };
      }
    }

    return ev;
  });

  return { events: sanitizedEvents, diagnostics };
}
