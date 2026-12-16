const ALLOWED_TABLES = new Set([
  'events',
  'identity_mappings',
  'replay_chunks_meta',
  'sessions_agg',
  'module_hourly_agg',
]);

const FORBIDDEN_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'REPLACE',
  'TRUNCATE',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'REINDEX',
  'GRANT',
  'REVOKE',
  'EXEC',
  'EXECUTE',
  'CALL',
  'SYSTEM',
  'KILL',
  'OPTIMIZE',
  'RENAME',
  'EXCHANGE',
  'OUTFILE',
  'INFILE',
  'INTO',
  'LOAD_EXTENSION',
  'SETTINGS',
  'FORMAT',
  'EXPLAIN',
  'DESCRIBE',
  'DESC_TABLE',
  'SHOW',
  'USE',
  'SET',
]);

const FORBIDDEN_FUNCTIONS = new Set([
  'url',
  'file',
  'remote',
  'remoteSecure',
  's3',
  's3Cluster',
  'mysql',
  'postgresql',
  'hdfs',
  'odbc',
  'jdbc',
  'input',
  'load_extension',
  'sqlite_master',
  'sqlite_schema',
  'sqlite_temp_master',
  'sqlite_temp_schema',
]);

const NON_ALIAS_SQL_KEYWORDS = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
  'ON',
  'USING',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'WINDOW',
  'QUALIFY',
  'PREWHERE',
  'SETTINGS',
  'FORMAT',
  'FINAL',
  'ARRAY',
  'GLOBAL',
  'ANY',
  'ALL',
  'ASOF',
  'SEMI',
  'ANTI',
]);

export class SqlGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlGuardError';
  }
}

interface SqlToken {
  type: 'word' | 'string' | 'punct' | 'space';
  raw: string;
}

/**
 * Strips SQL comments outside quoted string literals and tokenizes cleanly.
 */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Single-line comment -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      tokens.push({ type: 'space', raw: ' ' });
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      if (i >= n) throw new SqlGuardError('Unterminated block comment');
      i += 2;
      tokens.push({ type: 'space', raw: ' ' });
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      let s = "'";
      i++;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) {
          s += sql[i] + sql[i + 1];
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          s += "''";
          i += 2;
          continue;
        }
        s += sql[i];
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ type: 'string', raw: s });
      continue;
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === '`') {
      const quote = ch;
      let s = quote;
      i++;
      while (i < n) {
        s += sql[i];
        if (sql[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ type: 'word', raw: s });
      continue;
    }

    // Whitespace
    if (/\s/.test(ch)) {
      let s = '';
      while (i < n && /\s/.test(sql[i])) {
        s += sql[i];
        i++;
      }
      tokens.push({ type: 'space', raw: s });
      continue;
    }

    // Identifier / keyword / number (allow dots inside schema.table so we can reject system.xxx)
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let s = '';
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) {
        s += sql[i];
        i++;
      }
      tokens.push({ type: 'word', raw: s });
      continue;
    }

    tokens.push({ type: 'punct', raw: ch });
    i++;
  }

  return tokens;
}

function unquoteIdentifier(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith('`') && raw.endsWith('`'))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function escapeSqlString(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

function nextSignificantIndex(tokens: SqlToken[], from: number): number {
  for (let i = from; i < tokens.length; i++) {
    if (tokens[i].type !== 'space') return i;
  }
  return -1;
}

/**
 * Validates that an Agent-supplied SQL query is strictly read-only, references only allowed
 * analytics tables, rewrites every physical table reference into a project-scoped subquery,
 * and wraps the query with a hard row limit.
 */
export function prepareSafeReadonlySql(params: {
  sql: string;
  projectId: string;
  maxRows?: number;
}): {
  wrappedSql: string;
  rewrittenInnerSql: string;
  limit: number;
} {
  const raw = params.sql.trim();
  if (!raw) throw new SqlGuardError('SQL query cannot be empty');
  if (raw.length > 16_000) throw new SqlGuardError('SQL query exceeds 16KB safety limit');

  const limit = Math.min(500, Math.max(1, Math.floor(params.maxRows ?? 100)));
  const tokens = tokenizeSql(raw);

  // Strip trailing single semicolon if present; reject any remaining semicolon (multi-statement)
  let lastSig = tokens.length - 1;
  while (lastSig >= 0 && tokens[lastSig].type === 'space') lastSig--;
  if (lastSig >= 0 && tokens[lastSig].type === 'punct' && tokens[lastSig].raw === ';') {
    tokens.splice(lastSig, 1);
  }
  for (const tok of tokens) {
    if (tok.type === 'punct' && tok.raw === ';') {
      throw new SqlGuardError('Multiple SQL statements are not allowed');
    }
  }

  const firstSigIdx = nextSignificantIndex(tokens, 0);
  if (firstSigIdx === -1) throw new SqlGuardError('SQL query cannot be empty');
  const firstWord = tokens[firstSigIdx].raw.toUpperCase();
  if (firstWord !== 'SELECT' && firstWord !== 'WITH') {
    throw new SqlGuardError('Only read-only SELECT / WITH queries are allowed');
  }

  // First pass: check forbidden keywords, forbidden table functions, and collect CTE names
  const cteNames = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'word') continue;
    const upper = unquoteIdentifier(tok.raw).toUpperCase();
    const lower = unquoteIdentifier(tok.raw).toLowerCase();

    if (FORBIDDEN_KEYWORDS.has(upper)) {
      throw new SqlGuardError(`Forbidden SQL keyword: ${upper}`);
    }

    // Check forbidden table functions like url(...), s3(...), file(...), load_extension(...)
    const nextIdx = nextSignificantIndex(tokens, i + 1);
    if (nextIdx !== -1 && tokens[nextIdx].type === 'punct' && tokens[nextIdx].raw === '(') {
      if (FORBIDDEN_FUNCTIONS.has(lower) || FORBIDDEN_FUNCTIONS.has(unquoteIdentifier(tok.raw))) {
        throw new SqlGuardError(`Forbidden SQL function: ${tok.raw}`);
      }
    }

    // Collect CTE names: WITH cte1 AS (...), cte2 AS (...)
    if (upper === 'WITH') {
      let cur = nextSignificantIndex(tokens, i + 1);
      if (cur !== -1 && tokens[cur].type === 'word' && tokens[cur].raw.toUpperCase() === 'RECURSIVE') {
        cur = nextSignificantIndex(tokens, cur + 1);
      }
      let parenDepth = 0;
      while (cur !== -1 && cur < tokens.length) {
        const t = tokens[cur];
        if (t.type === 'punct' && t.raw === '(') parenDepth++;
        else if (t.type === 'punct' && t.raw === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (parenDepth === 0 && t.type === 'word') {
          const wUpper = t.raw.toUpperCase();
          if (wUpper === 'SELECT') break;
          const after = nextSignificantIndex(tokens, cur + 1);
          if (after !== -1 && tokens[after].type === 'word' && tokens[after].raw.toUpperCase() === 'AS') {
            cteNames.add(unquoteIdentifier(t.raw).toLowerCase());
          }
        }
        cur++;
      }
    }
  }

  // Second pass: validate and scope every physical table reference after FROM / JOIN
  // including comma-separated FROM lists (e.g. `FROM events e, projects p`).
  const escapedProjectId = escapeSqlString(params.projectId);
  const out: string[] = [];

  const rewriteTableTarget = (startIdx: number): number => {
    const targetIdx = nextSignificantIndex(tokens, startIdx);
    if (targetIdx === -1) return startIdx - 1;
    const targetTok = tokens[targetIdx];

    // Subquery FROM (...) — emit up to '(' and let main loop process inner FROMs
    if (targetTok.type === 'punct' && targetTok.raw === '(') {
      return startIdx - 1;
    }
    if (targetTok.type !== 'word') {
      return startIdx - 1;
    }

    // Reject qualified schema.table references like system.tables or main.projects
    const afterTargetIdx = nextSignificantIndex(tokens, targetIdx + 1);
    if (
      afterTargetIdx !== -1 &&
      tokens[afterTargetIdx].type === 'punct' &&
      tokens[afterTargetIdx].raw === '.'
    ) {
      throw new SqlGuardError(`Qualified table reference is not allowed: ${targetTok.raw}.*`);
    }

    const tableName = unquoteIdentifier(targetTok.raw).toLowerCase();

    // Emit any whitespace between preceding keyword/comma and tableName
    for (let k = startIdx; k < targetIdx; k++) {
      out.push(tokens[k].raw);
    }

    // If it's a CTE defined by the query itself, preserve as-is
    if (cteNames.has(tableName)) {
      out.push(targetTok.raw);
      return targetIdx;
    }

    if (!ALLOWED_TABLES.has(tableName)) {
      throw new SqlGuardError(
        `Table "${tableName}" is not queryable. Allowed tables: ${Array.from(ALLOWED_TABLES).join(', ')}`
      );
    }

    // Determine whether the query already supplies an alias right after the table name
    let hasExplicitAlias = false;
    if (afterTargetIdx !== -1) {
      const nextTok = tokens[afterTargetIdx];
      if (nextTok.type === 'word') {
        const nextUpper = unquoteIdentifier(nextTok.raw).toUpperCase();
        if (nextUpper === 'AS' || !NON_ALIAS_SQL_KEYWORDS.has(nextUpper)) {
          hasExplicitAlias = true;
        }
      }
    }

    const scopedSubquery = hasExplicitAlias
      ? `(SELECT * FROM ${tableName} WHERE project_id = '${escapedProjectId}')`
      : `(SELECT * FROM ${tableName} WHERE project_id = '${escapedProjectId}') AS ${tableName}`;

    out.push(scopedSubquery);
    return targetIdx;
  };

  // Track whether we are inside a FROM table list at each parenthesis depth so comma joins
  // (`FROM events e, projects p` or `FROM (SELECT 1) a, projects`) are always checked.
  const inFromClauseByDepth: boolean[] = [false];
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    if (tok.type === 'punct' && tok.raw === '(') {
      out.push(tok.raw);
      depth++;
      inFromClauseByDepth[depth] = false;
      continue;
    }

    if (tok.type === 'punct' && tok.raw === ')') {
      out.push(tok.raw);
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (tok.type === 'punct' && tok.raw === ',' && inFromClauseByDepth[depth]) {
      out.push(tok.raw);
      i = rewriteTableTarget(i + 1);
      continue;
    }

    out.push(tok.raw);
    if (tok.type !== 'word') continue;

    const upper = tok.raw.toUpperCase();
    if (upper === 'FROM') {
      inFromClauseByDepth[depth] = true;
      i = rewriteTableTarget(i + 1);
      continue;
    }

    if (upper === 'JOIN') {
      i = rewriteTableTarget(i + 1);
      continue;
    }

    if (
      inFromClauseByDepth[depth] &&
      (upper === 'WHERE' ||
        upper === 'GROUP' ||
        upper === 'ORDER' ||
        upper === 'HAVING' ||
        upper === 'LIMIT' ||
        upper === 'OFFSET' ||
        upper === 'UNION' ||
        upper === 'INTERSECT' ||
        upper === 'EXCEPT' ||
        upper === 'WINDOW' ||
        upper === 'QUALIFY' ||
        upper === 'PREWHERE')
    ) {
      inFromClauseByDepth[depth] = false;
    }
  }

  const rewrittenInnerSql = out.join('').trim();
  const wrappedSql = `SELECT * FROM (${rewrittenInnerSql}) AS _pt_readonly_q LIMIT ${limit + 1}`;
  return { wrappedSql, rewrittenInnerSql, limit };
}
