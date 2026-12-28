const CLICKHOUSE_ALLOWED_TABLES = new Set([
  'events',
  'identity_mappings',
  'replay_chunks_meta',
  'sessions_agg',
  'module_hourly_agg',
  'security_hourly_agg',
]);

const SQLITE_ALLOWED_TABLES = new Set([
  'events',
  'identity_mappings',
  'replay_chunks_meta',
]);

// Physical / control-plane table names that a CTE is never permitted to shadow
const RESERVED_PHYSICAL_TABLES = new Set([
  ...CLICKHOUSE_ALLOWED_TABLES,
  'projects',
  'users',
  'user_sessions',
  'user_api_tokens',
  'project_members',
  'project_invites',
  'workspace_invites',
  'access_audit_logs',
  'oauth_login_states',
  'event_schema_registry',
  'project_semantic_catalogs',
  'project_security_configs',
  'security_risk_rules',
  'security_incidents',
  'security_policy_lists',
  'security_enforcement_logs',
  'security_agent_investigations',
  'control_plane_audit_logs',
  'agent_threads',
  'agent_messages',
  'saved_analyses',
  'feishu_user_contexts',
  'feishu_processed_events',
  'sqlite_master',
  'sqlite_schema',
  'sqlite_temp_master',
  'sqlite_temp_schema',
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
  'RECURSIVE',
]);

// All entries strictly lowercase so case-insensitive lookups can never be bypassed
const FORBIDDEN_FUNCTIONS = new Set([
  'url',
  'file',
  'remote',
  'remotesecure',
  's3',
  's3cluster',
  'gcs',
  'hdfs',
  'hdfscluster',
  'azureblobstorage',
  'mysql',
  'postgresql',
  'mongodb',
  'redis',
  'odbc',
  'jdbc',
  'sqlite',
  'input',
  'merge',
  'dictionary',
  'cluster',
  'clusterallreplicas',
  'executable',
  'executablepool',
  'iceberg',
  'icebergs3',
  'hudi',
  'deltalake',
  'view',
  'viewifpermitted',
  'values',
  'format',
  'generaterandom',
  'numbers',
  'numbers_mt',
  'zeros',
  'zeros_mt',
  'one',
  'sleep',
  'sleepeachrow',
  'throwif',
  'load_extension',
  'sqlite_master',
  'sqlite_schema',
  'sqlite_temp_master',
  'sqlite_temp_schema',
  'sqlite_version',
  'sqlite_source_id',
  'sqlite_compileoption_used',
  'sqlite_compileoption_get',
  'hostname',
  'getmacro',
  'getsetting',
  'currentuser',
  'tcpport',
  'uptime',
  'queryid',
  'filesystemavailable',
  'filesystemcapacity',
  'filesystemunreserved',
]);

const FORBIDDEN_FUNCTION_PREFIX_RE = /^(dict(get|has|is)|sqlite_|pragma_)/;

// Scalar SQL functions whose internal syntax includes the keyword FROM (e.g. EXTRACT(HOUR FROM event_time))
const SCALAR_FROM_FUNCTIONS = new Set(['EXTRACT', 'TRIM', 'SUBSTRING', 'OVERLAY', 'POSITION']);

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

export type SafeSqlDialect = 'sqlite' | 'clickhouse' | 'generic';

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

function isForbiddenFunctionName(rawName: string): boolean {
  const lower = unquoteIdentifier(rawName).toLowerCase();
  return FORBIDDEN_FUNCTIONS.has(lower) || FORBIDDEN_FUNCTION_PREFIX_RE.test(lower);
}

/**
 * Strips SQL comments outside quoted string literals and tokenizes cleanly
 * according to dialect-specific string escaping rules to prevent lexer differentials.
 */
function tokenizeSql(sql: string, dialect: SafeSqlDialect): SqlToken[] {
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

    // Block comment /* ... */ (reject nested /* to avoid ClickHouse vs standard parser drift)
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          throw new SqlGuardError('Nested block comments are not allowed');
        }
        i++;
      }
      if (i >= n) throw new SqlGuardError('Unterminated block comment');
      i += 2;
      tokens.push({ type: 'space', raw: ' ' });
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      let s = "'";
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === '\\') {
          if (dialect === 'clickhouse') {
            if (i + 1 >= n) throw new SqlGuardError('Unterminated string escape');
            s += sql[i] + sql[i + 1];
            i += 2;
            continue;
          }
          if (dialect === 'generic' && sql[i + 1] === "'") {
            throw new SqlGuardError(
              'Backslash-escaped quotes are not allowed; use doubled single quotes (\'\') instead'
            );
          }
          // SQLite treats backslash as an ordinary literal character
          s += sql[i];
          i++;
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
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new SqlGuardError('Unterminated string literal');
      tokens.push({ type: 'string', raw: s });
      continue;
    }

    // Double-quoted or backtick identifier (handle doubled quote escapes)
    if (ch === '"' || ch === '`') {
      const quote = ch;
      let s = quote;
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === quote && sql[i + 1] === quote) {
          s += quote + quote;
          i += 2;
          continue;
        }
        if (dialect === 'clickhouse' && sql[i] === '\\') {
          throw new SqlGuardError('Backslash escapes inside quoted identifiers are not allowed');
        }
        s += sql[i];
        if (sql[i] === quote) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new SqlGuardError('Unterminated quoted identifier');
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

    // Identifier / keyword / number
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
    const q = raw[0];
    return raw.slice(1, -1).replaceAll(q + q, q);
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

function prevSignificantIndex(tokens: SqlToken[], from: number): number {
  for (let i = from; i >= 0; i--) {
    if (tokens[i].type !== 'space') return i;
  }
  return -1;
}

function findMatchingCloseParen(tokens: SqlToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && t.raw === '(') depth++;
    else if (t.type === 'punct' && t.raw === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new SqlGuardError('Unbalanced parentheses in SQL query');
}

/**
 * Validates that an Agent-supplied SQL query is strictly read-only, references only allowed
 * analytics tables, lexically scopes CTEs without allowing table shadowing, rewrites every
 * physical table reference into a project-scoped subquery, and wraps the query with a hard
 * row limit.
 */
export function prepareSafeReadonlySql(params: {
  sql: string;
  projectId: string;
  maxRows?: number;
  dialect?: SafeSqlDialect;
}): {
  wrappedSql: string;
  rewrittenInnerSql: string;
  limit: number;
} {
  const raw = params.sql.trim();
  if (!raw) throw new SqlGuardError('SQL query cannot be empty');
  if (raw.length > 16_000) throw new SqlGuardError('SQL query exceeds 16KB safety limit');

  const dialect: SafeSqlDialect = params.dialect ?? 'generic';
  const allowedTables =
    dialect === 'sqlite' ? SQLITE_ALLOWED_TABLES : CLICKHOUSE_ALLOWED_TABLES;

  const limit = Math.min(500, Math.max(1, Math.floor(params.maxRows ?? 100)));
  const tokens = tokenizeSql(raw, dialect);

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

  // Verify balanced parentheses up front
  let balance = 0;
  for (const tok of tokens) {
    if (tok.type === 'punct' && tok.raw === '(') balance++;
    else if (tok.type === 'punct' && tok.raw === ')') {
      balance--;
      if (balance < 0) throw new SqlGuardError('Unbalanced parentheses in SQL query');
    }
  }
  if (balance !== 0) throw new SqlGuardError('Unbalanced parentheses in SQL query');

  const firstSigIdx = nextSignificantIndex(tokens, 0);
  if (firstSigIdx === -1) throw new SqlGuardError('SQL query cannot be empty');
  const firstWord = unquoteIdentifier(tokens[firstSigIdx].raw).toUpperCase();
  if (firstWord !== 'SELECT' && firstWord !== 'WITH') {
    throw new SqlGuardError('Only read-only SELECT / WITH queries are allowed');
  }

  // Pass 1: reject forbidden keywords, forbidden functions, and bare ClickHouse `IN table` references
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'word') continue;
    const upper = unquoteIdentifier(tok.raw).toUpperCase();

    if (FORBIDDEN_KEYWORDS.has(upper)) {
      throw new SqlGuardError(`Forbidden SQL keyword: ${upper}`);
    }

    const nextIdx = nextSignificantIndex(tokens, i + 1);
    if (nextIdx !== -1 && tokens[nextIdx].type === 'punct' && tokens[nextIdx].raw === '(') {
      if (isForbiddenFunctionName(tok.raw)) {
        throw new SqlGuardError(`Forbidden SQL function: ${tok.raw}`);
      }
    }

    // Reject bare table references after IN / GLOBAL IN (e.g. `WHERE x IN projects`),
    // while allowing standard scalar POSITION(sub IN str) syntax.
    if (upper === 'IN' && nextIdx !== -1) {
      const nextTok = tokens[nextIdx];
      const isAllowedInTarget =
        nextTok.type === 'punct' && (nextTok.raw === '(' || nextTok.raw === '[');
      if (!isAllowedInTarget) {
        // Check if inside POSITION(... IN ...)
        let insidePosition = false;
        let scanDepth = 0;
        for (let k = i - 1; k >= 0; k--) {
          const tk = tokens[k];
          if (tk.type === 'punct' && tk.raw === ')') scanDepth++;
          else if (tk.type === 'punct' && tk.raw === '(') {
            if (scanDepth === 0) {
              const fnIdx = prevSignificantIndex(tokens, k - 1);
              if (
                fnIdx !== -1 &&
                tokens[fnIdx].type === 'word' &&
                unquoteIdentifier(tokens[fnIdx].raw).toUpperCase() === 'POSITION'
              ) {
                insidePosition = true;
              }
              break;
            }
            scanDepth--;
          }
        }
        if (!insidePosition) {
          throw new SqlGuardError(
            'Bare table or identifier after IN is not allowed; use IN (...) subquery or list'
          );
        }
      }
    }
  }

  // Pass 2: lexical CTE scoping + strict FROM/JOIN physical table rewriting
  const escapedProjectId = escapeSqlString(params.projectId);
  const out: string[] = [];

  // Map from parenthesis depth -> set of CTE names active at that depth (cleared when exiting that depth)
  const cteScopesByDepth: Array<Set<string>> = [new Set()];
  // Map from closing ')' index of a CTE body -> { depth, name } to activate AFTER the body closes
  const cteActivationsAtCloseIdx = new Map<number, { depth: number; name: string }>();

  const isVisibleCte = (name: string, currentDepth: number): boolean => {
    for (let d = currentDepth; d >= 0; d--) {
      if (cteScopesByDepth[d]?.has(name)) return true;
    }
    return false;
  };

  // Register a WITH clause starting at token index `withIdx` at parenthesis depth `withDepth`.
  // Each CTE name becomes active at `withDepth` ONLY after its own `AS (...)` body closes,
  // and can never shadow reserved/physical tables or forbidden functions.
  const registerWithClause = (withIdx: number, withDepth: number): void => {
    let cur = nextSignificantIndex(tokens, withIdx + 1);
    while (cur !== -1 && cur < tokens.length) {
      const nameTok = tokens[cur];
      if (nameTok.type !== 'word') {
        throw new SqlGuardError('Invalid CTE declaration after WITH');
      }
      const cteName = unquoteIdentifier(nameTok.raw).toLowerCase();
      if (RESERVED_PHYSICAL_TABLES.has(cteName) || isForbiddenFunctionName(cteName)) {
        throw new SqlGuardError(
          `CTE name "${cteName}" cannot shadow a physical table or restricted function`
        );
      }

      let afterName = nextSignificantIndex(tokens, cur + 1);
      // Optional column list: WITH cte (col1, col2) AS (...)
      if (afterName !== -1 && tokens[afterName].type === 'punct' && tokens[afterName].raw === '(') {
        const closeCols = findMatchingCloseParen(tokens, afterName);
        afterName = nextSignificantIndex(tokens, closeCols + 1);
      }

      if (
        afterName === -1 ||
        tokens[afterName].type !== 'word' ||
        unquoteIdentifier(tokens[afterName].raw).toUpperCase() !== 'AS'
      ) {
        throw new SqlGuardError(`Expected AS after CTE name "${cteName}"`);
      }

      // Support optional SQLite/PG MATERIALIZED / NOT MATERIALIZED hint before '('
      let bodyOpen = nextSignificantIndex(tokens, afterName + 1);
      if (
        bodyOpen !== -1 &&
        tokens[bodyOpen].type === 'word' &&
        unquoteIdentifier(tokens[bodyOpen].raw).toUpperCase() === 'NOT'
      ) {
        bodyOpen = nextSignificantIndex(tokens, bodyOpen + 1);
      }
      if (
        bodyOpen !== -1 &&
        tokens[bodyOpen].type === 'word' &&
        unquoteIdentifier(tokens[bodyOpen].raw).toUpperCase() === 'MATERIALIZED'
      ) {
        bodyOpen = nextSignificantIndex(tokens, bodyOpen + 1);
      }

      if (bodyOpen === -1 || tokens[bodyOpen].type !== 'punct' || tokens[bodyOpen].raw !== '(') {
        throw new SqlGuardError(`Expected subquery (...) for CTE "${cteName}"`);
      }

      const bodyFirst = nextSignificantIndex(tokens, bodyOpen + 1);
      const bodyFirstWord =
        bodyFirst !== -1 && tokens[bodyFirst].type === 'word'
          ? unquoteIdentifier(tokens[bodyFirst].raw).toUpperCase()
          : '';
      if (bodyFirstWord !== 'SELECT' && bodyFirstWord !== 'WITH') {
        throw new SqlGuardError(`CTE "${cteName}" body must start with SELECT or WITH`);
      }

      const bodyClose = findMatchingCloseParen(tokens, bodyOpen);
      cteActivationsAtCloseIdx.set(bodyClose, { depth: withDepth, name: cteName });

      const afterBody = nextSignificantIndex(tokens, bodyClose + 1);
      if (afterBody !== -1 && tokens[afterBody].type === 'punct' && tokens[afterBody].raw === ',') {
        cur = nextSignificantIndex(tokens, afterBody + 1);
        continue;
      }
      break;
    }
  };

  const rewriteTableTarget = (startIdx: number, currentDepth: number): number => {
    const targetIdx = nextSignificantIndex(tokens, startIdx);
    if (targetIdx === -1) {
      throw new SqlGuardError('Missing table or subquery after FROM/JOIN');
    }
    const targetTok = tokens[targetIdx];

    // Subquery FROM (...) — MUST start with SELECT or WITH (blocks SQLite `FROM (projects)` / `FROM ((events))`)
    if (targetTok.type === 'punct' && targetTok.raw === '(') {
      let innerIdx = nextSignificantIndex(tokens, targetIdx + 1);
      while (innerIdx !== -1 && tokens[innerIdx].type === 'punct' && tokens[innerIdx].raw === '(') {
        innerIdx = nextSignificantIndex(tokens, innerIdx + 1);
      }
      const innerWord =
        innerIdx !== -1 && tokens[innerIdx].type === 'word'
          ? unquoteIdentifier(tokens[innerIdx].raw).toUpperCase()
          : '';
      if (innerWord !== 'SELECT' && innerWord !== 'WITH') {
        throw new SqlGuardError(
          'Parenthesized table expressions are not allowed after FROM/JOIN; only subqueries starting with SELECT or WITH are permitted'
        );
      }
      return startIdx - 1;
    }

    // Reject bracketed identifiers like SQLite `FROM [projects]` or any non-word token
    if (targetTok.type !== 'word') {
      throw new SqlGuardError(`Unexpected token "${targetTok.raw}" after FROM/JOIN`);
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

    // Reject table-valued function calls after FROM/JOIN (e.g., `FROM merge(...)`)
    if (
      afterTargetIdx !== -1 &&
      tokens[afterTargetIdx].type === 'punct' &&
      tokens[afterTargetIdx].raw === '('
    ) {
      throw new SqlGuardError(`Table-valued function "${targetTok.raw}(...)" is not allowed`);
    }

    const tableName = unquoteIdentifier(targetTok.raw).toLowerCase();

    // Emit whitespace between preceding keyword/comma and tableName
    for (let k = startIdx; k < targetIdx; k++) {
      out.push(tokens[k].raw);
    }

    // If it's a lexically active CTE, preserve as-is
    if (isVisibleCte(tableName, currentDepth)) {
      out.push(targetTok.raw);
      return targetIdx;
    }

    if (!allowedTables.has(tableName)) {
      throw new SqlGuardError(
        `Table "${tableName}" is not queryable. Allowed tables: ${Array.from(allowedTables).join(', ')}`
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

  // Track whether we are inside a FROM table list or inside a scalar FROM function (EXTRACT/TRIM/SUBSTRING)
  const inFromClauseByDepth: boolean[] = [false];
  const inScalarFromFnByDepth: boolean[] = [false];
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    if (tok.type === 'punct' && tok.raw === '(') {
      const prevIdx = prevSignificantIndex(tokens, i - 1);
      const prevWord =
        prevIdx !== -1 && tokens[prevIdx].type === 'word'
          ? unquoteIdentifier(tokens[prevIdx].raw).toUpperCase()
          : '';
      out.push(tok.raw);
      depth++;
      inFromClauseByDepth[depth] = false;
      inScalarFromFnByDepth[depth] = SCALAR_FROM_FUNCTIONS.has(prevWord);
      cteScopesByDepth[depth] = new Set();
      continue;
    }

    if (tok.type === 'punct' && tok.raw === ')') {
      out.push(tok.raw);
      // Discard CTEs declared inside the closing parenthesized scope
      cteScopesByDepth[depth]?.clear();
      inFromClauseByDepth[depth] = false;
      inScalarFromFnByDepth[depth] = false;
      depth = Math.max(0, depth - 1);

      // If this ')' ended a CTE body, activate that CTE name in its owning depth now
      const activation = cteActivationsAtCloseIdx.get(i);
      if (activation) {
        if (!cteScopesByDepth[activation.depth]) {
          cteScopesByDepth[activation.depth] = new Set();
        }
        cteScopesByDepth[activation.depth].add(activation.name);
      }
      continue;
    }

    if (tok.type === 'punct' && tok.raw === ',' && inFromClauseByDepth[depth]) {
      out.push(tok.raw);
      i = rewriteTableTarget(i + 1, depth);
      continue;
    }

    out.push(tok.raw);
    if (tok.type !== 'word') continue;

    const upper = unquoteIdentifier(tok.raw).toUpperCase();

    if (upper === 'WITH') {
      // Only treat WITH as a CTE header when starting a query/subquery (not GROUP BY ... WITH TOTALS / ROLLUP / CUBE / TIES)
      const prevIdx = prevSignificantIndex(tokens, i - 1);
      const isCtePosition =
        prevIdx === -1 || (tokens[prevIdx].type === 'punct' && tokens[prevIdx].raw === '(');
      if (isCtePosition) {
        registerWithClause(i, depth);
      }
      continue;
    }

    if (upper === 'FROM') {
      // Ignore FROM inside scalar expressions like EXTRACT(HOUR FROM event_time) or TRIM(BOTH '/' FROM url_path)
      if (inScalarFromFnByDepth[depth]) {
        continue;
      }
      inFromClauseByDepth[depth] = true;
      i = rewriteTableTarget(i + 1, depth);
      continue;
    }

    if (upper === 'JOIN') {
      // Allow ClickHouse `ARRAY JOIN col` (not a physical table join)
      const prevIdx = prevSignificantIndex(tokens, i - 1);
      const prevUpper =
        prevIdx !== -1 && tokens[prevIdx].type === 'word'
          ? unquoteIdentifier(tokens[prevIdx].raw).toUpperCase()
          : '';
      if (prevUpper === 'ARRAY' && dialect === 'clickhouse') {
        continue;
      }
      i = rewriteTableTarget(i + 1, depth);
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
