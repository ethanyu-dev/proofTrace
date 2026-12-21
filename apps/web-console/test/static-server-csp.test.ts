import { describe, expect, it } from 'vitest';
// @ts-expect-error -- self-contained ESM deployment script without .d.ts
import {
  buildContentSecurityPolicy,
  buildSecurityHeaders,
  parseCspOriginSources,
} from '../../../deploy/docker/static-server.mjs';

describe('web-console static-server CSP policy', () => {
  it('defaults to Option 2: relaxes style-src/font-src to https: while keeping script/frame/base/form strictly locked down', () => {
    const headers = buildSecurityHeaders({ NODE_ENV: 'production' });
    const csp = headers['Content-Security-Policy'] as string;

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https:");
    expect(csp).toContain("font-src 'self' https: data:");
    expect(csp).toContain("img-src 'self' data: https:");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('SAMEORIGIN');
  });

  it('supports optional operator CSP_TRUSTED_STYLE_ORIGINS lockdown and rejects injection / wildcard tokens', () => {
    const warnings: Array<{ msg: string; fields: unknown }> = [];
    const csp = buildContentSecurityPolicy(
      {
        NODE_ENV: 'production',
        CSP_TRUSTED_STYLE_ORIGINS:
          "https://www.example.com, *.cdn.example.com, *;script-src 'unsafe-inline', https:, http://insecure.example.com, http://localhost:3000, javascript:alert(1)",
      },
      (msg: string, fields: unknown) => warnings.push({ msg, fields })
    );

    expect(csp).toContain(
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://www.example.com https://*.cdn.example.com;"
    );
    expect(csp).toContain(
      "font-src 'self' https://fonts.gstatic.com data: https://www.example.com https://*.cdn.example.com;"
    );
    expect(csp).not.toContain('insecure.example.com');
    expect(csp).not.toContain('localhost:3000');
    expect(csp).not.toContain('javascript:');
    expect(csp).toContain("script-src 'self';");
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('allows http://localhost in non-production explicit origin lists and ignores single-label wildcards', () => {
    const parsed = parseCspOriginSources(
      'http://localhost:5174 https://*.com https://app.example.com',
      { allowLocalhostHttp: true }
    );
    expect(parsed.origins).toEqual(['http://localhost:5174', 'https://app.example.com']);
    expect(parsed.rejected).toEqual(['https://*.com']);
  });
});
