import { makeFingerprint } from './fingerprint.js';
import { resolveTableName } from './schema.js';
import {
  Finding,
  FixProposal,
  IndexDef,
  OrderBySpec,
  ParsedSqlQuery,
  QueryPredicate,
  SchemaCatalog,
  TableDef,
} from './types.js';

export interface QueryMatchResult {
  findings: Finding[];
  fixes: FixProposal[];
}

function resolvePredicateTable(
  pred: QueryPredicate,
  query: ParsedSqlQuery,
  catalog: SchemaCatalog
): TableDef | undefined {
  if (pred.tableAlias) {
    const matchAlias = query.tables.find((t) => t.alias === pred.tableAlias || t.name === pred.tableAlias);
    if (matchAlias) return resolveTableName(catalog, matchAlias.name);
  }
  if (query.tables.length === 1) {
    return resolveTableName(catalog, query.tables[0]!.name);
  }
  for (const t of query.tables) {
    const tbl = resolveTableName(catalog, t.name);
    if (tbl && tbl.columns.has(pred.column)) return tbl;
  }
  return query.tables[0] ? resolveTableName(catalog, query.tables[0].name) : undefined;
}

function hasTrigramOrFtsIndex(table: TableDef | undefined, column: string, requireFts: boolean): boolean {
  if (!table) return false;
  return table.indexes.some((idx) => {
    if (idx.method !== 'gin' && idx.method !== 'gist') return false;
    return idx.columns.some((c) => {
      if (c.name !== column) return false;
      if (requireFts) return true;
      return !c.opclass || c.opclass.includes('trgm');
    });
  });
}

function hasExpressionIndex(
  table: TableDef | undefined,
  column: string,
  wrappedFunction: string | undefined
): boolean {
  if (!table || !wrappedFunction) return false;
  const expectedExpr = `${wrappedFunction.toLowerCase()}(${column.toLowerCase()})`;
  return table.indexes.some((idx) =>
    idx.columns.some((c) => c.expression && c.expression.replace(/\s+/g, '') === expectedExpr)
  );
}

function isUniqueSingleEquality(table: TableDef | undefined, eqCols: string[]): boolean {
  if (!table || eqCols.length === 0) return false;
  return table.indexes.some((idx) => {
    if (!idx.unique || idx.columns.length === 0) return false;
    return idx.columns.every((c) => eqCols.includes(c.name));
  });
}

function indexSatisfiesEsr(
  idx: IndexDef,
  eqCols: string[],
  orderCols: OrderBySpec[],
  rangeCols: string[]
): boolean {
  if (idx.method !== 'btree' || idx.whereClause) return false;
  const idxCols = idx.columns;
  if (idxCols.length === 0) return false;

  // All equality columns must appear in the contiguous prefix (any order among equalities)
  let pos = 0;
  const eqSet = new Set(eqCols);
  const matchedEq = new Set<string>();
  while (pos < idxCols.length && matchedEq.size < eqSet.size) {
    const col = idxCols[pos]!;
    if (col.expression || !eqSet.has(col.name)) break;
    matchedEq.add(col.name);
    pos++;
  }
  if (matchedEq.size < eqSet.size) return false;

  // Next, sort columns (unless covered by equality) must appear in exact order with consistent direction
  const remainingOrder = orderCols.filter((o) => !eqSet.has(o.column));
  if (remainingOrder.length > 0) {
    if (pos + remainingOrder.length > idxCols.length) return false;
    let directionFlip: boolean | null = null;
    for (let i = 0; i < remainingOrder.length; i++) {
      const ord = remainingOrder[i]!;
      const idxCol = idxCols[pos + i]!;
      if (idxCol.expression || idxCol.name !== ord.column) return false;
      const idxDir = idxCol.direction || 'ASC';
      const sameDir = idxDir === ord.direction;
      if (directionFlip === null) directionFlip = !sameDir;
      else if (directionFlip !== !sameDir) return false;
    }
    pos += remainingOrder.length;
  }

  // Range columns must appear either in the remaining prefix (when no sort) or right after equalities/sort
  for (const rCol of rangeCols) {
    if (eqSet.has(rCol) || remainingOrder.some((o) => o.column === rCol)) continue;
    if (pos >= idxCols.length) return false;
    if (idxCols[pos]!.name !== rCol) return false;
    pos++;
  }

  return true;
}

function isJoinEqualityPredicate(pred: QueryPredicate, query: ParsedSqlQuery): boolean {
  if (pred.kind !== 'eq' || query.tables.length < 2) return false;
  const parts = pred.expression.split('=').map((s) => s.trim());
  if (parts.length !== 2) return false;
  const rhs = parts[1]!;
  // rhs looks like alias.col (and not $1 / literal)
  return /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(rhs);
}

/**
 * Evaluates parsed SQL and ORM queries against the discovered SchemaCatalog.
 */
export function matchQueriesAgainstSchema(
  queries: ParsedSqlQuery[],
  catalog: SchemaCatalog
): QueryMatchResult {
  const findings: Finding[] = [];
  const fixes: FixProposal[] = [];

  for (const q of queries) {
    const primaryTableName = q.tables[0]?.name;
    const primaryTable = primaryTableName ? resolveTableName(catalog, primaryTableName) : undefined;
    const tableDisplay = primaryTable?.name || primaryTableName || 'target_table';

    // 1. SG-IDX-002: Leading-wildcard LIKE / ILIKE / contains / FTS without GIN index
    for (const pred of q.predicates) {
      if (pred.kind === 'like_contains' || pred.kind === 'fts') {
        const tbl = resolvePredicateTable(pred, q, catalog);
        const tblName = tbl?.name || tableDisplay;
        const requireFts = pred.kind === 'fts';
        if (!hasTrigramOrFtsIndex(tbl, pred.column, requireFts)) {
          const idxName = `idx_${tblName}_${pred.column}_${requireFts ? 'fts' : 'trgm'}`;
          const sql = requireFts
            ? `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tblName} USING gin (${pred.column});`
            : `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tblName} USING gin (${pred.column} gin_trgm_ops);`;

          findings.push({
            ruleId: 'SG-IDX-002',
            category: 'index',
            severity: 'critical',
            file: q.file,
            line: q.line,
            column: q.column,
            message: `Substring/pattern filter on "${tblName}.${pred.column}" (${pred.operator}) lacks a GIN ${requireFts ? 'FTS' : 'pg_trgm'} index`,
            evidence: pred.expression.slice(0, 140),
            remediation: requireFts
              ? `Create a GIN full-text index on "${tblName}.${pred.column}".`
              : `Enable pg_trgm and add a GIN (gin_trgm_ops) index on "${tblName}.${pred.column}", or switch to prefix/tsvector search.`,
            suggestedSql: sql,
            fingerprint: makeFingerprint(['SG-IDX-002', tblName, pred.column, q.file, q.line]),
          });

          if (!requireFts) {
            fixes.push({
              id: `ext-pg-trgm`,
              kind: 'create_extension',
              sql: `CREATE EXTENSION IF NOT EXISTS pg_trgm;`,
              rationale: 'Required by gin_trgm_ops trigram indexes for fast ILIKE/contains searches.',
              ruleIds: ['SG-IDX-002'],
            });
          }
          fixes.push({
            id: idxName,
            kind: 'create_index',
            table: tblName,
            indexName: idxName,
            method: 'gin',
            columns: [pred.column],
            sql,
            rationale: `Eliminates full sequential scan for ${pred.operator} on ${tblName}.${pred.column}.`,
            ruleIds: ['SG-IDX-002'],
          });
        }
      }
    }

    // 2. SG-IDX-003: Non-sargable predicate (LOWER(col), DATE(col), COALESCE(col), etc.)
    for (const pred of q.predicates) {
      if (pred.kind === 'expr') {
        const tbl = resolvePredicateTable(pred, q, catalog);
        const tblName = tbl?.name || tableDisplay;
        if (!hasExpressionIndex(tbl, pred.column, pred.wrappedFunction)) {
          const fn = (pred.wrappedFunction || 'expr').toLowerCase();
          const idxName = `idx_${tblName}_${fn}_${pred.column}`;
          const sql =
            fn === 'date'
              ? `-- Rewrite to sargable range: ${pred.column} >= $1::date AND ${pred.column} < ($1::date + INTERVAL '1 day')`
              : fn === 'arithmetic' || fn === 'cast'
              ? `-- Rewrite predicate so "${pred.column}" stands unwrapped on the left-hand side of the comparison`
              : `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tblName} ((${fn}(${pred.column})));`;

          findings.push({
            ruleId: 'SG-IDX-003',
            category: 'index',
            severity: 'high',
            file: q.file,
            line: q.line,
            column: q.column,
            message: `Non-sargable ${fn.toUpperCase()}() predicate on "${tblName}.${pred.column}" bypasses B-tree indexes`,
            evidence: pred.expression.slice(0, 140),
            remediation:
              fn === 'date' || fn === 'extract'
                ? `Rewrite to a half-open timestamp range (${pred.column} >= start AND ${pred.column} < end) so a standard B-tree index applies.`
                : `Unwrap "${pred.column}" from ${fn.toUpperCase()}() or add a matching expression index.`,
            suggestedSql: sql,
            fingerprint: makeFingerprint(['SG-IDX-003', tblName, pred.column, fn, q.file, q.line]),
          });

          if (!sql.startsWith('--')) {
            fixes.push({
              id: idxName,
              kind: 'create_index',
              table: tblName,
              indexName: idxName,
              method: 'btree',
              columns: [`${fn}(${pred.column})`],
              sql,
              rationale: `Matches ${fn}(${pred.column}) expression predicates without sequential scans.`,
              ruleIds: ['SG-IDX-003'],
            });
          }
        }
      }
    }

    // 3. SG-IDX-004: ESR Composite Index Alignment
    if (q.kind === 'SELECT' || q.kind === 'UPDATE' || q.kind === 'DELETE') {
      const targetTables = q.tables.length > 0 ? q.tables : [];
      if (targetTables.length > 0 && primaryTableName) {
        const tablePredicates = q.predicates.filter((p) => {
          if (isJoinEqualityPredicate(p, q)) return false;
          if (!p.tableAlias) return true;
          const resolved = resolvePredicateTable(p, q, catalog);
          return !resolved || resolved.name === tableDisplay;
        });

        const eqCols = [...new Set(tablePredicates.filter((p) => p.kind === 'eq' || p.kind === 'in').map((p) => p.column))];
        const rangeCols = [
          ...new Set(
            tablePredicates
              .filter((p) => p.kind === 'range' || p.kind === 'like_prefix')
              .map((p) => p.column)
          ),
        ];
        const orderCols = q.orderBy.filter((o) => {
          if (!o.tableAlias) return true;
          const m = q.tables.find((t) => t.alias === o.tableAlias || t.name === o.tableAlias);
          return !m || m.name === tableDisplay;
        });

        const needsBtreePlan =
          (eqCols.length > 0 || rangeCols.length > 0 || (orderCols.length > 0 && q.limit !== undefined)) &&
          !isUniqueSingleEquality(primaryTable, eqCols);

        if (needsBtreePlan && !q.hasOrAcrossColumns) {
          const hasMatch = primaryTable
            ? primaryTable.indexes.some((idx) => indexSatisfiesEsr(idx, eqCols, orderCols, rangeCols))
            : false;

          // Only report missing ESR index when we know the schema table OR query combines >= 2 ESR dimensions
          // (e.g., eq+orderBy, eq+range, or >=2 eq) so unknown small ad-hoc queries don't noise-spam.
          const isComplexQuery =
            eqCols.length + rangeCols.length + orderCols.length >= 2 || primaryTable !== undefined;

          if (!hasMatch && isComplexQuery && (eqCols.length + orderCols.length + rangeCols.length) > 0) {
            const orderedCols: string[] = [];
            const colSpecs: string[] = [];
            const seen = new Set<string>();

            for (const c of eqCols) {
              if (!seen.has(c)) {
                seen.add(c);
                orderedCols.push(c);
                colSpecs.push(c);
              }
            }
            for (const o of orderCols) {
              if (!seen.has(o.column)) {
                seen.add(o.column);
                orderedCols.push(o.column);
                colSpecs.push(o.direction === 'DESC' ? `${o.column} DESC` : o.column);
              }
            }
            for (const r of rangeCols) {
              if (!seen.has(r)) {
                seen.add(r);
                orderedCols.push(r);
                colSpecs.push(r);
              }
            }

            if (orderedCols.length > 0) {
              const idxName = `idx_${tableDisplay}_${orderedCols.join('_')}`;
              const sql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tableDisplay} (${colSpecs.join(', ')});`;
              const existingSummary =
                primaryTable && primaryTable.indexes.length > 0
                  ? primaryTable.indexes
                      .map((i) => `${i.name}(${i.columns.map((c) => c.name).join(', ')})`)
                      .join('; ')
                  : 'none';

              findings.push({
                ruleId: 'SG-IDX-004',
                category: 'index',
                severity: 'high',
                file: q.file,
                line: q.line,
                column: q.column,
                message: `Query on "${tableDisplay}" lacks an Equality-Sort-Range (ESR) aligned index (${colSpecs.join(', ')})`,
                evidence: `Existing indexes: ${existingSummary} | Query: ${q.rawSql.replace(/\s+/g, ' ').slice(0, 100)}`,
                remediation: `Add composite B-tree index (${colSpecs.join(', ')}) following Equality -> Sort -> Range column order.`,
                suggestedSql: sql,
                fingerprint: makeFingerprint(['SG-IDX-004', tableDisplay, colSpecs.join(','), q.file, q.line]),
              });

              fixes.push({
                id: idxName,
                kind: 'create_index',
                table: tableDisplay,
                indexName: idxName,
                method: 'btree',
                columns: orderedCols,
                sql,
                rationale: `Satisfies Equality (${eqCols.join(', ') || '-'}), Sort (${orderCols.map((o) => o.column).join(', ') || '-'}), Range (${rangeCols.join(', ') || '-'}).`,
                ruleIds: ['SG-IDX-004'],
              });
            }
          }
        }
      }
    }

    // 4. SG-QRY-002: Deep OFFSET pagination
    if (q.offset !== undefined && (q.offset === 'param' || q.offset >= 100)) {
      findings.push({
        ruleId: 'SG-QRY-002',
        category: 'query',
        severity: 'medium',
        file: q.file,
        line: q.line,
        column: q.column,
        message: `Deep OFFSET pagination (${q.offset === 'param' ? 'parameterized' : q.offset}) on "${tableDisplay}" scans and discards prior rows`,
        evidence: q.rawSql.replace(/\s+/g, ' ').slice(0, 140),
        remediation: 'Replace OFFSET with keyset/cursor pagination using an indexed tuple: WHERE (sort_col, id) < ($1, $2) ORDER BY sort_col DESC, id DESC LIMIT $3.',
        fingerprint: makeFingerprint(['SG-QRY-002', tableDisplay, q.file, q.line]),
      });
    }

    // 5. SG-QRY-003: SELECT * blocking Index-Only Scans
    if (q.hasSelectStar && (q.sourceKind !== 'sql' || q.predicates.length > 0 || q.orderBy.length > 0)) {
      findings.push({
        ruleId: 'SG-QRY-003',
        category: 'query',
        severity: 'low',
        file: q.file,
        line: q.line,
        column: q.column,
        message: `SELECT * on "${tableDisplay}" prevents Index-Only Scans and pulls unnecessary columns`,
        evidence: q.rawSql.replace(/\s+/g, ' ').slice(0, 140),
        remediation: 'Select only the required columns (or include small projected columns in a covering INCLUDE index).',
        fingerprint: makeFingerprint(['SG-QRY-003', tableDisplay, q.file, q.line]),
      });
    }

    // 6. SG-QRY-004: NOT IN (SELECT ...) nullability trap or unbounded list scan
    if (q.hasNotInSubquery) {
      findings.push({
        ruleId: 'SG-QRY-004',
        category: 'query',
        severity: 'medium',
        file: q.file,
        line: q.line,
        column: q.column,
        message: `NOT IN (SELECT ...) on "${tableDisplay}" silently returns 0 rows if the subquery yields any NULL`,
        evidence: q.rawSql.replace(/\s+/g, ' ').slice(0, 140),
        remediation: 'Rewrite to NOT EXISTS (SELECT 1 FROM ... WHERE ...) or filter IS NOT NULL inside the subquery.',
        fingerprint: makeFingerprint(['SG-QRY-004', 'not-in', tableDisplay, q.file, q.line]),
      });
    } else if (
      q.kind === 'SELECT' &&
      q.sourceKind !== 'sql' &&
      q.limit === undefined &&
      !isUniqueSingleEquality(primaryTable, q.predicates.filter((p) => p.kind === 'eq').map((p) => p.column)) &&
      (q.predicates.length > 0 || q.orderBy.length > 0)
    ) {
      findings.push({
        ruleId: 'SG-QRY-004',
        category: 'query',
        severity: 'medium',
        file: q.file,
        line: q.line,
        column: q.column,
        message: `Unbounded list query on "${tableDisplay}" has no LIMIT clause`,
        evidence: q.rawSql.replace(/\s+/g, ' ').slice(0, 140),
        remediation: 'Add an explicit LIMIT / take bound or paginate with keyset cursors.',
        fingerprint: makeFingerprint(['SG-QRY-004', 'unbounded', tableDisplay, q.file, q.line]),
      });
    }

    // 7. SG-QRY-005: Cross-column OR filter
    if (q.hasOrAcrossColumns) {
      const orCols = [...new Set(q.predicates.filter((p) => p.isOrBranch).map((p) => p.column))];
      findings.push({
        ruleId: 'SG-QRY-005',
        category: 'query',
        severity: 'medium',
        file: q.file,
        line: q.line,
        column: q.column,
        message: `Cross-column OR across (${orCols.join(', ')}) on "${tableDisplay}" risks BitmapOr or Seq Scan fallback`,
        evidence: q.rawSql.replace(/\s+/g, ' ').slice(0, 140),
        remediation: `Index each branch column (${orCols.join(', ')}) or rewrite into UNION ALL over separate indexed queries.`,
        fingerprint: makeFingerprint(['SG-QRY-005', tableDisplay, orCols.join(','), q.file, q.line]),
      });
    }
  }

  return { findings, fixes };
}
