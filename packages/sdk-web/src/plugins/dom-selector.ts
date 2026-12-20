const HASHY_CLASS_RE = /^(?:[a-z]+-[0-9a-f]{5,}|_[A-Za-z0-9_-]{8,}|css-[a-z0-9]+|sc-[a-zA-Z0-9]+)$/;

function isStableClassName(cls: string): boolean {
  if (!cls || cls.length > 28) return false;
  if (/^\d/.test(cls)) return false;
  if (/[\[\]:/()]/.test(cls)) return false; // Tailwind arbitrary / variant utility classes
  if (HASHY_CLASS_RE.test(cls)) return false;
  return true;
}

function segmentForElement(el: Element): string {
  const tag = (el.tagName || 'el').toLowerCase();
  const testId = el.getAttribute('data-testid') || el.getAttribute('data-pt-id');
  if (testId) {
    const clean = testId.trim().replace(/["\\\r\n]/g, '').slice(0, 48);
    if (clean) return `${tag}[data-testid="${clean}"]`;
  }
  if (el.id && el.id.length <= 40 && !/^\d/.test(el.id)) {
    const safeId = el.id.replace(/[^a-zA-Z0-9_-]/g, '');
    if (safeId) return `${tag}#${safeId}`;
  }
  const classList = typeof el.className === 'string' ? el.className.trim().split(/\s+/) : [];
  const stable = classList.filter(isStableClassName).slice(0, 2);
  return stable.length > 0 ? `${tag}.${stable.join('.')}` : tag;
}

/**
 * Builds a privacy-safe CSS-like selector for an element without ever reading textContent or values.
 */
export function buildSanitizedSelector(el: Element | null | undefined, maxDepth = 3): string {
  if (!el || typeof el.tagName !== 'string') return '';
  const parts: string[] = [];
  let cur: Element | null = el;
  let depth = 0;

  while (cur && depth < maxDepth) {
    const tag = (cur.tagName || '').toLowerCase();
    if (!tag || tag === 'html' || tag === 'body') break;
    const seg = segmentForElement(cur);
    parts.unshift(seg);
    // Stop early if segment already uniquely identifies element via id or data-testid
    if (seg.includes('#') || seg.includes('data-testid=')) break;
    cur = cur.parentElement;
    depth++;
  }

  return parts.join(' > ').slice(0, 160);
}

export function getElementTagName(el: Element | null | undefined): string {
  if (!el || typeof el.tagName !== 'string') return 'unknown';
  return el.tagName.toLowerCase().slice(0, 32);
}
