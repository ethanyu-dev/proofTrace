import { describe, expect, it } from 'vitest';
import { splitTokensIntoLines, tokenizeCode, type CodeLanguage } from '../src/codeHighlight';

function reconstruct(code: string, lang: CodeLanguage): string {
  return tokenizeCode(code, lang)
    .map((t) => t.value)
    .join('');
}

describe('codeHighlight tokenizer', () => {
  it('tokenizes TypeScript & TSX losslessly and distinguishes keywords, functions, types, JSX tags, and generics', () => {
    const tsx = `import React, { useState } from 'react';
// Track custom event
export function BuyButton() {
  const [count, setCount] = useState<number>(1);
  return <button data-pt-event="buy_click" onClick={() => setCount(count + 1)}>Buy</button>;
}`;

    expect(reconstruct(tsx, 'tsx')).toBe(tsx);
    const tokens = tokenizeCode(tsx, 'tsx');

    expect(tokens.some((t) => t.type === 'keyword' && t.value === 'import')).toBe(true);
    expect(tokens.some((t) => t.type === 'comment' && t.value.includes('Track custom event'))).toBe(true);
    expect(tokens.some((t) => t.type === 'fn' && t.value === 'useState')).toBe(true);
    expect(tokens.some((t) => t.type === 'tag' && t.value === 'button')).toBe(true);
    expect(tokens.some((t) => t.type === 'attr' && t.value === 'data-pt-event')).toBe(true);
    expect(tokens.some((t) => t.type === 'string' && t.value === '"buy_click"')).toBe(true);
    // TypeScript generic <number> must not be misclassified as an HTML/JSX tag
    expect(tokens.some((t) => t.type === 'tag' && t.value === 'number')).toBe(false);

    const genericArrow = `const track = <K extends keyof AppEventMap>(name: K) => name;`;
    expect(reconstruct(genericArrow, 'tsx')).toBe(genericArrow);
    const arrowTokens = tokenizeCode(genericArrow, 'tsx');
    expect(arrowTokens.some((t) => t.type === 'keyword' && t.value === 'extends')).toBe(true);
    expect(arrowTokens.some((t) => t.type === 'keyword' && t.value === 'keyof')).toBe(true);
  });

  it('tokenizes HTML tags, attributes, comments, and embedded <script> JS losslessly', () => {
    const html = `<!-- init -->
<button data-pt-event="cta">Go</button>
<script type="module">
  import { createTracker } from 'https://esm.sh/@prooftrace/sdk-web';
  const tracker = createTracker({ apiKey: 'pk_test_1' });
</script>`;

    expect(reconstruct(html, 'html')).toBe(html);
    const tokens = tokenizeCode(html, 'html');

    expect(tokens.some((t) => t.type === 'comment' && t.value === '<!-- init -->')).toBe(true);
    expect(tokens.some((t) => t.type === 'tag' && t.value === 'script')).toBe(true);
    expect(tokens.some((t) => t.type === 'attr' && t.value === 'data-pt-event')).toBe(true);
    expect(tokens.some((t) => t.type === 'keyword' && t.value === 'import')).toBe(true);
    expect(tokens.some((t) => t.type === 'fn' && t.value === 'createTracker')).toBe(true);
  });

  it('tokenizes bash commands, flags, embedded curl JSON, and env files losslessly', () => {
    const bash = `curl -X PUT 'https://prooftrace.dev/api/projects/p1/catalog' \\
  -H 'Content-Type: application/json' \\
  -d '{"app_name": "demo", "count": 2, "ok": true}'`;

    expect(reconstruct(bash, 'bash')).toBe(bash);
    const bashTokens = tokenizeCode(bash, 'bash');
    expect(bashTokens.some((t) => t.type === 'fn' && t.value === 'curl')).toBe(true);
    expect(bashTokens.some((t) => t.type === 'flag' && t.value === '-X')).toBe(true);
    expect(bashTokens.some((t) => t.type === 'prop' && t.value === '"app_name"')).toBe(true);
    expect(bashTokens.some((t) => t.type === 'number' && t.value === '2')).toBe(true);

    const env = `# prod config
VITE_PROOFTRACE_API_KEY=pk_live_123`;
    expect(reconstruct(env, 'env')).toBe(env);
    const envTokens = tokenizeCode(env, 'env');
    expect(envTokens.some((t) => t.type === 'comment')).toBe(true);
    expect(envTokens.some((t) => t.type === 'prop' && t.value === 'VITE_PROOFTRACE_API_KEY')).toBe(true);
    expect(envTokens.some((t) => t.type === 'string' && t.value === 'pk_live_123')).toBe(true);
  });

  it('splits multi-line tokens into exact line count', () => {
    const code = 'const a = 1;\n\nconst b = 2;';
    const lines = splitTokensIntoLines(tokenizeCode(code, 'ts'));
    expect(lines).toHaveLength(3);
    expect(lines[1]).toEqual([]);
  });
});
