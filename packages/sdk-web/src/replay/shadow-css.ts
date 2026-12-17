import type { RrwebEventLike } from './microfrontend.js';

const CSS_URL_RE = /url\(\s*(?:(["'])([^"']+)\1|([^)\s"']+))\s*\)/gi;
const CSS_IMPORT_STRING_RE = /@import\s+(["'])([^"']+)\1/gi;

const SKIP_URL_PREFIXES = ['data:', 'blob:', 'http://', 'https://', '//', '#', 'about:', 'javascript:'];

export function isAbsoluteOrSpecialUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return SKIP_URL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function resolveUrlAgainstBase(raw: string, baseHref: string | null | undefined): string {
  const trimmed = raw.trim();
  if (!trimmed || !baseHref || isAbsoluteOrSpecialUrl(trimmed)) return raw;
  try {
    return new URL(trimmed, baseHref).href;
  } catch {
    return raw;
  }
}

/**
 * Rewrites relative url(...) and @import "..." references inside CSS text against `baseHref`.
 * Preserves data:, blob:, http(s):, protocol-relative //, and #fragment URLs untouched.
 */
export function absolutifyCssUrls(cssText: string, baseHref: string | null | undefined): string {
  if (!cssText || !baseHref) return cssText;

  const withUrls = cssText.replace(
    CSS_URL_RE,
    (match, quote: string | undefined, quotedUrl: string | undefined, bareUrl: string | undefined) => {
      const target = (quotedUrl ?? bareUrl ?? '').trim();
      if (!target || isAbsoluteOrSpecialUrl(target)) return match;
      const resolved = resolveUrlAgainstBase(target, baseHref);
      const q = quote ?? '"';
      return `url(${q}${resolved}${q})`;
    }
  );

  return withUrls.replace(CSS_IMPORT_STRING_RE, (match, quote: string, importUrl: string) => {
    const target = importUrl.trim();
    if (!target || isAbsoluteOrSpecialUrl(target)) return match;
    const resolved = resolveUrlAgainstBase(target, baseHref);
    return `@import ${quote}${resolved}${quote}`;
  });
}

/**
 * Safely reads CSS rules from a CSSStyleSheet (including nested @import rules when same-origin)
 * and absolutifies relative URLs against `sheet.href || fallbackBaseUrl`.
 * Returns null if CORS prevents accessing `sheet.cssRules`.
 */
export function extractStylesheetCssText(
  sheet: CSSStyleSheet | null | undefined,
  fallbackBaseUrl: string | null | undefined,
  depth = 0
): string | null {
  if (!sheet || depth > 4) return null;
  let rules: CSSRuleList;
  try {
    rules = sheet.cssRules;
  } catch {
    // Cross-origin stylesheet without Access-Control-Allow-Origin
    return null;
  }
  if (!rules || rules.length === 0) return '';

  const effectiveBase = sheet.href || fallbackBaseUrl || null;
  const parts: string[] = [];

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule) continue;
    // CSSRule.IMPORT_RULE === 3
    if (rule.type === 3) {
      const importRule = rule as CSSImportRule;
      const nested = extractStylesheetCssText(importRule.styleSheet, importRule.href || effectiveBase, depth + 1);
      if (nested !== null) {
        parts.push(nested);
        continue;
      }
    }
    const text = rule.cssText || '';
    if (text) {
      parts.push(effectiveBase ? absolutifyCssUrls(text, effectiveBase) : text);
    }
  }

  return parts.join('\n');
}

/**
 * Resolves a ShadowRoot's live CSSStyleSheet for a <link rel="stylesheet"> element.
 */
export function findLinkStylesheet(
  linkEl: HTMLLinkElement,
  ownerRoot: Document | ShadowRoot | null
): CSSStyleSheet | null {
  try {
    if (linkEl.sheet) return linkEl.sheet;
  } catch {
    // ignore
  }
  if (!ownerRoot) return null;
  try {
    const sheets = (ownerRoot as Document & { styleSheets?: StyleSheetList }).styleSheets;
    if (!sheets) return null;
    const linkHref = linkEl.href || linkEl.getAttribute('href') || '';
    for (let i = 0; i < sheets.length; i++) {
      const s = sheets[i];
      if (!s) continue;
      if (s.ownerNode === linkEl || (linkHref && s.href === linkHref)) {
        return s as CSSStyleSheet;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

interface SerializedNodeLike {
  type: number;
  id?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SerializedNodeLike[];
  textContent?: string;
  isShadowHost?: boolean;
  isShadow?: boolean;
  isCustom?: boolean;
}

export interface ShadowBaseUrlEntry {
  shadowRoot: ShadowRoot;
  baseUrl: string;
}

function getOriginSafe(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function collectLiveShadowRoots(
  doc: Document,
  registered: Map<ShadowRoot, string>
): Array<{ host: Element; shadowRoot: ShadowRoot; baseUrl: string | null }> {
  const found: Array<{ host: Element; shadowRoot: ShadowRoot; baseUrl: string | null }> = [];
  const seen = new Set<ShadowRoot>();

  for (const [sr, baseUrl] of registered.entries()) {
    if (sr.host && !seen.has(sr)) {
      seen.add(sr);
      found.push({ host: sr.host, shadowRoot: sr, baseUrl });
    }
  }

  // Also scan <wujie-app> elements in hostDoc in case a sub-app didn't explicitly register its shadowRoot
  try {
    const wujieApps = doc.querySelectorAll('wujie-app');
    for (let i = 0; i < wujieApps.length; i++) {
      const el = wujieApps[i];
      if (el?.shadowRoot && !seen.has(el.shadowRoot)) {
        seen.add(el.shadowRoot);
        const attrUrl = el.getAttribute('data-wujie-url') || el.getAttribute('url') || null;
        found.push({ host: el, shadowRoot: el.shadowRoot, baseUrl: attrUrl });
      }
    }
  } catch {
    // ignore
  }

  return found;
}

function matchShadowEntry(
  node: SerializedNodeLike,
  candidates: Array<{ host: Element; shadowRoot: ShadowRoot; baseUrl: string | null }>
): { host: Element; shadowRoot: ShadowRoot; baseUrl: string | null } | null {
  const attrs = node.attributes || {};
  const wujieId = typeof attrs['data-wujie-id'] === 'string' ? attrs['data-wujie-id'] : null;
  const domId = typeof attrs.id === 'string' ? attrs.id : null;
  const tag = (node.tagName || '').toLowerCase();

  for (const entry of candidates) {
    if (wujieId && entry.host.getAttribute('data-wujie-id') === wujieId) return entry;
    if (domId && entry.host.id === domId) return entry;
  }
  if (tag === 'wujie-app') {
    const firstWujie = candidates.find((c) => c.host.tagName.toLowerCase() === 'wujie-app');
    if (firstWujie) return firstWujie;
  }
  return null;
}

function patchShadowSubtree(
  node: SerializedNodeLike,
  shadowRoot: ShadowRoot,
  subAppBaseUrl: string | null,
  hostHref: string | null,
  linkSheetsByHref: Map<string, { sheet: CSSStyleSheet | null; rawHref: string }>,
  styleCssBySignature: Map<number, string>,
  styleCursor: { idx: number }
): void {
  // Element node === 2
  if (node.type === 2 && node.attributes) {
    const tag = (node.tagName || '').toLowerCase();

    // 1. Inline <link rel="stylesheet"> inside ShadowRoot (missed by rrweb's doc.styleSheets lookup!)
    if (tag === 'link' && !node.attributes._cssText) {
      const rel = typeof node.attributes.rel === 'string' ? node.attributes.rel.toLowerCase() : '';
      const href = typeof node.attributes.href === 'string' ? node.attributes.href : '';
      if (rel === 'stylesheet' && href) {
        const match =
          linkSheetsByHref.get(href) ||
          linkSheetsByHref.get(resolveUrlAgainstBase(href, subAppBaseUrl)) ||
          linkSheetsByHref.get(resolveUrlAgainstBase(href, hostHref));
        if (match?.sheet) {
          const inlined = extractStylesheetCssText(match.sheet, match.rawHref || subAppBaseUrl);
          if (inlined && inlined.length > 0) {
            delete node.attributes.rel;
            delete node.attributes.href;
            node.attributes._cssText = inlined;
          }
        } else if (subAppBaseUrl && match?.rawHref && !isAbsoluteOrSpecialUrl(match.rawHref)) {
          node.attributes.href = resolveUrlAgainstBase(match.rawHref, subAppBaseUrl);
        }
      }
    }

    // 2. Fix ShadowRoot <style> relative URLs that rrweb resolved against hostOrigin instead of subAppOrigin
    if (tag === 'style') {
      const idx = styleCursor.idx++;
      const hostOrigin = getOriginSafe(hostHref);
      const subOrigin = getOriginSafe(subAppBaseUrl);
      if (subAppBaseUrl && hostOrigin && subOrigin && hostOrigin !== subOrigin) {
        const rawCss = styleCssBySignature.get(idx);
        if (rawCss && rawCss.length > 0) {
          const rewritten = absolutifyCssUrls(rawCss, subAppBaseUrl);
          if (typeof node.attributes._cssText === 'string') {
            node.attributes._cssText = rewritten;
          } else if (Array.isArray(node.childNodes) && node.childNodes.length === 1 && node.childNodes[0]?.type === 3) {
            node.childNodes[0].textContent = rewritten;
          }
        }
      }
    }
  }

  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      patchShadowSubtree(
        child,
        shadowRoot,
        subAppBaseUrl,
        hostHref,
        linkSheetsByHref,
        styleCssBySignature,
        styleCursor
      );
    }
  }
}

function buildShadowLookup(shadowRoot: ShadowRoot, subAppBaseUrl: string | null) {
  const linkSheetsByHref = new Map<string, { sheet: CSSStyleSheet | null; rawHref: string }>();
  const styleCssByIndex = new Map<number, string>();

  try {
    const links = shadowRoot.querySelectorAll('link');
    for (let i = 0; i < links.length; i++) {
      const link = links[i] as HTMLLinkElement;
      const rel = (link.getAttribute('rel') || '').toLowerCase();
      if (rel !== 'stylesheet') continue;
      const rawHref = link.getAttribute('href') || '';
      const resolvedHref = link.href || resolveUrlAgainstBase(rawHref, subAppBaseUrl);
      const sheet = findLinkStylesheet(link, shadowRoot);
      const entry = { sheet, rawHref: rawHref || resolvedHref };
      if (rawHref) linkSheetsByHref.set(rawHref, entry);
      if (resolvedHref) linkSheetsByHref.set(resolvedHref, entry);
      if (subAppBaseUrl && rawHref) {
        linkSheetsByHref.set(resolveUrlAgainstBase(rawHref, subAppBaseUrl), entry);
      }
    }

    const styles = shadowRoot.querySelectorAll('style');
    for (let i = 0; i < styles.length; i++) {
      const styleEl = styles[i] as HTMLStyleElement;
      const css = extractStylesheetCssText(styleEl.sheet, subAppBaseUrl) || styleEl.textContent || '';
      if (css) styleCssByIndex.set(i, css);
    }
  } catch {
    // ignore
  }

  return { linkSheetsByHref, styleCssByIndex };
}

/**
 * Post-processes rrweb FullSnapshot / Mutation events emitted by native host rrweb.record()
 * to fix rrweb@2.4.0's two Wujie ShadowRoot stylesheet gaps:
 *  1. <link rel="stylesheet"> inside ShadowRoot is missed by rrweb's doc.styleSheets lookup.
 *  2. Relative url(...) inside ShadowRoot <style> resolves against host origin instead of sub-app origin.
 */
export function patchShadowStylesInEvent(
  event: RrwebEventLike,
  hostDoc: Document | null,
  registeredShadows: Map<ShadowRoot, string>
): void {
  if (!hostDoc || !event || typeof event !== 'object') return;
  const hostHref = (() => {
    try {
      return hostDoc.location?.href || null;
    } catch {
      return null;
    }
  })();

  const candidates = collectLiveShadowRoots(hostDoc, registeredShadows);
  if (candidates.length === 0) return;

  // EventType.FullSnapshot === 2
  if (event.type === 2) {
    const data = event.data as { node?: SerializedNodeLike } | null;
    if (!data?.node) return;

    const walk = (n: SerializedNodeLike) => {
      if (n.isShadowHost) {
        const entry = matchShadowEntry(n, candidates);
        if (entry) {
          const { linkSheetsByHref, styleCssByIndex } = buildShadowLookup(
            entry.shadowRoot,
            entry.baseUrl
          );
          const cursor = { idx: 0 };
          if (Array.isArray(n.childNodes)) {
            for (const child of n.childNodes) {
              if (child.isShadow) {
                patchShadowSubtree(
                  child,
                  entry.shadowRoot,
                  entry.baseUrl,
                  hostHref,
                  linkSheetsByHref,
                  styleCssByIndex,
                  cursor
                );
              } else {
                walk(child);
              }
            }
          }
          return;
        }
      }
      if (Array.isArray(n.childNodes)) {
        for (const child of n.childNodes) walk(child);
      }
    };

    walk(data.node);
    return;
  }

  // EventType.IncrementalSnapshot === 3, IncrementalSource.Mutation === 0
  if (event.type === 3) {
    const data = event.data as {
      source?: number;
      adds?: Array<{ node?: SerializedNodeLike }>;
    } | null;
    if (!data || data.source !== 0 || !Array.isArray(data.adds) || data.adds.length === 0) return;

    // Build combined ShadowRoot link lookup only if an added <link> exists in this batch
    const addedLinks = data.adds
      .map((a) => a.node)
      .filter(
        (n): n is SerializedNodeLike =>
          Boolean(n && n.type === 2 && n.tagName?.toLowerCase() === 'link' && !n.attributes?._cssText)
      );
    if (addedLinks.length === 0) return;

    for (const entry of candidates) {
      const { linkSheetsByHref } = buildShadowLookup(entry.shadowRoot, entry.baseUrl);
      for (const linkNode of addedLinks) {
        if (!linkNode.attributes || linkNode.attributes._cssText) continue;
        const rel = typeof linkNode.attributes.rel === 'string' ? linkNode.attributes.rel.toLowerCase() : '';
        const href = typeof linkNode.attributes.href === 'string' ? linkNode.attributes.href : '';
        if (rel !== 'stylesheet' || !href) continue;
        const match =
          linkSheetsByHref.get(href) ||
          linkSheetsByHref.get(resolveUrlAgainstBase(href, entry.baseUrl)) ||
          linkSheetsByHref.get(resolveUrlAgainstBase(href, hostHref));
        if (match?.sheet) {
          const inlined = extractStylesheetCssText(match.sheet, match.rawHref || entry.baseUrl);
          if (inlined && inlined.length > 0) {
            delete linkNode.attributes.rel;
            delete linkNode.attributes.href;
            linkNode.attributes._cssText = inlined;
          }
        }
      }
    }
  }
}
