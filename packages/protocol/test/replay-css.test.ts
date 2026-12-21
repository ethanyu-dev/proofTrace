import { describe, expect, it } from 'vitest';
import {
  parseOriginListEnv,
  sanitizeReplayEventsCss,
} from '../src/index.js';

describe('@prooftrace/protocol replay CSS sanitization', () => {
  it('allows trusted static CSS, resolves relative href, strips crossorigin/integrity/handlers, and sets no-referrer', () => {
    const events = [
      {
        type: 4,
        timestamp: 1_000,
        data: { href: 'https://www.example.com/pricing', width: 1280, height: 800 },
      },
      {
        type: 2,
        timestamp: 1_010,
        data: {
          node: {
            type: 0,
            id: 1,
            childNodes: [
              {
                type: 2,
                id: 2,
                tagName: 'head',
                attributes: {},
                childNodes: [
                  {
                    type: 2,
                    id: 3,
                    tagName: 'link',
                    attributes: {
                      rel: 'stylesheet',
                      href: '/_next/static/css/app.css',
                      crossorigin: 'anonymous',
                      integrity: 'sha384-abc123',
                      onload: 'evil()',
                    },
                  },
                  {
                    type: 2,
                    id: 4,
                    tagName: 'link',
                    attributes: {
                      rel: 'preload',
                      as: 'style',
                      href: 'https://cdn.example.com/theme.css',
                      crossOrigin: '',
                    },
                  },
                  {
                    type: 2,
                    id: 5,
                    tagName: 'link',
                    attributes: {
                      rel: 'stylesheet',
                      href: 'https://fonts.googleapis.com/css2?family=Inter',
                    },
                  },
                  {
                    type: 2,
                    id: 6,
                    tagName: 'link',
                    attributes: {
                      rel: 'stylesheet',
                      href: 'https://evil.attacker.com/exfil.css',
                      onerror: 'steal()',
                    },
                  },
                  {
                    type: 2,
                    id: 7,
                    tagName: 'link',
                    attributes: {
                      rel: 'stylesheet',
                      href: 'https://evil-example.com/spoof.css',
                    },
                  },
                  {
                    type: 2,
                    id: 8,
                    tagName: 'link',
                    attributes: {
                      rel: 'icon',
                      href: 'https://untrusted.icon.test/favicon.ico',
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    ];

    const { events: sanitized, diagnostics } = sanitizeReplayEventsCss(events, {
      allowedOrigins: ['https://www.example.com', '*.example.com'],
    });

    const headChildren = (
      (sanitized[1].data as { node: { childNodes: Array<{ childNodes: Array<{ attributes: Record<string, unknown> }> }> } })
        .node.childNodes[0].childNodes
    );

    // 1. Relative Next.js CSS resolved against Meta.href, crossorigin/integrity/onload stripped, no-referrer added
    expect(headChildren[0].attributes.href).toBe('https://www.example.com/_next/static/css/app.css');
    expect(headChildren[0].attributes.crossorigin).toBeUndefined();
    expect(headChildren[0].attributes.integrity).toBeUndefined();
    expect(headChildren[0].attributes.onload).toBeUndefined();
    expect(headChildren[0].attributes.referrerpolicy).toBe('no-referrer');

    // 2. Wildcard subdomain matched cdn.example.com preload as=style
    expect(headChildren[1].attributes.href).toBe('https://cdn.example.com/theme.css');
    expect(headChildren[1].attributes.crossOrigin).toBeUndefined();
    expect(headChildren[1].attributes.referrerpolicy).toBe('no-referrer');

    // 3. Google Fonts allowed by default
    expect(headChildren[2].attributes.href).toBe('https://fonts.googleapis.com/css2?family=Inter');
    expect(headChildren[2].attributes.referrerpolicy).toBe('no-referrer');

    // 4. Untrusted third-party CSS neutralized
    expect(headChildren[3].attributes.href).toBeUndefined();
    expect(headChildren[3].attributes.rel).toBeUndefined();
    expect(headChildren[3].attributes.onerror).toBeUndefined();
    expect(headChildren[3].attributes['data-pt-blocked-stylesheet']).toBe('untrusted');

    // 5. Suffix spoof domain blocked (evil-example.com != *.example.com)
    expect(headChildren[4].attributes.href).toBeUndefined();
    expect(headChildren[4].attributes['data-pt-blocked-stylesheet']).toBe('untrusted');

    // 6. Non-stylesheet link (favicon) left untouched
    expect(headChildren[5].attributes.href).toBe('https://untrusted.icon.test/favicon.ico');

    expect(diagnostics.allowed_external_stylesheets).toBe(3);
    expect(diagnostics.blocked_external_stylesheets).toBe(2);
    expect(diagnostics.blocked_origins).toEqual([
      'https://evil.attacker.com',
      'https://evil-example.com',
    ]);
  });

  it('never expands wildcard "*" in project allowed_origins to permit arbitrary external CSS', () => {
    const events = [
      {
        type: 2,
        timestamp: 2_000,
        data: {
          node: {
            type: 2,
            id: 10,
            tagName: 'link',
            attributes: {
              rel: 'stylesheet',
              href: 'https://random-untrusted.net/style.css',
            },
          },
        },
      },
    ];

    const { events: sanitized, diagnostics } = sanitizeReplayEventsCss(events, {
      allowedOrigins: ['*'],
      extraTrustedOrigins: ['https://cdn.trusted.org'],
    });

    const link = (sanitized[0].data as { node: { attributes: Record<string, unknown> } }).node;
    expect(link.attributes.href).toBeUndefined();
    expect(link.attributes['data-pt-blocked-stylesheet']).toBe('untrusted');
    expect(diagnostics.blocked_external_stylesheets).toBe(1);
    expect(diagnostics.blocked_origins).toEqual(['https://random-untrusted.net']);
  });

  it('sanitizes @import rules in <style>, _cssText, incremental mutations, StyleSheetRule, and AdoptedStyleSheet', () => {
    const events = [
      {
        type: 4,
        timestamp: 1_000,
        data: { href: 'https://site.example.com/docs', width: 1280, height: 720 },
      },
      {
        type: 2,
        timestamp: 1_010,
        data: {
          node: {
            type: 2,
            id: 1,
            tagName: 'head',
            attributes: {},
            childNodes: [
              {
                type: 2,
                id: 2,
                tagName: 'style',
                attributes: {},
                childNodes: [
                  {
                    type: 3,
                    id: 3,
                    textContent:
                      '@import"./tokens.css"; @import/*bypass*/url("https://evil.test/steal.css"); body { margin: 0; }',
                  },
                ],
              },
              {
                type: 2,
                id: 4,
                tagName: 'link',
                attributes: {
                  rel: 'stylesheet',
                  _cssText:
                    '@import url("https://fonts.googleapis.com/css?family=Geist"); @import "https://tracker.bad/x.css" screen; .hero { color: #fff; }',
                },
              },
              // Dynamically created <link rel="stylesheet"> with href assigned in later attribute mutation
              {
                type: 2,
                id: 5,
                tagName: 'link',
                attributes: { rel: 'stylesheet' },
              },
            ],
          },
        },
      },
      {
        type: 3,
        timestamp: 1_100,
        data: {
          source: 0,
          adds: [],
          removes: [],
          texts: [{ id: 3, value: '@import "https://evil2.test/a.css"; .a { display: flex; }' }],
          attributes: [
            { id: 5, attributes: { href: 'https://site.example.com/lazy.css', crossorigin: 'anonymous' } },
          ],
        },
      },
      {
        type: 3,
        timestamp: 1_200,
        data: {
          source: 8,
          adds: [{ rule: '@import url("https://evil3.test/rule.css");' }],
        },
      },
      {
        type: 3,
        timestamp: 1_300,
        data: {
          source: 15,
          styles: [
            {
              id: 1,
              rules: [{ rule: '@import "https://evil4.test/adopted.css";' }],
            },
          ],
        },
      },
    ];

    const { events: sanitized, diagnostics } = sanitizeReplayEventsCss(events, {
      allowedOrigins: ['https://site.example.com'],
    });

    const head = (sanitized[1].data as { node: { childNodes: Array<Record<string, unknown>> } }).node;
    const styleText = ((head.childNodes[0].childNodes as Array<{ textContent: string }>)[0]).textContent;
    expect(styleText).toContain('@import url("https://site.example.com/tokens.css");');
    expect(styleText).not.toContain('evil.test');
    expect(styleText).toContain('body { margin: 0; }');

    const linkCss = (head.childNodes[1].attributes as Record<string, string>)._cssText;
    expect(linkCss).toContain('https://fonts.googleapis.com/css?family=Geist');
    expect(linkCss).not.toContain('tracker.bad');
    expect(linkCss).toContain('.hero { color: #fff; }');

    const mutData = sanitized[2].data as {
      texts: Array<{ value: string }>;
      attributes: Array<{ attributes: Record<string, unknown> }>;
    };
    expect(mutData.texts[0].value).not.toContain('evil2.test');
    expect(mutData.texts[0].value).toContain('.a { display: flex; }');
    expect(mutData.attributes[0].attributes.href).toBe('https://site.example.com/lazy.css');
    expect(mutData.attributes[0].attributes.crossorigin).toBeNull();
    expect(mutData.attributes[0].attributes.referrerpolicy).toBe('no-referrer');

    const ruleData = sanitized[3].data as { adds: Array<{ rule: string }> };
    expect(ruleData.adds[0].rule).not.toContain('evil3.test');

    const adoptedData = sanitized[4].data as { styles: Array<{ rules: Array<{ rule: string }> }> };
    expect(adoptedData.styles[0].rules[0].rule).not.toContain('evil4.test');

    expect(diagnostics.inlined_stylesheets).toBe(2);
    expect(diagnostics.allowed_external_stylesheets).toBe(1);
    expect(diagnostics.blocked_external_stylesheets).toBe(0);
    expect(diagnostics.blocked_imports).toBe(5);
  });

  it('rejects javascript:, data:, credentialed URLs, and non-localhost http origins while allowing explicit http://localhost', () => {
    const events = [
      {
        type: 2,
        timestamp: 1_000,
        data: {
          node: {
            type: 2,
            id: 1,
            tagName: 'head',
            attributes: {},
            childNodes: [
              { type: 2, id: 2, tagName: 'link', attributes: { rel: 'stylesheet', href: 'javascript:alert(1)' } },
              { type: 2, id: 3, tagName: 'link', attributes: { rel: 'stylesheet', href: 'data:text/css,body{}' } },
              { type: 2, id: 4, tagName: 'link', attributes: { rel: 'stylesheet', href: 'https://user:pass@site.example.com/a.css' } },
              { type: 2, id: 5, tagName: 'link', attributes: { rel: 'stylesheet', href: 'http://site.example.com/a.css' } },
              { type: 2, id: 6, tagName: 'link', attributes: { rel: 'stylesheet', href: 'http://localhost:3000/app.css' } },
            ],
          },
        },
      },
    ];

    const { events: sanitized, diagnostics } = sanitizeReplayEventsCss(events, {
      allowedOrigins: ['https://site.example.com', 'http://site.example.com', 'http://localhost:3000'],
    });
    const links = (sanitized[0].data as { node: { childNodes: Array<{ attributes: Record<string, unknown> }> } })
      .node.childNodes;

    expect(links[0].attributes.href).toBeUndefined();
    expect(links[1].attributes.href).toBeUndefined();
    expect(links[2].attributes.href).toBeUndefined();
    expect(links[3].attributes.href).toBeUndefined();
    expect(links[4].attributes.href).toBe('http://localhost:3000/app.css');
    expect(diagnostics.allowed_external_stylesheets).toBe(1);
    expect(diagnostics.blocked_external_stylesheets).toBe(4);

    // Also catches @import terminated by newline or closing brace without semicolon
    const braceRes = sanitizeReplayEventsCss(
      [
        {
          type: 2,
          timestamp: 1_000,
          data: {
            node: {
              type: 2,
              id: 1,
              tagName: 'style',
              attributes: {},
              childNodes: [
                {
                  type: 3,
                  id: 2,
                  textContent: '@import url("https://evil.test/brace.css")}\n@import "https://evil.test/nl.css"\n.ok{color:red}',
                },
              ],
            },
          },
        },
      ],
      { allowedOrigins: ['https://site.example.com'] }
    );
    const braceStyle = (braceRes.events[0].data as { node: { childNodes: Array<{ textContent: string }> } })
      .node.childNodes[0].textContent;
    expect(braceStyle).not.toContain('evil.test');
    expect(braceStyle).toContain('.ok{color:red}');
    expect(braceRes.diagnostics.blocked_imports).toBe(2);

    expect(parseOriginListEnv(' https://a.com, https://b.com\n*.c.com ')).toEqual([
      'https://a.com',
      'https://b.com',
      '*.c.com',
    ]);
  });
});
