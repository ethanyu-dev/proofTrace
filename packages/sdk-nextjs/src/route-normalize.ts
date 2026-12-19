import { deriveDefaultModuleFromPath, type ModuleResolution } from '@prooftrace/protocol';

export type NextRouteParams = Record<string, string | string[] | undefined> | null | undefined;

function safeDecode(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * Normalizes a concrete Next.js pathname using active `useParams()` values into a stable
 * bracket-parameterized route template (e.g. `/blog/ai-launch` + `{ slug: 'ai-launch' }`
 * -> `/blog/[slug]`, catch-all `['docs', 'sdk']` -> `/[...slug]`).
 */
export function normalizeNextRoutePath(pathname: string, params?: NextRouteParams): string {
  const cleanPath = (pathname || '/').trim() || '/';
  if (!params || Object.keys(params).length === 0) {
    return cleanPath;
  }

  const rawSegments = cleanPath.split('/').filter(Boolean);
  if (rawSegments.length === 0) return '/';

  const decodedSegments = rawSegments.map(safeDecode);
  const output: string[] = [...rawSegments];
  const consumed = new Set<number>();

  // 1. Handle multi-segment catch-all params (`string[]`) first (right-to-left avoids matching static parent prefix)
  for (const [key, value] of Object.entries(params)) {
    if (!Array.isArray(value) || value.length === 0) continue;
    const decodedValues = value.map(safeDecode);
    for (let i = decodedSegments.length - decodedValues.length; i >= 0; i--) {
      let match = true;
      for (let j = 0; j < decodedValues.length; j++) {
        if (consumed.has(i + j) || decodedSegments[i + j] !== decodedValues[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        output[i] = `[...${key}]`;
        consumed.add(i);
        for (let j = 1; j < decodedValues.length; j++) {
          output[i + j] = '';
          consumed.add(i + j);
        }
        break;
      }
    }
  }

  // 2. Handle single-segment dynamic params (`string`) right-to-left so `/blog/blog` + { slug: 'blog' } -> `/blog/[slug]`
  for (const [key, value] of Object.entries(params)) {
    if (typeof value !== 'string' || !value) continue;
    const decodedValue = safeDecode(value);
    for (let i = decodedSegments.length - 1; i >= 0; i--) {
      if (consumed.has(i)) continue;
      if (decodedSegments[i] === decodedValue || rawSegments[i] === value) {
        output[i] = `[${key}]`;
        consumed.add(i);
        break;
      }
    }
  }

  const normalized = `/${output.filter(Boolean).join('/')}`;
  return normalized || '/';
}

export function resolveNextModule(pathname: string, params?: NextRouteParams): ModuleResolution {
  const normalizedPath = normalizeNextRoutePath(pathname, params);
  return deriveDefaultModuleFromPath(normalizedPath);
}
