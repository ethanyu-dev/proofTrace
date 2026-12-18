import React from 'react';

export type CodeLanguage = 'ts' | 'tsx' | 'js' | 'html' | 'bash' | 'env' | 'json';

export type TokenType =
  | 'plain'
  | 'comment'
  | 'keyword'
  | 'string'
  | 'number'
  | 'fn'
  | 'type'
  | 'tag'
  | 'attr'
  | 'prop'
  | 'flag'
  | 'operator'
  | 'punctuation';

export interface CodeToken {
  type: TokenType;
  value: string;
}

const JS_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'from',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'infer',
  'instanceof',
  'interface',
  'keyof',
  'let',
  'new',
  'null',
  'of',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'var',
  'void',
  'while',
]);

const JS_BUILTINS = new Set([
  'Array',
  'Blob',
  'Boolean',
  'Date',
  'Error',
  'JSON',
  'Map',
  'Math',
  'Number',
  'Object',
  'Promise',
  'React',
  'ReactDOM',
  'Record',
  'RegExp',
  'Set',
  'String',
  'URL',
  'console',
  'crypto',
  'document',
  'fetch',
  'history',
  'localStorage',
  'location',
  'navigator',
  'sessionStorage',
  'window',
]);

const BASH_COMMANDS = new Set([
  'pnpm',
  'npm',
  'yarn',
  'npx',
  'curl',
  'node',
  'git',
  'export',
  'echo',
]);

function pushToken(tokens: CodeToken[], type: TokenType, value: string): void {
  if (!value) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === type) {
    last.value += value;
  } else {
    tokens.push({ type, value });
  }
}

function tokenizeJs(code: string, isTsx: boolean): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1] ?? '';

    // Line comment
    if (ch === '/' && next === '/') {
      let end = code.indexOf('\n', i);
      if (end === -1) end = len;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      let end = code.indexOf('*/', i + 2);
      end = end === -1 ? len : end + 2;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }

    // Strings & template literals
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      pushToken(tokens, 'string', code.slice(i, j));
      i = j;
      continue;
    }

    // Regex literal in simple common position (e.g. /^\/orders\//)
    if (ch === '/' && next !== '/' && next !== '*') {
      const prevNonWs = findPrevSignificantToken(tokens);
      const canStartRegex =
        !prevNonWs ||
        prevNonWs.type === 'operator' ||
        prevNonWs.type === 'keyword' ||
        (prevNonWs.type === 'punctuation' && /[([{,;:?]/.test(prevNonWs.value.slice(-1)));
      if (canStartRegex) {
        let j = i + 1;
        let closed = false;
        while (j < len && code[j] !== '\n') {
          if (code[j] === '\\') {
            j += 2;
            continue;
          }
          if (code[j] === '/') {
            j++;
            while (j < len && /[gimsuy]/.test(code[j])) j++;
            closed = true;
            break;
          }
          j++;
        }
        if (closed) {
          pushToken(tokens, 'string', code.slice(i, j));
          i = j;
          continue;
        }
      }
    }

    // JSX tags when in tsx mode
    if (isTsx && ch === '<') {
      const jsxMatch = code.slice(i).match(/^<\/?([A-Za-z][A-Za-z0-9._-]*)(?=[\s/>]|$)/);
      if (jsxMatch) {
        const prefix = jsxMatch[0].startsWith('</') ? '</' : '<';
        const tagName = jsxMatch[1];
        const prevNonWs = findPrevSignificantToken(tokens);
        // Avoid misidentifying TypeScript generics like useState<string> or <K extends keyof Map>
        const afterTag = code.slice(i + jsxMatch[0].length);
        const looksLikeGeneric =
          prefix === '<' &&
          ((prevNonWs &&
            (prevNonWs.type === 'fn' ||
              prevNonWs.type === 'type' ||
              (prevNonWs.type === 'plain' && /[A-Za-z0-9_$]$/.test(prevNonWs.value)))) ||
            /^\s*(?:extends\b|,)/.test(afterTag));
        if (!looksLikeGeneric) {
          pushToken(tokens, 'punctuation', prefix);
          pushToken(tokens, /^[A-Z]/.test(tagName) ? 'type' : 'tag', tagName);
          i += jsxMatch[0].length;
          continue;
        }
      }
    }

    if (isTsx && ch === '/' && next === '>') {
      pushToken(tokens, 'punctuation', '/>');
      i += 2;
      continue;
    }

    // Numbers (including numeric separators like 30_000)
    if (/\d/.test(ch)) {
      const numMatch = code.slice(i).match(/^(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?)/);
      if (numMatch) {
        pushToken(tokens, 'number', numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    // JSX attribute with hyphen inside JSX tag (e.g. data-testid, aria-label)
    if (isTsx && /[A-Za-z_]/.test(ch) && isInsideJsxTag(tokens)) {
      const jsxAttrMatch = code.slice(i).match(/^([A-Za-z_][A-Za-z0-9_-]*)(?=\s*=)/);
      if (jsxAttrMatch) {
        pushToken(tokens, 'attr', jsxAttrMatch[1]);
        i += jsxAttrMatch[1].length;
        continue;
      }
    }

    // Identifiers, keywords, types, functions, object keys
    if (/[A-Za-z_$]/.test(ch)) {
      const idMatch = code.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (idMatch) {
        const word = idMatch[0];
        const afterIdx = i + word.length;
        const restAfter = code.slice(afterIdx);
        const prevNonWs = findPrevSignificantToken(tokens);

        if (JS_KEYWORDS.has(word)) {
          pushToken(tokens, 'keyword', word);
        } else if (JS_BUILTINS.has(word)) {
          pushToken(tokens, 'type', word);
        } else if (/^\s*(?:<[^>\n]+>\s*)?\(/.test(restAfter)) {
          pushToken(tokens, 'fn', word);
        } else if (
          prevNonWs &&
          prevNonWs.type === 'punctuation' &&
          (prevNonWs.value.endsWith('.') || prevNonWs.value.endsWith('?.'))
        ) {
          pushToken(tokens, 'prop', word);
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && !/^[A-Z0-9_]+$/.test(word)) {
          pushToken(tokens, 'type', word);
        } else if (/^\s*:(?!:)/.test(restAfter) && isObjectPropertyContext(tokens)) {
          pushToken(tokens, 'prop', word);
        } else if (isTsx && /^\s*=/.test(restAfter) && isInsideJsxTag(tokens)) {
          pushToken(tokens, 'attr', word);
        } else {
          pushToken(tokens, 'plain', word);
        }
        i = afterIdx;
        continue;
      }
    }

    // Multi-char operators
    const opMatch = code
      .slice(i)
      .match(/^(?:===|!==|=>|\?\.|\?\?|&&|\|\||<=|>=|==|!=|\+\+|--|\+=|-=|[=+\-*&|!<>?])/);
    if (opMatch) {
      if (opMatch[0] === '?.') {
        pushToken(tokens, 'punctuation', '?.');
      } else {
        pushToken(tokens, 'operator', opMatch[0]);
      }
      i += opMatch[0].length;
      continue;
    }

    // Punctuation
    if (/[{}()[\].,;:]/.test(ch)) {
      pushToken(tokens, 'punctuation', ch);
      i++;
      continue;
    }

    pushToken(tokens, 'plain', ch);
    i++;
  }

  return tokens;
}

function findPrevSignificantToken(tokens: CodeToken[]): CodeToken | null {
  for (let k = tokens.length - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.type === 'comment') continue;
    if (t.type === 'plain' && /^\s+$/.test(t.value)) continue;
    return t;
  }
  return null;
}

function isObjectPropertyContext(tokens: CodeToken[]): boolean {
  const prev = findPrevSignificantToken(tokens);
  if (!prev) return false;
  if (prev.type === 'punctuation' && /[{,(;]$/.test(prev.value)) return true;
  if (prev.type === 'keyword' && (prev.value === 'readonly' || prev.value === 'public')) return true;
  return false;
}

function isInsideJsxTag(tokens: CodeToken[]): boolean {
  for (let k = tokens.length - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.type === 'punctuation' && (t.value === '>' || t.value === '/>')) return false;
    if (t.type === 'operator' && t.value === '>') return false;
    if (t.type === 'tag' || t.type === 'type') {
      const before = tokens[k - 1];
      if (before?.type === 'punctuation' && before.value === '<') return true;
    }
  }
  return false;
}

function tokenizeHtmlTag(tagSource: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = tagSource.length;

  // Opening '<' or '</' + tag name
  const headMatch = tagSource.match(/^(<\/?)([A-Za-z0-9-]+)(.*)$/s);
  if (!headMatch) {
    pushToken(tokens, 'plain', tagSource);
    return tokens;
  }

  pushToken(tokens, 'punctuation', headMatch[1]);
  pushToken(tokens, 'tag', headMatch[2]);
  i = headMatch[1].length + headMatch[2].length;

  while (i < len) {
    const ch = tagSource[i];
    if (ch === '/' && tagSource[i + 1] === '>') {
      pushToken(tokens, 'punctuation', '/>');
      i += 2;
      continue;
    }
    if (ch === '>') {
      pushToken(tokens, 'punctuation', '>');
      i++;
      continue;
    }
    if (ch === '=') {
      pushToken(tokens, 'operator', '=');
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (tagSource[j] === '\\') {
          j += 2;
          continue;
        }
        if (tagSource[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      pushToken(tokens, 'string', tagSource.slice(i, j));
      i = j;
      continue;
    }
    if (/[A-Za-z_:@]/.test(ch)) {
      const attrMatch = tagSource.slice(i).match(/^[A-Za-z_:@][A-Za-z0-9_.:-]*/);
      if (attrMatch) {
        pushToken(tokens, 'attr', attrMatch[0]);
        i += attrMatch[0].length;
        continue;
      }
    }
    pushToken(tokens, 'plain', ch);
    i++;
  }

  return tokens;
}

function tokenizeHtml(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = code.length;

  while (i < len) {
    // HTML comment
    if (code.startsWith('<!--', i)) {
      let end = code.indexOf('-->', i + 4);
      end = end === -1 ? len : end + 3;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }

    // Embedded <script ...> ... </script> highlighted with JS tokenizer
    if (code[i] === '<' && /^<script\b/i.test(code.slice(i))) {
      const openEnd = code.indexOf('>', i);
      if (openEnd !== -1) {
        const openTag = code.slice(i, openEnd + 1);
        for (const t of tokenizeHtmlTag(openTag)) {
          pushToken(tokens, t.type, t.value);
        }
        const closeIdx = code.toLowerCase().indexOf('</script>', openEnd + 1);
        if (closeIdx !== -1) {
          const innerJs = code.slice(openEnd + 1, closeIdx);
          for (const t of tokenizeJs(innerJs, false)) {
            pushToken(tokens, t.type, t.value);
          }
          for (const t of tokenizeHtmlTag(code.slice(closeIdx, closeIdx + 9))) {
            pushToken(tokens, t.type, t.value);
          }
          i = closeIdx + 9;
          continue;
        }
        i = openEnd + 1;
        continue;
      }
    }

    // Regular HTML tag
    if (code[i] === '<' && /^<\/?[A-Za-z]/.test(code.slice(i))) {
      let j = i + 1;
      let quote: string | null = null;
      while (j < len) {
        const c = code[j];
        if (quote) {
          if (c === '\\') {
            j += 2;
            continue;
          }
          if (c === quote) quote = null;
        } else {
          if (c === '"' || c === "'") quote = c;
          else if (c === '>') {
            j++;
            break;
          }
        }
        j++;
      }
      for (const t of tokenizeHtmlTag(code.slice(i, j))) {
        pushToken(tokens, t.type, t.value);
      }
      i = j;
      continue;
    }

    const nextTag = code.indexOf('<', i + 1);
    const end = nextTag === -1 ? len : nextTag;
    pushToken(tokens, 'plain', code.slice(i, end));
    i = end;
  }

  return tokens;
}

function tokenizeJson(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      const str = code.slice(i, j);
      const isKey = /^\s*:/.test(code.slice(j));
      pushToken(tokens, isKey ? 'prop' : 'string', str);
      i = j;
      continue;
    }

    const numMatch = code.slice(i).match(/^-?\d+(?:\.\d+)?/);
    if (numMatch) {
      pushToken(tokens, 'number', numMatch[0]);
      i += numMatch[0].length;
      continue;
    }

    const litMatch = code.slice(i).match(/^(?:true|false|null)\b/);
    if (litMatch) {
      pushToken(tokens, 'keyword', litMatch[0]);
      i += litMatch[0].length;
      continue;
    }

    if (/[{}[\]:,]/.test(ch)) {
      pushToken(tokens, 'punctuation', ch);
      i++;
      continue;
    }

    pushToken(tokens, 'plain', ch);
    i++;
  }

  return tokens;
}

function tokenizeBash(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];

    // Comments at start of line or preceded by whitespace
    if (ch === '#' && (i === 0 || /\s/.test(code[i - 1]))) {
      let end = code.indexOf('\n', i);
      if (end === -1) end = len;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }

    // Quoted strings (highlight JSON body inside curl -d '{...}')
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (quote === '"' && code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const raw = code.slice(i, j);
      const inner = raw.slice(1, -1);
      if (quote === "'" && /^\s*\{[\s\S]*\}\s*$/.test(inner)) {
        pushToken(tokens, 'punctuation', "'");
        for (const t of tokenizeJson(inner)) {
          pushToken(tokens, t.type, t.value);
        }
        pushToken(tokens, 'punctuation', "'");
      } else {
        pushToken(tokens, 'string', raw);
      }
      i = j;
      continue;
    }

    // CLI flags like -X, -H, --save-dev
    if (ch === '-' && (i === 0 || /\s/.test(code[i - 1]))) {
      const flagMatch = code.slice(i).match(/^--?[A-Za-z0-9_-]+/);
      if (flagMatch) {
        pushToken(tokens, 'flag', flagMatch[0]);
        i += flagMatch[0].length;
        continue;
      }
    }

    // Line continuation backslash
    if (ch === '\\' && code[i + 1] === '\n') {
      pushToken(tokens, 'operator', '\\');
      pushToken(tokens, 'plain', '\n');
      i += 2;
      continue;
    }

    // Words (commands, HTTP verbs, package names)
    if (/[A-Za-z0-9_@/.:-]/.test(ch)) {
      const wordMatch = code.slice(i).match(/^[A-Za-z0-9_@/.:-]+/);
      if (wordMatch) {
        const word = wordMatch[0];
        if (BASH_COMMANDS.has(word)) {
          pushToken(tokens, 'fn', word);
        } else if (/^(?:GET|POST|PUT|PATCH|DELETE|add|install)$/.test(word)) {
          pushToken(tokens, 'keyword', word);
        } else if (word.startsWith('@') || word.startsWith('http://') || word.startsWith('https://')) {
          pushToken(tokens, 'string', word);
        } else {
          pushToken(tokens, 'plain', word);
        }
        i += word.length;
        continue;
      }
    }

    pushToken(tokens, 'plain', ch);
    i++;
  }

  return tokens;
}

function tokenizeEnv(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const lines = code.split('\n');
  lines.forEach((line, idx) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#')) {
      pushToken(tokens, 'comment', line);
    } else {
      const eqIdx = line.indexOf('=');
      if (eqIdx > 0) {
        pushToken(tokens, 'prop', line.slice(0, eqIdx));
        pushToken(tokens, 'operator', '=');
        pushToken(tokens, 'string', line.slice(eqIdx + 1));
      } else {
        pushToken(tokens, 'plain', line);
      }
    }
    if (idx < lines.length - 1) {
      pushToken(tokens, 'plain', '\n');
    }
  });
  return tokens;
}

export function tokenizeCode(code: string, lang: CodeLanguage): CodeToken[] {
  switch (lang) {
    case 'ts':
    case 'js':
      return tokenizeJs(code, false);
    case 'tsx':
      return tokenizeJs(code, true);
    case 'html':
      return tokenizeHtml(code);
    case 'bash':
      return tokenizeBash(code);
    case 'env':
      return tokenizeEnv(code);
    case 'json':
      return tokenizeJson(code);
    default:
      return [{ type: 'plain', value: code }];
  }
}

export function splitTokensIntoLines(tokens: CodeToken[]): CodeToken[][] {
  const lines: CodeToken[][] = [[]];
  for (const token of tokens) {
    const parts = token.value.split('\n');
    parts.forEach((part, idx) => {
      if (idx > 0) {
        lines.push([]);
      }
      if (part.length > 0) {
        lines[lines.length - 1].push({ type: token.type, value: part });
      }
    });
  }
  return lines;
}

export const HighlightedCode: React.FC<{
  code: string;
  lang: CodeLanguage;
  showLineNumbers?: boolean;
}> = ({ code, lang, showLineNumbers }) => {
  const lines = React.useMemo(
    () => splitTokensIntoLines(tokenizeCode(code, lang)),
    [code, lang]
  );

  const isSingleLineBash = lang === 'bash' && lines.length === 1;
  const shouldShowLines = showLineNumbers ?? !isSingleLineBash;

  return (
    <pre
      className={`v-code-pre geist-mono ${
        shouldShowLines ? 'v-code-with-lines' : ''
      } ${isSingleLineBash ? 'v-code-shell-single' : ''}`}
      data-lang={lang}
    >
      <code className="v-code-lines">
        {lines.map((lineTokens, lineIdx) => (
          <span
            key={lineIdx}
            className="v-code-line"
            data-line={shouldShowLines ? lineIdx + 1 : undefined}
          >
            {lineTokens.length === 0 ? (
              ' '
            ) : (
              lineTokens.map((tok, tokIdx) =>
                tok.type === 'plain' ? (
                  tok.value
                ) : (
                  <span key={tokIdx} className={`v-tok-${tok.type}`}>
                    {tok.value}
                  </span>
                )
              )
            )}
          </span>
        ))}
      </code>
    </pre>
  );
};
