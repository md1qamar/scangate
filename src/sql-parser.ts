import { normalizeIdentifier, normalizeTablePath, offsetToLineCol } from './fingerprint.js';
import { OrderBySpec, ParsedSqlQuery, PredicateKind, QueryPredicate } from './types.js';

export interface SqlStatement {
  text: string;
  normalized: string;
  startOffset: number;
  line: number;
  column: number;
}

/**
 * Masks SQL comments and string literals into spaces (preserving length and newlines)
 * while allowing clean structural parsing without false keyword matches.
 */
export function maskSqlLiteralsAndComments(sql: string): string {
  const out: string[] = new Array(sql.length);
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment --
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      if (i < sql.length) {
        out[i] = '\n';
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          out[i] = ' ';
          out[i + 1] = ' ';
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          depth--;
          i += 2;
        } else {
          out[i] = sql[i] === '\n' ? '\n' : ' ';
          i++;
        }
      }
      continue;
    }

    // Single-quoted string '...'
    if (ch === "'") {
      out[i] = "'";
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
        } else if (sql[i] === "'") {
          out[i] = "'";
          i++;
          break;
        } else {
          out[i] = sql[i] === '\n' ? '\n' : ' ';
          i++;
        }
      }
      continue;
    }

    // Dollar-quoted block $tag$...$tag$
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch && !/^\$\d+/.test(sql.slice(i))) {
        const tag = tagMatch[0];
        for (let k = 0; k < tag.length; k++) out[i + k] = ' ';
        i += tag.length;
        const endIdx = sql.indexOf(tag, i);
        const stop = endIdx === -1 ? sql.length : endIdx + tag.length;
        while (i < stop) {
          out[i] = sql[i] === '\n' ? '\n' : ' ';
          i++;
        }
        continue;
      }
    }

    out[i] = ch;
    i++;
  }
  return out.join('');
}

/**
 * Splits a SQL file into top-level statements tracking exact line/column offsets.
 */
export function splitSqlStatements(sql: string): SqlStatement[] {
  const masked = maskSqlLiteralsAndComments(sql);
  const statements: SqlStatement[] = [];
  let start = 0;
  let parenDepth = 0;

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]!;
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === ';' && parenDepth === 0) {
      pushStatement(sql, masked, start, i, statements);
      start = i + 1;
    }
  }
  if (start < sql.length) {
    pushStatement(sql, masked, start, sql.length, statements);
  }
  return statements;
}

function pushStatement(
  rawSql: string,
  maskedSql: string,
  start: number,
  end: number,
  out: SqlStatement[]
): void {
  const sliceMasked = maskedSql.slice(start, end);
  const firstNonWs = sliceMasked.search(/\S/);
  if (firstNonWs === -1) return;
  const absStart = start + firstNonWs;
  const rawChunk = rawSql.slice(absStart, end).trim();
  const maskedChunk = maskedSql.slice(absStart, end).replace(/\s+/g, ' ').trim();
  if (!maskedChunk) return;
  const pos = offsetToLineCol(rawSql, absStart);
  out.push({
    text: rawChunk,
    normalized: maskedChunk,
    startOffset: absStart,
    line: pos.line,
    column: pos.column,
  });
}

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross',
  'on', 'using', 'and', 'or', 'not', 'in', 'is', 'null', 'true', 'false', 'like', 'ilike',
  'similar', 'between', 'order', 'by', 'group', 'having', 'limit', 'offset', 'asc', 'desc',
  'nulls', 'first', 'last', 'as', 'distinct', 'case', 'when', 'then', 'else', 'end',
  'exists', 'any', 'all', 'some', 'union', 'intersect', 'except', 'with', 'recursive',
  'insert', 'into', 'values', 'update', 'set', 'delete', 'returning', 'for', 'share',
  'lower', 'upper', 'date', 'extract', 'coalesce', 'trim', 'substring', 'cast', 'length',
  'count', 'sum', 'avg', 'min', 'max', 'now', 'current_timestamp', 'to_tsvector', 'plainto_tsquery',
  'websearch_to_tsquery', 'to_tsquery',
]);

const NON_SARGABLE_FUNCS = new Set([
  'lower', 'upper', 'initcap', 'btrim', 'ltrim', 'rtrim', 'trim', 'date', 'date_trunc',
  'extract', 'coalesce', 'nullif', 'substring', 'substr', 'left', 'right', 'cast',
  'to_char', 'to_date', 'to_timestamp', 'abs', 'round', 'floor', 'ceil', 'length', 'char_length',
]);

function extractClauseBounds(stmt: string): {
  selectList: string;
  fromSection: string;
  whereSection: string;
  orderBySection: string;
  limitValue?: number | 'param';
  offsetValue?: number | 'param';
} {
  // Strip outer whitespace and inspect top-level clauses (parenDepth === 0)
  const upper = stmt.toUpperCase();
  const topKeywords: Array<{ kw: string; index: number }> = [];
  let depth = 0;
  let inSingle = false;

  for (let i = 0; i < stmt.length; i++) {
    const ch = stmt[i]!;
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    if (depth !== 0) continue;

    if (i === 0 || !/[A-Za-z0-9_$]/.test(stmt[i - 1]!)) {
      const tail = upper.slice(i);
      const match = tail.match(/^(SELECT|FROM|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|RETURNING|UNION|EXCEPT|INTERSECT)\b/);
      if (match) {
        topKeywords.push({ kw: match[1]!.replace(/\s+/g, ' '), index: i });
      }
    }
  }

  const findNextBound = (afterIdx: number): number => {
    for (const k of topKeywords) {
      if (k.index > afterIdx) return k.index;
    }
    return stmt.length;
  };

  const getClause = (name: string): string => {
    const found = topKeywords.find((k) => k.kw === name);
    if (!found) return '';
    const start = found.index + name.length;
    const end = findNextBound(found.index);
    return stmt.slice(start, end).trim();
  };

  const selectList = getClause('SELECT');
  const fromSection = getClause('FROM');
  const whereSection = getClause('WHERE');
  const orderBySection = getClause('ORDER BY');
  const limitRaw = getClause('LIMIT');
  const offsetRaw = getClause('OFFSET');

  let limitValue: number | 'param' | undefined;
  if (limitRaw) {
    const numMatch = limitRaw.match(/^(\d+)\b/);
    if (numMatch) limitValue = Number(numMatch[1]);
    else if (/^\$\d+|\?|:[A-Za-z_]/.test(limitRaw)) limitValue = 'param';
  }

  let offsetValue: number | 'param' | undefined;
  if (offsetRaw) {
    const numMatch = offsetRaw.match(/^(\d+)\b/);
    if (numMatch) offsetValue = Number(numMatch[1]);
    else if (/^\$\d+|\?|:[A-Za-z_]/.test(offsetRaw)) offsetValue = 'param';
  }

  const result: {
    selectList: string;
    fromSection: string;
    whereSection: string;
    orderBySection: string;
    limitValue?: number | 'param';
    offsetValue?: number | 'param';
  } = {
    selectList,
    fromSection,
    whereSection,
    orderBySection,
  };
  if (limitValue !== undefined) result.limitValue = limitValue;
  if (offsetValue !== undefined) result.offsetValue = offsetValue;
  return result;
}

function extractTablesFromStatement(
  stmt: string,
  fromSection: string
): Array<{ name: string; alias?: string }> {
  const tables: Array<{ name: string; alias?: string }> = [];
  const seen = new Set<string>();

  const addTable = (rawName: string, rawAlias?: string): void => {
    const clean = normalizeTablePath(rawName);
    if (!clean || SQL_KEYWORDS.has(clean) || clean.startsWith('$') || clean.startsWith('(')) return;
    const alias = rawAlias ? normalizeIdentifier(rawAlias) : undefined;
    const validAlias = alias && !SQL_KEYWORDS.has(alias) ? alias : undefined;
    const key = `${clean}:${validAlias || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    tables.push(validAlias ? { name: clean, alias: validAlias } : { name: clean });
  };

  // Match FROM tbl [AS] alias, JOIN tbl [AS] alias
  const sourceText = fromSection ? `FROM ${fromSection}` : stmt;
  const fromJoinRegex = /\b(?:FROM|JOIN)\s+([A-Za-z_"][A-Za-z0-9_".]*(?:\.[A-Za-z_"][A-Za-z0-9_"]*)?)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  let m: RegExpExecArray | null;
  while ((m = fromJoinRegex.exec(sourceText)) !== null) {
    addTable(m[1]!, m[2]);
  }

  // UPDATE tbl [AS] alias
  const updMatch = stmt.match(/^\s*UPDATE\s+([A-Za-z_"][A-Za-z0-9_".]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/i);
  if (updMatch) addTable(updMatch[1]!, updMatch[2]);

  // DELETE FROM tbl [AS] alias
  const delMatch = stmt.match(/^\s*DELETE\s+FROM\s+([A-Za-z_"][A-Za-z0-9_".]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/i);
  if (delMatch) addTable(delMatch[1]!, delMatch[2]);

  return tables;
}

function splitTopLevelLogical(whereClause: string): Array<{ op: 'AND' | 'OR'; expr: string }> {
  const parts: Array<{ op: 'AND' | 'OR'; expr: string }> = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  let nextOp: 'AND' | 'OR' = 'AND';

  for (let i = 0; i < whereClause.length; i++) {
    const ch = whereClause[i]!;
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    if (depth !== 0) continue;

    if (i === 0 || !/[A-Za-z0-9_]/.test(whereClause[i - 1]!)) {
      const andMatch = whereClause.slice(i).match(/^(AND)\b/i);
      const orMatch = whereClause.slice(i).match(/^(OR)\b/i);
      if (andMatch) {
        const piece = whereClause.slice(start, i).trim();
        if (piece) parts.push({ op: nextOp, expr: piece });
        nextOp = 'AND';
        i += 2;
        start = i + 1;
      } else if (orMatch) {
        const piece = whereClause.slice(start, i).trim();
        if (piece) parts.push({ op: nextOp, expr: piece });
        nextOp = 'OR';
        i += 1;
        start = i + 1;
      }
    }
  }
  const tail = whereClause.slice(start).trim();
  if (tail) parts.push({ op: nextOp, expr: tail });

  // Mark branch following OR as OR as well
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i + 1]!.op === 'OR') {
      parts[i]!.op = 'OR';
    }
  }
  return parts;
}

function parseSinglePredicate(rawExpr: string, isOrBranch: boolean): QueryPredicate[] {
  const expr = rawExpr.replace(/^\((.*)\)$/s, '$1').trim();
  if (!expr) return [];

  // If parenthesized inner expression contains AND/OR, recurse
  if (/^\(/.test(rawExpr.trim()) && /\b(AND|OR)\b/i.test(expr)) {
    const nested = splitTopLevelLogical(expr);
    if (nested.length > 1) {
      return nested.flatMap((n) => parseSinglePredicate(n.expr, isOrBranch || n.op === 'OR'));
    }
  }

  // Function-wrapped column predicate: e.g. LOWER(u.email) = $1, DATE(created_at) = '2026-01-01', COALESCE(status, 'open') = 'open'
  const fnMatch = expr.match(
    /^([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(?:(?:YEAR|MONTH|DAY|EPOCH)\s+FROM\s+)?(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*,\s*[^)]*)?\)\s*(=|!=|<>|>=|<=|>|<|IN\b|LIKE\b|ILIKE\b|IS\b)/i
  );
  if (fnMatch) {
    const fnName = fnMatch[1]!.toLowerCase();
    const alias = fnMatch[2]?.toLowerCase();
    const col = fnMatch[3]!.toLowerCase();
    const op = fnMatch[4]!.toUpperCase();
    if (fnName === 'to_tsvector') {
      return [
        {
          ...(alias ? { tableAlias: alias } : {}),
          column: col,
          kind: 'fts',
          operator: '@@',
          expression: expr,
          isOrBranch,
          lineOffset: 0,
        },
      ];
    }
    if (NON_SARGABLE_FUNCS.has(fnName)) {
      return [
        {
          ...(alias ? { tableAlias: alias } : {}),
          column: col,
          kind: 'expr',
          operator: op,
          expression: expr,
          wrappedFunction: fnName,
          isOrBranch,
          lineOffset: 0,
        },
      ];
    }
  }

  // CAST(col AS ...) = ... or col::text = ...
  const castMatch = expr.match(
    /^(?:CAST\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s+AS\s+[^)]+\)|(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)::[A-Za-z0-9_]+)\s*(=|!=|<>|>=|<=|>|<|LIKE\b|ILIKE\b)/i
  );
  if (castMatch) {
    const alias = (castMatch[1] || castMatch[3])?.toLowerCase();
    const col = (castMatch[2] || castMatch[4])!.toLowerCase();
    return [
      {
        ...(alias ? { tableAlias: alias } : {}),
        column: col,
        kind: 'expr',
        operator: castMatch[5]!.toUpperCase(),
        expression: expr,
        wrappedFunction: 'cast',
        isOrBranch,
        lineOffset: 0,
      },
    ];
  }

  // Full-text search: tsv @@ ...
  const ftsMatch = expr.match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*@@\s*/);
  if (ftsMatch) {
    return [
      {
        ...(ftsMatch[1] ? { tableAlias: ftsMatch[1].toLowerCase() } : {}),
        column: ftsMatch[2]!.toLowerCase(),
        kind: 'fts',
        operator: '@@',
        expression: expr,
        isOrBranch,
        lineOffset: 0,
      },
    ];
  }

  // LIKE / ILIKE
  const likeMatch = expr.match(
    /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s+(?:NOT\s+)?(ILIKE|LIKE)\s+(.+)$/i
  );
  if (likeMatch) {
    const alias = likeMatch[1]?.toLowerCase();
    const col = likeMatch[2]!.toLowerCase();
    const op = likeMatch[3]!.toUpperCase();
    const rhs = likeMatch[4]!.trim();
    const hasLeadingWildcard =
      /^['"]%|^['"]_|%\s*\|\||concat\s*\(/i.test(rhs) ||
      (!rhs.startsWith("'") && /\bILIKE\b/i.test(op));
    const kind: PredicateKind = hasLeadingWildcard ? 'like_contains' : 'like_prefix';
    return [
      {
        ...(alias ? { tableAlias: alias } : {}),
        column: col,
        kind,
        operator: op,
        expression: expr,
        isOrBranch,
        lineOffset: 0,
      },
    ];
  }

  // IS [NOT] NULL
  const isNullMatch = expr.match(
    /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s+IS\s+(?:NOT\s+)?NULL\b/i
  );
  if (isNullMatch) {
    return [
      {
        ...(isNullMatch[1] ? { tableAlias: isNullMatch[1].toLowerCase() } : {}),
        column: isNullMatch[2]!.toLowerCase(),
        kind: 'is_null',
        operator: 'IS NULL',
        expression: expr,
        isOrBranch,
        lineOffset: 0,
      },
    ];
  }

  // BETWEEN
  const betweenMatch = expr.match(
    /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s+BETWEEN\s+/i
  );
  if (betweenMatch) {
    return [
      {
        ...(betweenMatch[1] ? { tableAlias: betweenMatch[1].toLowerCase() } : {}),
        column: betweenMatch[2]!.toLowerCase(),
        kind: 'range',
        operator: 'BETWEEN',
        expression: expr,
        isOrBranch,
        lineOffset: 0,
      },
    ];
  }

  // IN (...) or = ANY(...)
  const inMatch = expr.match(
    /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s+(?:(IN)\s*\(|=\s*ANY\s*\()/i
  );
  if (inMatch) {
    return [
      {
        ...(inMatch[1] ? { tableAlias: inMatch[1].toLowerCase() } : {}),
        column: inMatch[2]!.toLowerCase(),
        kind: 'in',
        operator: inMatch[3] ? 'IN' : '= ANY',
        expression: expr,
        isOrBranch,
        lineOffset: 0,
      },
    ];
  }

  // Simple binary comparison: col op rhs (including arithmetic like col + 1 > 5)
  const arithMatch = expr.match(
    /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*[+\-*/]\s*\S+\s*(=|>=|<=|>|<|!=|<>)/
  );
  if (arithMatch) {
    return [
      {
        ...(arithMatch[1] ? { tableAlias: arithMatch[1].toLowerCase() } : {}),
        column: arithMatch[2]!.toLowerCase(),
        kind: 'expr',
        operator: arithMatch[3]!,
        expression: expr,
        wrappedFunction: 'arithmetic',
        isOrBranch,
        lineOffset: 0,
      },
    ];
  }

  const cmpMatch = expr.match(
    /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(=|>=|<=|>|<|!=|<>)\s*(.+)$/
  );
  if (cmpMatch) {
    const alias = cmpMatch[1]?.toLowerCase();
    const col = cmpMatch[2]!.toLowerCase();
    const op = cmpMatch[3]!;
    if (!SQL_KEYWORDS.has(col)) {
      const kind: PredicateKind = op === '=' ? 'eq' : 'range';
      return [
        {
          ...(alias ? { tableAlias: alias } : {}),
          column: col,
          kind,
          operator: op,
          expression: expr,
          isOrBranch,
          lineOffset: 0,
        },
      ];
    }
  }

  return [];
}

function parseOrderBy(orderBySection: string): OrderBySpec[] {
  if (!orderBySection) return [];
  const specs: OrderBySpec[] = [];
  for (const part of orderBySection.split(',')) {
    const cleaned = part.trim();
    const m = cleaned.match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)(?:\s+(ASC|DESC))?/i);
    if (!m) continue;
    const col = m[2]!.toLowerCase();
    if (SQL_KEYWORDS.has(col)) continue;
    specs.push({
      ...(m[1] ? { tableAlias: m[1].toLowerCase() } : {}),
      column: col,
      direction: (m[3]?.toUpperCase() === 'DESC' ? 'DESC' : 'ASC'),
    });
  }
  return specs;
}

/**
 * Parses a SQL query string into structural metadata (tables, predicates, orderBy, pagination, hazards).
 */
export function parseSqlQuery(
  rawSql: string,
  meta: { file: string; line: number; column: number; sourceKind: ParsedSqlQuery['sourceKind'] }
): ParsedSqlQuery {
  const normalized = rawSql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
  const upperStart = normalized.toUpperCase();

  let kind: ParsedSqlQuery['kind'] = 'OTHER';
  if (/^WITH\b/.test(upperStart)) kind = 'CTE';
  else if (/^SELECT\b/.test(upperStart)) kind = 'SELECT';
  else if (/^INSERT\b/.test(upperStart)) kind = 'INSERT';
  else if (/^UPDATE\b/.test(upperStart)) kind = 'UPDATE';
  else if (/^DELETE\b/.test(upperStart)) kind = 'DELETE';

  // For CTEs, locate main trailing SELECT if present
  const mainSql = normalized;
  const bounds = extractClauseBounds(mainSql);
  const tables = extractTablesFromStatement(mainSql, bounds.fromSection);

  const logicalParts = bounds.whereSection ? splitTopLevelLogical(bounds.whereSection) : [];
  const predicates = logicalParts.flatMap((p) => parseSinglePredicate(p.expr, p.op === 'OR'));
  const orderBy = parseOrderBy(bounds.orderBySection);

  const orCols = new Set(predicates.filter((p) => p.isOrBranch).map((p) => p.column));
  const hasOrAcrossColumns = orCols.size >= 2;
  const hasNotInSubquery = /\bNOT\s+IN\s*\(\s*SELECT\b/i.test(normalized);
  const hasSelectStar =
    kind === 'SELECT' &&
    /(?:^|\bSELECT\s+)(?:DISTINCT\s+)?(?:\*|[A-Za-z_][A-Za-z0-9_]*\.\*)(?:\s*,|\s+FROM\b)/i.test(normalized);

  const result: ParsedSqlQuery = {
    kind,
    rawSql,
    file: meta.file,
    line: meta.line,
    column: meta.column,
    tables,
    predicates,
    orderBy,
    hasSelectStar,
    hasNotInSubquery,
    hasOrAcrossColumns,
    sourceKind: meta.sourceKind,
  };
  if (bounds.limitValue !== undefined) result.limit = bounds.limitValue;
  if (bounds.offsetValue !== undefined) result.offset = bounds.offsetValue;
  return result;
}
