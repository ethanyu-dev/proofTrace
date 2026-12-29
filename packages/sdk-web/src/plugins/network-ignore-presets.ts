import type { NetworkIgnorePresetName } from '@prooftrace/protocol';

export type { NetworkIgnorePresetName };

export const ALL_NETWORK_IGNORE_PRESET_NAMES: ReadonlyArray<NetworkIgnorePresetName> =
  Object.freeze([
    'google',
    'global_ads',
    'cn_platforms',
    'product_analytics',
    'marketing_crm',
  ]);

/**
 * Built-in third-party analytics, advertising, attribution, marketing automation,
 * and customer-support URL patterns that frequently fail with status 0 under
 * AdBlockers, privacy browsers, or regional network policies.
 *
 * Deliberately excludes authentication, payment (Stripe), and anti-bot (Turnstile)
 * endpoints so real user-facing failures remain visible.
 */
export const NETWORK_IGNORE_PRESETS: Readonly<
  Record<NetworkIgnorePresetName, ReadonlyArray<RegExp>>
> = Object.freeze({
  google: Object.freeze([
    /^(?:https?:)?\/\/(?:[^/]+\.)?google-analytics\.com\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?analytics\.google\.com\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?googletagmanager\.com\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?doubleclick\.net\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?googlesyndication\.com\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?googleadservices\.com\//i,
    /^(?:https?:)?\/\/(?:www\.)?google(?:\.[a-z]{2,3}){1,2}\/(?:ccm\/collect|pagead\/)/i,
  ]),
  global_ads: Object.freeze([
    /^(?:https?:)?\/\/connect\.facebook\.net\//i,
    /^(?:https?:)?\/\/(?:www\.)?facebook\.com\/(?:tr|privacy_sandbox)\b/i,
    /^(?:https?:)?\/\/analytics\.tiktok\.com\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?clarity\.ms\//i,
    /^(?:https?:)?\/\/bat\.bing\.com\//i,
    /^(?:https?:)?\/\/(?:px\.ads\.linkedin\.com|snap\.licdn\.com)\//i,
    /^(?:https?:)?\/\/(?:analytics\.twitter\.com|static\.ads-twitter\.com)\//i,
    /^(?:https?:)?\/\/t\.co\/i\/adsct/i,
    /^(?:https?:)?\/\/(?:alb\.reddit\.com|www\.redditstatic\.com\/ads)/i,
    /^(?:https?:)?\/\/ct\.pinterest\.com\//i,
    /^(?:https?:)?\/\/tr\.snapchat\.com\//i,
    /^(?:https?:)?\/\/q\.quora\.com\//i,
    /^(?:https?:)?\/\/trc\.taboola\.com\//i,
    /^(?:https?:)?\/\/tr\.outbrain\.com\//i,
  ]),
  cn_platforms: Object.freeze([
    /^(?:https?:)?\/\/(?:hm|hmt|ocpc|eclick)\.baidu\.com\//i,
    /^(?:https?:)?\/\/(?:analytics\.oceanengine\.com|mcs\.snssdk\.com|mcs\.zijieapi\.com|toblog\.ctobsnssdk\.com)\//i,
    /^(?:https?:)?\/\/(?:aegis\.qq\.com|t\.gdt\.qq\.com|trace\.qq\.com|tajs\.qq\.com)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:umeng|cnzz)\.com\//i,
    /^(?:https?:)?\/\/(?:gm\.mmstat\.com|arms-retcode\.aliyuncs\.com)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?sensorsdata\.cn\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:growingio\.com|gio\.ren)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?51\.la\//i,
    /^(?:https?:)?\/\/(?:t\.kuaishou\.com|sugar\.zhihu\.com)\//i,
  ]),
  product_analytics: Object.freeze([
    /^(?:https?:)?\/\/(?:[^/]+\.)?amplitude\.com\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:posthog\.com|mixpanel\.com|segment\.io|segment\.com)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:heapanalytics\.com|fullstory\.com|hotjar\.com|hotjar\.io)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:plausible\.io|umami\.is|cloudflareinsights\.com)\//i,
    /^(?:https?:)?\/\/vitals\.vercel-insights\.com\//i,
    /(?:^|\/)_vercel\/(?:insights|speed-insights)(?:\/|$)/i,
  ]),
  marketing_crm: Object.freeze([
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:brevo\.com|sibautomation\.com|sendinblue\.com)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:hs-analytics\.net|hs-scripts\.com|hsforms\.com|hubapi\.com)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:intercom\.io|intercomcdn\.com|crisp\.chat|zdassets\.com)\//i,
    /^(?:https?:)?\/\/(?:[^/]+\.)?(?:customer\.io|braze\.com|braze\.eu|appsflyer\.com|adjust\.com|branch\.io|drift\.com|driftt\.com|klaviyo\.com)\//i,
  ]),
});

export const DEFAULT_THIRD_PARTY_IGNORE_URLS: ReadonlyArray<RegExp> = Object.freeze(
  ALL_NETWORK_IGNORE_PRESET_NAMES.flatMap((preset) => NETWORK_IGNORE_PRESETS[preset])
);

export function resolveNetworkIgnorePatterns(
  presets: boolean | ReadonlyArray<NetworkIgnorePresetName> = true
): RegExp[] {
  if (presets === false) return [];
  if (presets === true) return [...DEFAULT_THIRD_PARTY_IGNORE_URLS];
  const seen = new Set<NetworkIgnorePresetName>();
  const resolved: RegExp[] = [];
  for (const name of presets) {
    if (seen.has(name)) continue;
    const list = NETWORK_IGNORE_PRESETS[name];
    if (!list) continue;
    seen.add(name);
    resolved.push(...list);
  }
  return resolved;
}

export function matchesIgnoreUrlPattern(
  pattern: string | RegExp,
  rawUrl: string,
  resolvedHref: string,
  resolvedHostname: string
): boolean {
  if (typeof pattern === 'string') {
    const trimmed = pattern.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('*.')) {
      const suffix = trimmed.slice(2).trim().toLowerCase();
      if (!suffix || /[\s/]/.test(suffix) || !resolvedHostname) return false;
      const host = resolvedHostname.toLowerCase();
      return host === suffix || host.endsWith(`.${suffix}`);
    }
    return rawUrl.includes(trimmed) || (resolvedHref !== rawUrl && resolvedHref.includes(trimmed));
  }
  if (pattern instanceof RegExp) {
    if (pattern.global || pattern.sticky) {
      pattern.lastIndex = 0;
    }
    if (pattern.test(rawUrl)) return true;
    if (resolvedHref !== rawUrl) {
      if (pattern.global || pattern.sticky) {
        pattern.lastIndex = 0;
      }
      return pattern.test(resolvedHref);
    }
  }
  return false;
}
