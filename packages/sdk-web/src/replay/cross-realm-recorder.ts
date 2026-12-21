import type {
  ReplayMaskInputFn,
  ReplayMaskInputOptions,
  ReplayMaskTextFn,
} from '../types.js';
import {
  WUJIE_SANDBOX_IFRAME_SELECTOR,
  mergeSelectors,
  type RrwebEventLike,
} from './microfrontend.js';
import {
  absolutifyCssUrls,
  extractStylesheetCssText,
  findLinkStylesheet,
  resolveUrlAgainstBase,
} from './shadow-css.js';

// rrweb@2.4.0 protocol enum values (verified against @rrweb/types & rrweb-snapshot)
const EVENT_TYPE_FULL_SNAPSHOT = 2;
const EVENT_TYPE_INCREMENTAL = 3;
const EVENT_TYPE_META = 4;

const NODE_TYPE_DOCUMENT = 0;
const NODE_TYPE_DOCTYPE = 1;
const NODE_TYPE_ELEMENT = 2;
const NODE_TYPE_TEXT = 3;
const NODE_TYPE_CDATA = 4;
const NODE_TYPE_COMMENT = 5;

const INC_MUTATION = 0;
const INC_MOUSE_MOVE = 1;
const INC_MOUSE_INTERACTION = 2;
const INC_SCROLL = 3;
const INC_VIEWPORT_RESIZE = 4;
const INC_INPUT = 5;
const INC_TOUCH_MOVE = 6;
const INC_DRAG = 12;
const INC_ADOPTED_STYLESHEET = 15;

const MOUSE_INTERACTION_MAP: Record<string, number> = {
  mouseup: 0,
  mousedown: 1,
  click: 2,
  contextmenu: 3,
  dblclick: 4,
  focus: 5,
  blur: 6,
  touchstart: 7,
  touchend: 9,
};

const URL_ATTRIBUTES_BY_TAG: Record<string, Set<string>> = {
  a: new Set(['href']),
  area: new Set(['href']),
  audio: new Set(['src']),
  embed: new Set(['src']),
  form: new Set(['action']),
  iframe: new Set(['src']),
  img: new Set(['src']),
  input: new Set(['src']),
  link: new Set(['href']),
  object: new Set(['data']),
  source: new Set(['src']),
  track: new Set(['src']),
  video: new Set(['src', 'poster']),
};

const SVG_NS = 'http://www.w3.org/2000/svg';

interface SerializedNode {
  type: number;
  id: number;
  compatMode?: string;
  name?: string;
  publicId?: string;
  systemId?: string;
  tagName?: string;
  attributes?: Record<string, string | number | true | null>;
  childNodes?: SerializedNode[];
  textContent?: string;
  isSVG?: true;
  isCustom?: true;
  isShadowHost?: true;
  isShadow?: true;
}

interface SlimFlags {
  script: boolean;
  comment: boolean;
  headFavicon: boolean;
  headWhitespace: boolean;
  headMetaSocial: boolean;
  headMetaRobots: boolean;
  headMetaHttpEquiv: boolean;
  headMetaVerification: boolean;
}

export interface CrossRealmRecorderOptions {
  hostWindow: Window;
  hostDocument: Document;
  emit: (event: RrwebEventLike, isCheckout?: boolean) => void;
  checkoutEveryNms?: number;
  maskAllInputs?: boolean;
  maskInputOptions?: ReplayMaskInputOptions;
  maskInputFn?: ReplayMaskInputFn;
  blockClass?: string;
  blockSelector?: string;
  maskTextClass?: string;
  maskTextSelector?: string;
  maskTextFn?: ReplayMaskTextFn;
  ignoreClass?: string;
  ignoreSelector?: string;
  inlineStylesheet?: boolean;
  slimDOMOptions?: boolean | 'all' | Record<string, boolean>;
  errorHandler?: (error: unknown) => void | boolean;
  /** Primary Wujie <wujie-app> ShadowRoot (used to bind subAppBaseUrl). */
  shadowRoot?: ShadowRoot | null;
  /** Wujie's hidden 0x0 JS execution iframe reference to skip deterministically. */
  wujieIframe?: HTMLIFrameElement | null;
  /** Sub-app origin/URL for resolving relative CSS/image URLs inside ShadowRoot. */
  subAppBaseUrl?: string | null;
  /** Inline <link rel="stylesheet"> inside ShadowRoot & rewrite sub-app URLs (default true). */
  inlineShadowStylesheets?: boolean;
  /** Exclude Wujie hidden sandbox iframe (default true). */
  excludeWujieSandboxIframe?: boolean;
}

export interface CrossRealmRecorderController {
  stop: () => void;
  takeFullSnapshot: (isCheckout?: boolean) => void;
}

function resolveSlimFlags(opt?: boolean | 'all' | Record<string, boolean>): SlimFlags {
  if (opt === true || opt === 'all') {
    return {
      script: true,
      comment: true,
      headFavicon: true,
      headWhitespace: true,
      headMetaSocial: true,
      headMetaRobots: true,
      headMetaHttpEquiv: true,
      headMetaVerification: true,
    };
  }
  if (opt && typeof opt === 'object') {
    return {
      script: Boolean(opt.script),
      comment: Boolean(opt.comment),
      headFavicon: Boolean(opt.headFavicon),
      headWhitespace: Boolean(opt.headWhitespace),
      headMetaSocial: Boolean(opt.headMetaSocial),
      headMetaRobots: Boolean(opt.headMetaRobots),
      headMetaHttpEquiv: Boolean(opt.headMetaHttpEquiv),
      headMetaVerification: Boolean(opt.headMetaVerification),
    };
  }
  return {
    script: false,
    comment: false,
    headFavicon: false,
    headWhitespace: false,
    headMetaSocial: false,
    headMetaRobots: false,
    headMetaHttpEquiv: false,
    headMetaVerification: false,
  };
}

function isElementNode(n: Node | null | undefined): n is Element {
  return Boolean(n && n.nodeType === 1);
}

function isShadowRootNode(n: Node | null | undefined): n is ShadowRoot {
  return Boolean(n && n.nodeType === 11 && 'host' in n && (n as ShadowRoot).host);
}

function getOpenShadowRoot(n: Node | null | undefined): ShadowRoot | null {
  if (!isElementNode(n)) return null;
  try {
    const sr = (n as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
    return isShadowRootNode(sr) ? sr : null;
  } catch {
    return null;
  }
}

function hasClassName(el: Element, className: string): boolean {
  if (!className) return false;
  try {
    if (el.classList && typeof el.classList.contains === 'function') {
      return el.classList.contains(className);
    }
    const attr = el.getAttribute('class') || '';
    return attr.split(/\s+/).includes(className);
  } catch {
    return false;
  }
}

function matchesSelectorSafe(el: Element, selector?: string): boolean {
  if (!selector) return false;
  try {
    return typeof el.matches === 'function' && el.matches(selector);
  } catch {
    return false;
  }
}

function maskString(value: string): string {
  return '*'.repeat(value.length);
}

function getEventTargetCrossRealm(ev: Event): Node | null {
  try {
    if (typeof ev.composedPath === 'function') {
      const path = ev.composedPath();
      if (path && path.length > 0 && path[0] && typeof (path[0] as Node).nodeType === 'number') {
        return path[0] as Node;
      }
    }
  } catch {
    // ignore
  }
  const t = ev.target as Node | null;
  return t && typeof t.nodeType === 'number' ? t : null;
}

/**
 * Zero-host-change, cross-realm full-host DOM + ShadowRoot recorder.
 *
 * Designed specifically for Wujie sub-apps when the host page (e.g. Duo) has NOT installed
 * `installHostReplayBridge()`. Runs entirely inside the sub-app's JS realm while observing
 * the real same-origin `hostWindow` / `hostDocument` and all open `<wujie-app>` ShadowRoots:
 *
 * - ZERO host prototype mutations (does not monkey-patch host Element/CSSStyleSheet/etc.)
 * - ZERO cross-realm `instanceof` assumptions (uses `nodeType` + `hostWindow.MutationObserver`)
 * - Captures full host chrome (top bar, sidebar, host global modals) + Wujie ShadowRoot UI
 * - Inlines ShadowRoot `<link rel="stylesheet">` and rewrites relative URLs against sub-app origin
 * - Emits standard `rrweb@2.4.0` events compatible with `rrweb-player`
 */
export function createCrossRealmHostRecorder(
  options: CrossRealmRecorderOptions
): CrossRealmRecorderController {
  const { hostWindow, hostDocument } = options;
  const maskAllInputs =
    options.maskAllInputs ?? (options.maskInputOptions === undefined);
  const maskInputOptions: ReplayMaskInputOptions = maskAllInputs
    ? {
        color: true,
        date: true,
        'datetime-local': true,
        email: true,
        month: true,
        number: true,
        range: true,
        search: true,
        tel: true,
        text: true,
        time: true,
        url: true,
        week: true,
        textarea: true,
        select: true,
        password: true,
      }
    : { password: true, ...(options.maskInputOptions ?? {}) };
  const maskInputFn = options.maskInputFn;
  const maskTextFn = options.maskTextFn;
  const blockClass = options.blockClass ?? 'rr-block';
  const maskTextClass = options.maskTextClass ?? 'rr-mask';
  const ignoreClass = options.ignoreClass ?? 'rr-ignore';
  const inlineStylesheet = options.inlineStylesheet ?? true;
  const inlineShadowStylesheets = options.inlineShadowStylesheets ?? true;
  const excludeWujieSandbox = options.excludeWujieSandboxIframe !== false;
  const slim = resolveSlimFlags(options.slimDOMOptions);
  const effectiveBlockSelector = mergeSelectors(
    options.blockSelector,
    excludeWujieSandbox ? WUJIE_SANDBOX_IFRAME_SELECTOR : undefined
  );

  let stopped = false;
  let nextId = 1;
  let nextStyleId = 1;

  // Cross-realm mirror
  const idToNode = new Map<number, Node>();
  let nodeToId = new WeakMap<Node, number>();
  let nodeToMeta = new WeakMap<Node, SerializedNode>();

  // Resource cleanup registry
  const globalCleanups: Array<() => void> = [];
  const shadowCleanups = new Map<ShadowRoot, Array<() => void>>();
  const linkLoadCleanups = new Set<() => void>();
  let checkoutTimer: ReturnType<typeof setInterval> | null = null;
  let mouseFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const scrollTimers = new Map<number, ReturnType<typeof setTimeout>>();

  const reportError = (err: unknown) => {
    if (options.errorHandler) {
      try {
        options.errorHandler(err);
      } catch {
        // ignore
      }
    }
  };

  const getHostHref = (): string => {
    try {
      return hostWindow.location?.href || hostDocument.location?.href || '';
    } catch {
      return '';
    }
  };

  const getViewportSize = (): { width: number; height: number } => {
    try {
      const width =
        hostWindow.innerWidth ||
        hostDocument.documentElement?.clientWidth ||
        hostDocument.body?.clientWidth ||
        0;
      const height =
        hostWindow.innerHeight ||
        hostDocument.documentElement?.clientHeight ||
        hostDocument.body?.clientHeight ||
        0;
      return { width, height };
    } catch {
      return { width: 0, height: 0 };
    }
  };

  const getScrollOffset = (): { left: number; top: number } => {
    try {
      return {
        left:
          hostWindow.scrollX ??
          hostWindow.pageXOffset ??
          hostDocument.documentElement?.scrollLeft ??
          0,
        top:
          hostWindow.scrollY ??
          hostWindow.pageYOffset ??
          hostDocument.documentElement?.scrollTop ??
          0,
      };
    } catch {
      return { left: 0, top: 0 };
    }
  };

  const resolveShadowBaseUrl = (hostEl: Element, sr: ShadowRoot): string => {
    if (options.shadowRoot && sr === options.shadowRoot && options.subAppBaseUrl) {
      return options.subAppBaseUrl;
    }
    try {
      const attrUrl =
        hostEl.getAttribute('data-wujie-url') ||
        hostEl.getAttribute('url') ||
        (hostEl.tagName.toLowerCase() === 'wujie-app' ? options.subAppBaseUrl : null);
      if (attrUrl) return attrUrl;
    } catch {
      // ignore
    }
    return getHostHref();
  };

  const isWujieHiddenIframe = (el: Element): boolean => {
    if (!excludeWujieSandbox) return false;
    if (options.wujieIframe && el === options.wujieIframe) return true;
    try {
      if (el.tagName.toLowerCase() === 'iframe' && el.hasAttribute('data-wujie-flag')) {
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  };

  const isNodeBlocked = (node: Node | null, checkAncestors: boolean): boolean => {
    let cur: Node | null = node;
    while (cur) {
      if (isElementNode(cur)) {
        if (
          isWujieHiddenIframe(cur) ||
          hasClassName(cur, blockClass) ||
          matchesSelectorSafe(cur, effectiveBlockSelector)
        ) {
          return true;
        }
      }
      if (!checkAncestors) break;
      const parent: Node | null = cur.parentNode;
      if (isShadowRootNode(parent)) {
        cur = parent.host;
      } else {
        cur = parent;
      }
    }
    return false;
  };

  const isNodeMaskedText = (node: Node | null): boolean => {
    let cur: Node | null = node;
    while (cur) {
      if (isElementNode(cur)) {
        if (
          hasClassName(cur, maskTextClass) ||
          matchesSelectorSafe(cur, options.maskTextSelector)
        ) {
          return true;
        }
      }
      const parent: Node | null = cur.parentNode;
      if (isShadowRootNode(parent)) {
        cur = parent.host;
      } else {
        cur = parent;
      }
    }
    return false;
  };

  const isInputIgnored = (el: Element): boolean => {
    return hasClassName(el, ignoreClass) || matchesSelectorSafe(el, options.ignoreSelector);
  };

  const shouldMaskInputControl = (el: Element, tagName: string, inputType: string): boolean => {
    if (maskAllInputs || isNodeMaskedText(el)) return true;
    const optsMap = maskInputOptions as Record<string, boolean | undefined>;
    if (optsMap[tagName]) return true;
    if (tagName === 'input' && inputType && optsMap[inputType]) return true;
    return false;
  };

  const applyMaskText = (value: string, parent: Node | null): string => {
    if (maskTextFn) {
      try {
        const el = isElementNode(parent) ? (parent as unknown as HTMLElement) : null;
        return maskTextFn(value, el);
      } catch {
        return value.replace(/[\S]/g, '*');
      }
    }
    return value.replace(/[\S]/g, '*');
  };

  const applyMaskInput = (value: string, el: Element): string => {
    if (maskInputFn) {
      try {
        return maskInputFn(value, el as unknown as HTMLElement);
      } catch {
        return maskString(value);
      }
    }
    return maskString(value);
  };

  const shouldSlimExclude = (el: Element, tagName: string): boolean => {
    if (slim.script && tagName === 'script') return true;
    if (slim.script && tagName === 'link') {
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      const asAttr = (el.getAttribute('as') || '').toLowerCase();
      if (rel === 'modulepreload' || (rel === 'preload' && asAttr === 'script')) return true;
    }
    if (slim.headFavicon && tagName === 'link') {
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      if (rel === 'icon' || rel === 'shortcut icon' || rel === 'apple-touch-icon') return true;
    }
    if (tagName === 'meta') {
      const name = (el.getAttribute('name') || '').toLowerCase();
      const prop = (el.getAttribute('property') || '').toLowerCase();
      if (slim.headMetaHttpEquiv && el.hasAttribute('http-equiv')) return true;
      if (slim.headMetaRobots && (name === 'robots' || name === 'googlebot')) return true;
      if (slim.headMetaSocial && (/^(og|twitter|fb):/.test(prop) || /^(og|twitter):/.test(name))) {
        return true;
      }
    }
    return false;
  };

  const registerNode = (node: Node, meta: SerializedNode): void => {
    idToNode.set(meta.id, node);
    nodeToId.set(node, meta.id);
    nodeToMeta.set(node, meta);
  };

  const unregisterSubtree = (node: Node): void => {
    const id = nodeToId.get(node);
    if (id !== undefined) {
      idToNode.delete(id);
      nodeToId.delete(node);
      nodeToMeta.delete(node);
    }
    const sr = getOpenShadowRoot(node);
    if (sr) {
      unobserveShadowRoot(sr);
      for (let i = 0; i < sr.childNodes.length; i++) {
        const child = sr.childNodes[i];
        if (child) unregisterSubtree(child);
      }
    }
    if (node.childNodes && node.childNodes.length > 0) {
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i];
        if (child) unregisterSubtree(child);
      }
    }
  };

  const resetMirror = () => {
    idToNode.clear();
    nodeToId = new WeakMap();
    nodeToMeta = new WeakMap();
    nextId = 1;
    // Clear tracked link listeners
    for (const cleanup of linkLoadCleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
    linkLoadCleanups.clear();
  };

  const safeEmit = (event: RrwebEventLike, isCheckout?: boolean) => {
    if (stopped) return;
    try {
      options.emit(event, isCheckout);
    } catch (err) {
      reportError(err);
    }
  };

  const transformAttrValue = (
    tagName: string,
    attrName: string,
    value: string,
    baseUrl: string
  ): string => {
    const lowerAttr = attrName.toLowerCase();
    const urlAttrs = URL_ATTRIBUTES_BY_TAG[tagName];
    if (urlAttrs && urlAttrs.has(lowerAttr)) {
      return resolveUrlAgainstBase(value, baseUrl);
    }
    if (lowerAttr === 'srcset' && (tagName === 'img' || tagName === 'source') && value.trim()) {
      return value
        .split(',')
        .map((part) => {
          const trimmed = part.trim();
          if (!trimmed) return part;
          const [rawUrl, ...rest] = trimmed.split(/\s+/);
          const resolved = rawUrl ? resolveUrlAgainstBase(rawUrl, baseUrl) : rawUrl;
          return rest.length > 0 ? `${resolved} ${rest.join(' ')}` : resolved;
        })
        .join(', ');
    }
    if (lowerAttr === 'style' && value.includes('url(')) {
      return absolutifyCssUrls(value, baseUrl);
    }
    return value;
  };

  const watchDeferredLinkStylesheet = (
    linkEl: HTMLLinkElement,
    nodeId: number,
    ownerRoot: Document | ShadowRoot,
    baseUrl: string
  ) => {
    const onLoad = () => {
      cleanup();
      if (stopped || idToNode.get(nodeId) !== linkEl) return;
      const sheet = findLinkStylesheet(linkEl, ownerRoot);
      const cssText = extractStylesheetCssText(sheet, linkEl.href || baseUrl);
      if (!cssText) return;
      safeEmit({
        type: EVENT_TYPE_INCREMENTAL,
        timestamp: Date.now(),
        data: {
          source: INC_MUTATION,
          texts: [],
          removes: [],
          adds: [],
          attributes: [
            {
              id: nodeId,
              attributes: {
                _cssText: cssText,
              },
            },
          ],
        },
      });
    };
    const cleanup = () => {
      try {
        linkEl.removeEventListener('load', onLoad);
      } catch {
        // ignore
      }
      linkLoadCleanups.delete(cleanup);
    };
    try {
      linkEl.addEventListener('load', onLoad, { once: true });
      linkLoadCleanups.add(cleanup);
    } catch {
      // ignore
    }
  };

  interface SerializeCtx {
    ownerRoot: Document | ShadowRoot;
    baseUrl: string;
    inShadow: boolean;
    skipChildren: boolean;
    newlyAdded: boolean;
    cssCaptured?: boolean;
    discoveredShadows: Array<{ host: Element; shadowRoot: ShadowRoot; baseUrl: string }>;
  }

  const serializeSingleNode = (
    node: Node,
    ctx: SerializeCtx
  ): { serialized: SerializedNode; skipSubtree: boolean; cssCaptured: boolean } | null => {
    const existingId = nodeToId.get(node);
    const id = existingId ?? nextId++;

    switch (node.nodeType) {
      case 9: {
        // Document
        const doc = node as Document;
        const serialized: SerializedNode = {
          type: NODE_TYPE_DOCUMENT,
          id,
          childNodes: [],
          compatMode: doc.compatMode,
        };
        registerNode(node, serialized);
        return { serialized, skipSubtree: false, cssCaptured: false };
      }
      case 10: {
        // DocumentType
        const dt = node as DocumentType;
        const serialized: SerializedNode = {
          type: NODE_TYPE_DOCTYPE,
          id,
          name: dt.name || 'html',
          publicId: dt.publicId || '',
          systemId: dt.systemId || '',
        };
        registerNode(node, serialized);
        return { serialized, skipSubtree: true, cssCaptured: false };
      }
      case 8: {
        // Comment
        if (slim.comment) return null;
        const serialized: SerializedNode = {
          type: NODE_TYPE_COMMENT,
          id,
          textContent: node.textContent || '',
        };
        registerNode(node, serialized);
        return { serialized, skipSubtree: true, cssCaptured: false };
      }
      case 4: {
        // CDATA
        const serialized: SerializedNode = {
          type: NODE_TYPE_CDATA,
          id,
          textContent: '',
        };
        registerNode(node, serialized);
        return { serialized, skipSubtree: true, cssCaptured: false };
      }
      case 3: {
        // Text
        const parent = node.parentNode;
        const parentTag = isElementNode(parent) ? parent.tagName.toLowerCase() : '';
        if (parentTag === 'script') {
          const serialized: SerializedNode = {
            type: NODE_TYPE_TEXT,
            id,
            textContent: 'SCRIPT_PLACEHOLDER',
          };
          registerNode(node, serialized);
          return { serialized, skipSubtree: true, cssCaptured: false };
        }
        let text = ctx.cssCaptured ? '' : node.textContent || '';
        if (!ctx.cssCaptured && parentTag === 'style' && text) {
          text = absolutifyCssUrls(text, ctx.baseUrl);
        } else if (parentTag !== 'style' && text && isNodeMaskedText(parent)) {
          text = applyMaskText(text, parent);
        }
        const serialized: SerializedNode = {
          type: NODE_TYPE_TEXT,
          id,
          textContent: text,
        };
        if (isShadowRootNode(parent)) {
          serialized.isShadow = true;
        }
        registerNode(node, serialized);
        return { serialized, skipSubtree: true, cssCaptured: false };
      }
      case 1: {
        // Element
        const el = node as Element;
        const tagName = (el.tagName || 'div').toLowerCase();
        if (shouldSlimExclude(el, tagName)) return null;

        const blocked = isNodeBlocked(el, false);
        let attributes: Record<string, string | number | true | null> = {};
        let cssCaptured = false;

        if (blocked) {
          let width = 0;
          let height = 0;
          try {
            const rect = el.getBoundingClientRect();
            width = rect.width;
            height = rect.height;
          } catch {
            // ignore
          }
          const cls = el.getAttribute('class');
          if (cls) attributes.class = cls;
          attributes.rr_width = `${width}px`;
          attributes.rr_height = `${height}px`;
        } else {
          for (let i = 0; i < el.attributes.length; i++) {
            const attr = el.attributes[i];
            if (!attr) continue;
            const lowerName = attr.name.toLowerCase();
            if (lowerName === 'value' && (tagName === 'input' || tagName === 'textarea')) {
              continue; // Handled below with live .value & masking
            }
            attributes[attr.name] = transformAttrValue(tagName, attr.name, attr.value, ctx.baseUrl);
          }

          // Inline <link rel="stylesheet"> (including inside ShadowRoot!)
          const shouldInlineLink =
            tagName === 'link' &&
            inlineStylesheet &&
            (!ctx.inShadow || inlineShadowStylesheets);
          if (shouldInlineLink) {
            const rel = (el.getAttribute('rel') || '').toLowerCase();
            if (rel === 'stylesheet') {
              const linkEl = el as HTMLLinkElement;
              const sheet = findLinkStylesheet(linkEl, ctx.ownerRoot);
              const cssText = extractStylesheetCssText(sheet, linkEl.href || ctx.baseUrl);
              if (cssText && cssText.length > 0) {
                delete attributes.rel;
                delete attributes.href;
                attributes._cssText = cssText;
              } else if (!sheet) {
                watchDeferredLinkStylesheet(linkEl, id, ctx.ownerRoot, ctx.baseUrl);
              }
            }
          }

          // Inline <style> via CSSOM sheet (captures CSS-in-JS / insertRule) or raw textContent
          if (tagName === 'style' && inlineStylesheet && el.childNodes.length <= 1) {
            const styleEl = el as HTMLStyleElement;
            const sheetCss = extractStylesheetCssText(styleEl.sheet, ctx.baseUrl);
            if (sheetCss && sheetCss.length > 0) {
              attributes._cssText = sheetCss;
              cssCaptured = true;
            }
          }

          // Form values & privacy masking
          if (tagName === 'input' || tagName === 'textarea' || tagName === 'select') {
            const formEl = el as HTMLInputElement;
            const inputType = (el.getAttribute('type') || 'text').toLowerCase();
            const isCheckable = inputType === 'radio' || inputType === 'checkbox';
            if (isCheckable) {
              if (formEl.checked) attributes.checked = true;
              else delete attributes.checked;
            } else if (inputType !== 'submit' && inputType !== 'button') {
              const val = formEl.value ?? '';
              if (val) {
                const shouldMask = shouldMaskInputControl(el, tagName, inputType);
                attributes.value = shouldMask ? applyMaskInput(val, el) : val;
              }
            }
          }

          if (tagName === 'option') {
            const optEl = el as HTMLOptionElement;
            const maskSelect = maskAllInputs || Boolean(maskInputOptions.select) || isNodeMaskedText(el);
            if (optEl.selected && !maskSelect) attributes.selected = true;
            else delete attributes.selected;
          }

          if (tagName === 'iframe') {
            delete attributes.src;
          }

          // Capture scroll position during FullSnapshot
          if (!ctx.newlyAdded) {
            const htmlEl = el as HTMLElement;
            if (htmlEl.scrollLeft) attributes.rr_scrollLeft = htmlEl.scrollLeft;
            if (htmlEl.scrollTop) attributes.rr_scrollTop = htmlEl.scrollTop;
          }
        }

        const sr = blocked ? null : getOpenShadowRoot(el);
        let isCustom: true | undefined;
        try {
          if (
            tagName.includes('-') &&
            (Boolean(sr) || Boolean(hostWindow.customElements?.get(tagName)))
          ) {
            isCustom = true;
          }
        } catch {
          if (tagName.includes('-') && sr) isCustom = true;
        }

        const serialized: SerializedNode = {
          type: NODE_TYPE_ELEMENT,
          id,
          tagName,
          attributes,
          childNodes: [],
          ...(el.namespaceURI === SVG_NS ? { isSVG: true } : {}),
          ...(isCustom ? { isCustom: true } : {}),
          ...(sr ? { isShadowHost: true } : {}),
          ...(isShadowRootNode(el.parentNode) ? { isShadow: true } : {}),
        };

        registerNode(node, serialized);

        if (sr) {
          ctx.discoveredShadows.push({
            host: el,
            shadowRoot: sr,
            baseUrl: resolveShadowBaseUrl(el, sr),
          });
        }

        const skipTextareaChildren = tagName === 'textarea' && attributes.value !== undefined;
        return {
          serialized,
          skipSubtree: blocked || skipTextareaChildren || tagName === 'iframe',
          cssCaptured,
        };
      }
      default:
        return null;
    }
  };

  /**
   * Serializes a full tree (for FullSnapshot where children ARE nested inside `node.childNodes`).
   */
  const serializeTree = (node: Node, ctx: SerializeCtx): SerializedNode | null => {
    const res = serializeSingleNode(node, ctx);
    if (!res) return null;
    const { serialized, skipSubtree, cssCaptured } = res;
    if (skipSubtree || ctx.skipChildren) return serialized;

    const childCtx: SerializeCtx = {
      ...ctx,
      cssCaptured,
    };

    if (node.childNodes && node.childNodes.length > 0) {
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i];
        if (!child) continue;
        const sChild = serializeTree(child, childCtx);
        if (sChild) serialized.childNodes!.push(sChild);
      }
    }

    const sr = getOpenShadowRoot(node);
    if (sr && isElementNode(node)) {
      const shadowBase = resolveShadowBaseUrl(node, sr);
      const shadowCtx: SerializeCtx = {
        ...ctx,
        ownerRoot: sr,
        baseUrl: shadowBase,
        inShadow: true,
        cssCaptured: false,
      };
      for (let i = 0; i < sr.childNodes.length; i++) {
        const sChildNode = sr.childNodes[i];
        if (!sChildNode) continue;
        const sChild = serializeTree(sChildNode, shadowCtx);
        if (sChild) {
          sChild.isShadow = true;
          serialized.childNodes!.push(sChild);
        }
      }
    }

    return serialized;
  };

  /**
   * Flattens a newly added node & its subtree into `adds` entries compatible with rrweb Replayer
   * (`applyMutation` passes `skipChild: true`, so every descendant must be emitted separately!).
   */
  const collectFlattenedAdds = (
    node: Node,
    parentId: number,
    nextSiblingId: number | null,
    isDirectShadowChild: boolean,
    ctx: SerializeCtx,
    adds: Array<{ parentId: number; nextId: number | null; node: SerializedNode }>
  ) => {
    const res = serializeSingleNode(node, { ...ctx, skipChildren: true, newlyAdded: true });
    if (!res) return;
    const { serialized, skipSubtree, cssCaptured } = res;
    if (isDirectShadowChild) {
      serialized.isShadow = true;
    }
    adds.push({
      parentId,
      nextId: nextSiblingId,
      node: serialized,
    });

    if (skipSubtree) return;

    const childCtx: SerializeCtx = {
      ...ctx,
      cssCaptured,
    };

    if (node.childNodes && node.childNodes.length > 0) {
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i];
        if (!child) continue;
        collectFlattenedAdds(child, serialized.id, null, false, childCtx, adds);
      }
    }

    const sr = getOpenShadowRoot(node);
    if (sr && isElementNode(node)) {
      const shadowBase = resolveShadowBaseUrl(node, sr);
      const shadowCtx: SerializeCtx = {
        ...ctx,
        ownerRoot: sr,
        baseUrl: shadowBase,
        inShadow: true,
        cssCaptured: false,
      };
      for (let i = 0; i < sr.childNodes.length; i++) {
        const sChild = sr.childNodes[i];
        if (!sChild) continue;
        collectFlattenedAdds(sChild, serialized.id, null, true, shadowCtx, adds);
      }
    }
  };

  const emitAdoptedStyleSheetsFor = (
    targetRoot: Document | ShadowRoot,
    targetId: number,
    baseUrl: string
  ) => {
    try {
      const adopted = (targetRoot as Document & { adoptedStyleSheets?: CSSStyleSheet[] })
        .adoptedStyleSheets;
      if (!adopted || adopted.length === 0) return;

      const styles: Array<{ styleId: number; rules: Array<{ rule: string; index?: number }> }> = [];
      const styleIds: number[] = [];

      for (const sheet of adopted) {
        const cssText = extractStylesheetCssText(sheet, baseUrl);
        if (cssText === null) continue;
        const styleId = nextStyleId++;
        styleIds.push(styleId);
        const rules: Array<{ rule: string; index?: number }> = [];
        try {
          for (let i = 0; i < sheet.cssRules.length; i++) {
            const r = sheet.cssRules[i];
            if (r?.cssText) {
              rules.push({
                rule: absolutifyCssUrls(r.cssText, sheet.href || baseUrl),
                index: i,
              });
            }
          }
        } catch {
          // ignore
        }
        styles.push({ styleId, rules });
      }

      if (styleIds.length > 0) {
        safeEmit({
          type: EVENT_TYPE_INCREMENTAL,
          timestamp: Date.now(),
          data: {
            source: INC_ADOPTED_STYLESHEET,
            id: targetId,
            styles,
            styleIds,
          },
        });
      }
    } catch {
      // ignore
    }
  };

  const emitScrollForTarget = (target: Node | null) => {
    if (stopped || !target) return;
    if (isNodeBlocked(target, true)) return;
    const isDoc = target === hostDocument || target === hostDocument.documentElement || target === hostDocument.body;
    const node = isDoc ? hostDocument : target;
    const id = nodeToId.get(node);
    if (id === undefined) return;

    const existingTimer = scrollTimers.get(id);
    if (existingTimer) return;

    const timer = setTimeout(() => {
      scrollTimers.delete(id);
      if (stopped) return;
      let x = 0;
      let y = 0;
      try {
        if (node === hostDocument) {
          const offset = getScrollOffset();
          x = offset.left;
          y = offset.top;
        } else if (isElementNode(node)) {
          x = (node as HTMLElement).scrollLeft || 0;
          y = (node as HTMLElement).scrollTop || 0;
        }
      } catch {
        return;
      }
      safeEmit({
        type: EVENT_TYPE_INCREMENTAL,
        timestamp: Date.now(),
        data: {
          source: INC_SCROLL,
          id,
          x,
          y,
        },
      });
    }, 150);

    scrollTimers.set(id, timer);
  };

  const emitInputForEvent = (ev: Event) => {
    if (stopped) return;
    const target = getEventTargetCrossRealm(ev);
    if (!isElementNode(target)) return;
    const tag = target.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return;
    if (isNodeBlocked(target, true) || isInputIgnored(target)) return;
    const id = nodeToId.get(target);
    if (id === undefined) return;

    const el = target as HTMLInputElement;
    const inputType = (el.getAttribute('type') || 'text').toLowerCase();
    const isCheckable = inputType === 'checkbox' || inputType === 'radio';
    const rawVal = el.value ?? '';
    const shouldMask =
      !isCheckable && shouldMaskInputControl(target, tag, inputType);
    const text = shouldMask ? applyMaskInput(rawVal, target) : rawVal;

    safeEmit({
      type: EVENT_TYPE_INCREMENTAL,
      timestamp: Date.now(),
      data: {
        source: INC_INPUT,
        id,
        text,
        isChecked: Boolean(el.checked),
        userTriggered: true,
      },
    });
  };

  const processMutations = (
    records: MutationRecord[],
    ownerRoot: Document | ShadowRoot,
    baseUrl: string,
    inShadow: boolean
  ) => {
    if (stopped || records.length === 0) return;

    try {
      const removes: Array<{ parentId: number; id: number; isShadow?: true }> = [];
      const adds: Array<{ parentId: number; nextId: number | null; node: SerializedNode }> = [];
      const texts: Array<{ id: number; value: string | null }> = [];
      const attrMap = new Map<number, Record<string, string | null>>();

      const removedSet = new Set<Node>();
      const addedCandidates = new Set<Node>();
      const newlyDiscoveredShadows: Array<{ host: Element; shadowRoot: ShadowRoot; baseUrl: string }> =
        [];

      const resolveParentInfo = (
        target: Node
      ): { parentId: number; isDirectShadow: boolean } | null => {
        if (isShadowRootNode(target)) {
          const hostId = nodeToId.get(target.host);
          return hostId !== undefined ? { parentId: hostId, isDirectShadow: true } : null;
        }
        const pid = nodeToId.get(target);
        return pid !== undefined ? { parentId: pid, isDirectShadow: false } : null;
      };

      // Pass 1: Collect childList removals and additions
      for (const rec of records) {
        if (rec.type === 'childList') {
          const parentInfo = resolveParentInfo(rec.target);
          if (parentInfo && !isNodeBlocked(rec.target, true)) {
            for (let i = 0; i < rec.removedNodes.length; i++) {
              const removed = rec.removedNodes[i];
              if (!removed) continue;
              const rid = nodeToId.get(removed);
              if (rid !== undefined && !removedSet.has(removed)) {
                removedSet.add(removed);
                removes.push({
                  parentId: parentInfo.parentId,
                  id: rid,
                  ...(parentInfo.isDirectShadow ? { isShadow: true } : {}),
                });
              }
            }
            for (let i = 0; i < rec.addedNodes.length; i++) {
              const added = rec.addedNodes[i];
              if (added) addedCandidates.add(added);
            }
          }
        }
      }

      // Unregister all removed subtrees BEFORE re-serializing added nodes (handles DOM moves cleanly!)
      for (const removed of removedSet) {
        unregisterSubtree(removed);
      }

      // Pass 2: Filter added nodes to connected roots whose ancestors aren't also in addedCandidates
      const rootAddedByParent = new Map<Node, Node[]>();
      for (const added of addedCandidates) {
        if (!added.isConnected) continue;
        if (nodeToId.has(added)) continue;
        let ancestor: Node | null = added.parentNode;
        let coveredByAncestor = false;
        while (ancestor) {
          if (addedCandidates.has(ancestor)) {
            coveredByAncestor = true;
            break;
          }
          ancestor = isShadowRootNode(ancestor) ? ancestor.host : ancestor.parentNode;
        }
        if (coveredByAncestor) continue;
        const parent = added.parentNode;
        if (!parent || isNodeBlocked(parent, true)) continue;
        const list = rootAddedByParent.get(parent) ?? [];
        list.push(added);
        rootAddedByParent.set(parent, list);
      }

      // Serialize top-level added nodes per parent in reverse DOM order so nextSibling IDs exist!
      for (const [parent, nodes] of rootAddedByParent.entries()) {
        const parentInfo = resolveParentInfo(parent);
        if (!parentInfo) continue;

        // Sort by actual DOM child index descending (right-to-left)
        const siblings = Array.from(parent.childNodes);
        const indexOf = new Map<Node, number>();
        siblings.forEach((s, idx) => indexOf.set(s, idx));
        nodes.sort((a, b) => (indexOf.get(b) ?? -1) - (indexOf.get(a) ?? -1));

        for (const addedNode of nodes) {
          // Find next already-serialized sibling
          let nextId: number | null = null;
          let sib: Node | null = addedNode.nextSibling;
          while (sib) {
            const sibId = nodeToId.get(sib);
            if (sibId !== undefined) {
              nextId = sibId;
              break;
            }
            sib = sib.nextSibling;
          }

          collectFlattenedAdds(
            addedNode,
            parentInfo.parentId,
            nextId,
            parentInfo.isDirectShadow,
            {
              ownerRoot,
              baseUrl,
              inShadow,
              skipChildren: true,
              newlyAdded: true,
              discoveredShadows: newlyDiscoveredShadows,
            },
            adds
          );
        }
      }

      // Pass 3: CharacterData and Attributes mutations on still-tracked nodes
      const seenTextIds = new Set<number>();
      for (const rec of records) {
        if (rec.type === 'characterData') {
          const target = rec.target;
          const id = nodeToId.get(target);
          if (id === undefined || seenTextIds.has(id)) continue;
          if (isNodeBlocked(target, true)) continue;
          seenTextIds.add(id);
          const parent = target.parentNode;
          const parentTag = isElementNode(parent) ? parent.tagName.toLowerCase() : '';
          let value = target.textContent ?? '';
          if (parentTag === 'style') {
            value = absolutifyCssUrls(value, baseUrl);
          } else if (parentTag === 'script') {
            value = 'SCRIPT_PLACEHOLDER';
          } else if (value && isNodeMaskedText(parent)) {
            value = applyMaskText(value, parent);
          }
          texts.push({ id, value });
        } else if (rec.type === 'attributes' && rec.attributeName && isElementNode(rec.target)) {
          const target = rec.target;
          const id = nodeToId.get(target);
          if (id === undefined || isNodeBlocked(target, true)) continue;
          const attrName = rec.attributeName;
          const tag = target.tagName.toLowerCase();
          if (tag === 'iframe' && attrName.toLowerCase() === 'src') continue;
          const rawVal = target.getAttribute(attrName);
          const transformed =
            rawVal === null ? null : transformAttrValue(tag, attrName, rawVal, baseUrl);
          const existing = attrMap.get(id) ?? {};
          existing[attrName] = transformed;
          attrMap.set(id, existing);
        }
      }

      const attributes = Array.from(attrMap.entries()).map(([id, attrs]) => ({
        id,
        attributes: attrs,
      }));

      // Attach observers to any newly discovered ShadowRoots
      for (const entry of newlyDiscoveredShadows) {
        observeShadowRoot(entry.shadowRoot, entry.host, entry.baseUrl);
      }

      if (removes.length || adds.length || texts.length || attributes.length) {
        safeEmit({
          type: EVENT_TYPE_INCREMENTAL,
          timestamp: Date.now(),
          data: {
            source: INC_MUTATION,
            texts,
            attributes,
            removes,
            adds,
          },
        });
      }

      // Emit adoptedStyleSheets for any newly added ShadowRoots
      for (const entry of newlyDiscoveredShadows) {
        const hostId = nodeToId.get(entry.host);
        if (hostId !== undefined) {
          emitAdoptedStyleSheetsFor(entry.shadowRoot, hostId, entry.baseUrl);
        }
      }
    } catch (err) {
      reportError(err);
    }
  };

  const getMutationObserverCtor = (): typeof MutationObserver | null => {
    const winCtor = (hostWindow as Window & { MutationObserver?: typeof MutationObserver })
      .MutationObserver;
    if (typeof winCtor === 'function') return winCtor;
    if (typeof MutationObserver === 'function') return MutationObserver;
    return null;
  };

  const observeShadowRoot = (sr: ShadowRoot, _hostEl: Element, baseUrl: string) => {
    if (stopped || shadowCleanups.has(sr)) return;
    const cleanups: Array<() => void> = [];
    shadowCleanups.set(sr, cleanups);

    const MOCtor = getMutationObserverCtor();
    if (MOCtor) {
      try {
        const mo = new MOCtor((records) => processMutations(records, sr, baseUrl, true));
        mo.observe(sr, {
          attributes: true,
          attributeOldValue: true,
          characterData: true,
          characterDataOldValue: true,
          childList: true,
          subtree: true,
        });
        cleanups.push(() => mo.disconnect());
      } catch (err) {
        reportError(err);
      }
    }

    // `scroll` does NOT cross ShadowRoot boundary -> must attach capture listener per ShadowRoot
    const onShadowScroll = (ev: Event) => {
      emitScrollForTarget(getEventTargetCrossRealm(ev));
    };
    try {
      sr.addEventListener('scroll', onShadowScroll, { capture: true, passive: true });
      cleanups.push(() => sr.removeEventListener('scroll', onShadowScroll, true));
    } catch {
      // ignore
    }

    // `change` is NOT composed -> must attach capture listener per ShadowRoot
    const onShadowChange = (ev: Event) => emitInputForEvent(ev);
    try {
      sr.addEventListener('change', onShadowChange, true);
      cleanups.push(() => sr.removeEventListener('change', onShadowChange, true));
    } catch {
      // ignore
    }
  };

  const unobserveShadowRoot = (sr: ShadowRoot) => {
    const cleanups = shadowCleanups.get(sr);
    if (!cleanups) return;
    shadowCleanups.delete(sr);
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };

  const unobserveAllShadowRoots = () => {
    for (const sr of Array.from(shadowCleanups.keys())) {
      unobserveShadowRoot(sr);
    }
  };

  const takeFullSnapshot = (isCheckout = false) => {
    if (stopped) return;
    try {
      resetMirror();
      const now = Date.now();
      const { width, height } = getViewportSize();
      const hostHref = getHostHref();

      safeEmit(
        {
          type: EVENT_TYPE_META,
          timestamp: now,
          data: {
            href: hostHref,
            width,
            height,
          },
        },
        isCheckout
      );

      const discoveredShadows: Array<{ host: Element; shadowRoot: ShadowRoot; baseUrl: string }> =
        [];
      const docTree = serializeTree(hostDocument, {
        ownerRoot: hostDocument,
        baseUrl: hostHref,
        inShadow: false,
        skipChildren: false,
        newlyAdded: false,
        discoveredShadows,
      });

      if (!docTree) return;

      safeEmit(
        {
          type: EVENT_TYPE_FULL_SNAPSHOT,
          timestamp: Date.now(),
          data: {
            node: docTree,
            initialOffset: getScrollOffset(),
          },
        },
        isCheckout
      );

      // Emit adopted stylesheets for host document and discovered ShadowRoots
      const docId = nodeToId.get(hostDocument);
      if (docId !== undefined) {
        emitAdoptedStyleSheetsFor(hostDocument, docId, hostHref);
      }

      // Sync ShadowRoot observers with currently mounted ShadowRoots
      const activeSet = new Set(discoveredShadows.map((d) => d.shadowRoot));
      for (const existingSr of Array.from(shadowCleanups.keys())) {
        if (!activeSet.has(existingSr)) {
          unobserveShadowRoot(existingSr);
        }
      }
      for (const entry of discoveredShadows) {
        observeShadowRoot(entry.shadowRoot, entry.host, entry.baseUrl);
        const hostId = nodeToId.get(entry.host);
        if (hostId !== undefined) {
          emitAdoptedStyleSheetsFor(entry.shadowRoot, hostId, entry.baseUrl);
        }
      }
    } catch (err) {
      reportError(err);
    }
  };

  // --- Attach host-level observers (all tracked in globalCleanups for zero-leak stop()) ---

  const addHostListener = (
    target: EventTarget,
    type: string,
    handler: EventListener,
    listenerOptions?: AddEventListenerOptions | boolean
  ) => {
    try {
      target.addEventListener(type, handler, listenerOptions);
      globalCleanups.push(() => {
        try {
          target.removeEventListener(type, handler, listenerOptions);
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  };

  // 1. Host Document MutationObserver
  const MOCtor = getMutationObserverCtor();
  if (MOCtor) {
    try {
      const hostMo = new MOCtor((records) =>
        processMutations(records, hostDocument, getHostHref(), false)
      );
      hostMo.observe(hostDocument, {
        attributes: true,
        attributeOldValue: true,
        characterData: true,
        characterDataOldValue: true,
        childList: true,
        subtree: true,
      });
      globalCleanups.push(() => hostMo.disconnect());
    } catch (err) {
      reportError(err);
    }
  }

  // 2. Mouse / Touch move (throttled 50ms, batched 500ms)
  let pendingPositions: Array<{ x: number; y: number; id: number; timeOffset: number }> = [];
  let pendingMoveSource = INC_MOUSE_MOVE;
  let moveBaseline = 0;
  let lastMoveSampleTs = 0;

  const flushMouseMoves = () => {
    if (mouseFlushTimer) {
      clearTimeout(mouseFlushTimer);
      mouseFlushTimer = null;
    }
    if (stopped || pendingPositions.length === 0) return;
    const now = Date.now();
    const offset = now - moveBaseline;
    const positions = pendingPositions.map((p) => ({
      x: p.x,
      y: p.y,
      id: p.id,
      timeOffset: p.timeOffset - offset,
    }));
    const source = pendingMoveSource;
    pendingPositions = [];
    moveBaseline = 0;
    safeEmit({
      type: EVENT_TYPE_INCREMENTAL,
      timestamp: now,
      data: {
        source,
        positions,
      },
    });
  };

  const onPointerMove = (ev: Event) => {
    if (stopped) return;
    const now = Date.now();
    if (now - lastMoveSampleTs < 50) return;
    lastMoveSampleTs = now;

    const target = getEventTargetCrossRealm(ev);
    const id = target ? (nodeToId.get(target) ?? -1) : -1;
    let clientX = 0;
    let clientY = 0;
    let source = INC_MOUSE_MOVE;

    if ('changedTouches' in ev && (ev as TouchEvent).changedTouches?.length) {
      const touch = (ev as TouchEvent).changedTouches[0];
      clientX = touch?.clientX ?? 0;
      clientY = touch?.clientY ?? 0;
      source = INC_TOUCH_MOVE;
    } else {
      const me = ev as MouseEvent;
      clientX = me.clientX ?? 0;
      clientY = me.clientY ?? 0;
      source = ev.type === 'drag' ? INC_DRAG : INC_MOUSE_MOVE;
    }

    if (pendingPositions.length > 0 && pendingMoveSource !== source) {
      flushMouseMoves();
    }
    if (!moveBaseline) moveBaseline = now;
    pendingMoveSource = source;
    pendingPositions.push({
      x: clientX,
      y: clientY,
      id,
      timeOffset: now - moveBaseline,
    });

    if (!mouseFlushTimer) {
      mouseFlushTimer = setTimeout(flushMouseMoves, 500);
    }
  };

  addHostListener(hostDocument, 'mousemove', onPointerMove, { capture: true, passive: true });
  addHostListener(hostDocument, 'touchmove', onPointerMove, { capture: true, passive: true });
  addHostListener(hostDocument, 'drag', onPointerMove, { capture: true, passive: true });

  // 3. Mouse / Focus / Touch interactions (composedPath pierces ShadowRoot!)
  for (const [eventName, interactionType] of Object.entries(MOUSE_INTERACTION_MAP)) {
    const handler = (ev: Event) => {
      if (stopped) return;
      const target = getEventTargetCrossRealm(ev);
      if (!target || isNodeBlocked(target, true)) return;
      const id = nodeToId.get(target);
      if (id === undefined) return;

      const data: Record<string, unknown> = {
        source: INC_MOUSE_INTERACTION,
        type: interactionType,
        id,
      };
      if (eventName !== 'focus' && eventName !== 'blur') {
        if ('changedTouches' in ev && (ev as TouchEvent).changedTouches?.length) {
          const touch = (ev as TouchEvent).changedTouches[0];
          data.x = touch?.clientX ?? 0;
          data.y = touch?.clientY ?? 0;
        } else {
          const me = ev as MouseEvent;
          if (typeof me.clientX === 'number') data.x = me.clientX;
          if (typeof me.clientY === 'number') data.y = me.clientY;
        }
      }
      safeEmit({
        type: EVENT_TYPE_INCREMENTAL,
        timestamp: Date.now(),
        data,
      });
    };
    addHostListener(hostDocument, eventName, handler, { capture: true, passive: true });
  }

  // 4. Host document scroll (capture)
  addHostListener(
    hostDocument,
    'scroll',
    (ev) => emitScrollForTarget(getEventTargetCrossRealm(ev)),
    { capture: true, passive: true }
  );

  // 5. Host input + change (capture)
  addHostListener(hostDocument, 'input', emitInputForEvent, true);
  addHostListener(hostDocument, 'change', emitInputForEvent, true);

  // 6. Host viewport resize (throttled 200ms)
  addHostListener(
    hostWindow,
    'resize',
    () => {
      if (stopped || resizeTimer) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (stopped) return;
        const { width, height } = getViewportSize();
        safeEmit({
          type: EVENT_TYPE_INCREMENTAL,
          timestamp: Date.now(),
          data: {
            source: INC_VIEWPORT_RESIZE,
            width,
            height,
          },
        });
      }, 200);
    },
    { passive: true }
  );

  // Emit initial Meta + FullSnapshot
  takeFullSnapshot(false);

  // Periodic checkout snapshot
  if (options.checkoutEveryNms && options.checkoutEveryNms > 0) {
    checkoutTimer = setInterval(() => {
      if (!stopped) takeFullSnapshot(true);
    }, options.checkoutEveryNms);
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;

    if (checkoutTimer) {
      clearInterval(checkoutTimer);
      checkoutTimer = null;
    }
    if (mouseFlushTimer) {
      clearTimeout(mouseFlushTimer);
      mouseFlushTimer = null;
    }
    if (resizeTimer) {
      clearTimeout(resizeTimer);
      resizeTimer = null;
    }
    for (const timer of scrollTimers.values()) {
      clearTimeout(timer);
    }
    scrollTimers.clear();
    pendingPositions = [];

    unobserveAllShadowRoots();
    for (const cleanup of globalCleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
    globalCleanups.length = 0;
    resetMirror();
  };

  return {
    stop,
    takeFullSnapshot,
  };
}
