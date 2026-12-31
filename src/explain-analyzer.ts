import { makeFingerprint } from './fingerprint.js';
import { computeScore, countBySeverity, evaluateGatePass, TOOL_VERSION } from './rules.js';
import { ExplainPlanNode, ExplainReport, Finding, FixProposal, Severity } from './types.js';

interface RawExplainWrapper {
  Plan?: ExplainPlanNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
}

function extractFilterColumns(filterText: string | undefined): {
  columns: string[];
  hasContainsLike: boolean;
} {
  if (!filterText) return { columns: [], hasContainsLike: false };
  const hasContainsLike = /~~\*?\s*['"]?%/i.test(filterText) || /\bILIKE\b/i.test(filterText);
  const cols: string[] = [];
  const seen = new Set<string>();
  const colRegex = /\b([a-z_][a-z0-9_]*)\s*(?:=|~~\*?|>=|<=|>|<|IS\b)/gi;
  let m: RegExpExecArray | null;
  while ((m = colRegex.exec(filterText)) !== null) {
    const c = m[1]!.toLowerCase();
    if (c === 'and' || c === 'or' || c === 'not' || c === 'null') continue;
    if (!seen.has(c)) {
      seen.add(c);
      cols.push(c);
    }
  }
  return { columns: cols, hasContainsLike };
}

/**
 * Analyzes PostgreSQL EXPLAIN (FORMAT JSON) / EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) output.
 */
export function analyzeExplainJson(
  rawJson: string,
  sourceFile: string,
  options: { failOn?: Severity | 'none'; minScore?: number } = {}
): ExplainReport {
  const parsed = JSON.parse(rawJson) as RawExplainWrapper | RawExplainWrapper[];
  const wrapper = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!wrapper || !wrapper.Plan) {
    throw new Error(`Invalid PostgreSQL EXPLAIN JSON in "${sourceFile}": missing top-level "Plan" object.`);
  }

  const findings: Finding[] = [];
  const fixes: FixProposal[] = [];
  let nodeCount = 0;

  function walk(node: ExplainPlanNode, pathIdx: string, parentNode?: ExplainPlanNode): void {
    nodeCount += 1;
    const nodeType = node['Node Type'] || 'Unknown';
    const relation = node['Relation Name'] || node['Alias'] || 'unknown_relation';
    const loops = typeof node['Actual Loops'] === 'number' ? node['Actual Loops'] : 1;
    const actualRows = typeof node['Actual Rows'] === 'number' ? node['Actual Rows'] : undefined;
    const planRows = typeof node['Plan Rows'] === 'number' ? node['Plan Rows'] : 0;
    const removedFilter = typeof node['Rows Removed by Filter'] === 'number' ? node['Rows Removed by Filter'] : 0;
    const removedRecheck =
      typeof node['Rows Removed by Index Recheck'] === 'number' ? node['Rows Removed by Index Recheck'] : 0;
    const heapFetches = typeof node['Heap Fetches'] === 'number' ? node['Heap Fetches'] : 0;

    // 1. SG-EXP-001: Costly Seq Scan
    if (nodeType === 'Seq Scan') {
      const effectiveRows = actualRows !== undefined ? actualRows + removedFilter : planRows;
      const totalRead = effectiveRows * loops;
      const discardRatio =
        actualRows !== undefined && actualRows + removedFilter > 0
          ? removedFilter / (actualRows + removedFilter)
          : 0;
      const hasFilter = Boolean(node.Filter);

      if (totalRead >= 1000 || (hasFilter && discardRatio >= 0.7 && totalRead >= 200)) {
        const { columns, hasContainsLike } = extractFilterColumns(node.Filter);
        let suggestedSql: string | undefined;
        if (columns.length > 0 && relation !== 'unknown_relation') {
          if (hasContainsLike) {
            const col = columns[0]!;
            const idxName = `idx_${relation}_${col}_trgm`;
            suggestedSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${relation} USING gin (${col} gin_trgm_ops);`;
            fixes.push({
              id: 'ext-pg-trgm',
              kind: 'create_extension',
              sql: 'CREATE EXTENSION IF NOT EXISTS pg_trgm;',
              rationale: 'Required for gin_trgm_ops substring search index.',
              ruleIds: ['SG-EXP-001'],
            });
            fixes.push({
              id: idxName,
              kind: 'create_index',
              table: relation,
              indexName: idxName,
              method: 'gin',
              columns: [col],
              sql: suggestedSql,
              rationale: `Replaces Seq Scan filtering ${removedFilter} rows on ${relation}.`,
              ruleIds: ['SG-EXP-001'],
            });
          } else {
            const idxName = `idx_${relation}_${columns.join('_')}`;
            suggestedSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${relation} (${columns.join(', ')});`;
            fixes.push({
              id: idxName,
              kind: 'create_index',
              table: relation,
              indexName: idxName,
              method: 'btree',
              columns,
              sql: suggestedSql,
              rationale: `Targets Seq Scan filter "${node.Filter}" on ${relation}.`,
              ruleIds: ['SG-EXP-001'],
            });
          }
        }

        const severity: Severity = totalRead >= 5000 || discardRatio >= 0.85 ? 'critical' : 'high';
        findings.push({
          ruleId: 'SG-EXP-001',
          category: 'explain',
          severity,
          file: sourceFile,
          line: 1,
          column: 1,
          message: `Seq Scan on "${relation}" touched ${totalRead} rows (Filter discarded ${Math.round(discardRatio * 100)}%)`,
          evidence: `${nodeType} on ${relation}${node.Filter ? ` | Filter: ${node.Filter}` : ''} | cost=${node['Total Cost'] ?? '?'}`,
          remediation: suggestedSql
            ? `Create index: ${suggestedSql}`
            : `Add a selective index covering the predicate on "${relation}".`,
          ...(suggestedSql ? { suggestedSql } : {}),
          fingerprint: makeFingerprint(['SG-EXP-001', sourceFile, relation, pathIdx]),
        });
      }
    }

    // 2. SG-EXP-002: Nested Loop amplification
    if (parentNode && parentNode['Node Type'] === 'Nested Loop' && loops >= 50 && (actualRows ?? planRows) >= 1) {
      const innerTotal = (actualRows ?? planRows) * loops;
      if (nodeType === 'Seq Scan' || innerTotal >= 5000 || loops >= 200) {
        findings.push({
          ruleId: 'SG-EXP-002',
          category: 'explain',
          severity: nodeType === 'Seq Scan' ? 'critical' : 'high',
          file: sourceFile,
          line: 1,
          column: 1,
          message: `Nested Loop amplified inner ${nodeType} on "${relation}" across ${loops} loops (${innerTotal} rows)`,
          evidence: `Actual Loops=${loops}, Actual Rows/loop=${actualRows ?? planRows}, Cond=${node['Index Cond'] || node.Filter || 'none'}`,
          remediation: `Index the inner join key on "${relation}" or run ANALYZE so the planner can pick a Hash/Merge Join.`,
          fingerprint: makeFingerprint(['SG-EXP-002', sourceFile, relation, pathIdx]),
        });
      }
    }

    // 3. SG-EXP-003: External disk sort or Hash spill
    const sortMethod = String(node['Sort Method'] || '');
    const sortSpaceType = String(node['Sort Space Type'] || '');
    const hashBatches = typeof node['Hash Batches'] === 'number' ? node['Hash Batches'] : 1;
    if (/external/i.test(sortMethod) || /^disk$/i.test(sortSpaceType)) {
      const sortKey = (node['Sort Key'] || []).join(', ');
      findings.push({
        ruleId: 'SG-EXP-003',
        category: 'explain',
        severity: 'high',
        file: sourceFile,
        line: 1,
        column: 1,
        message: `Sort spilled to disk (${sortMethod}, ${node['Sort Space Used'] ?? '?'} kB) on [${sortKey}]`,
        evidence: `Sort Space Type=${sortSpaceType}, Sort Key=[${sortKey}]`,
        remediation: `Satisfy ORDER BY (${sortKey}) with an ESR composite index or increase session work_mem.`,
        fingerprint: makeFingerprint(['SG-EXP-003', sourceFile, 'sort', pathIdx]),
      });
    } else if (hashBatches > 1) {
      findings.push({
        ruleId: 'SG-EXP-003',
        category: 'explain',
        severity: 'medium',
        file: sourceFile,
        line: 1,
        column: 1,
        message: `Hash Join/Aggregate spilled across ${hashBatches} batches (work_mem exceeded)`,
        evidence: `Node=${nodeType}, Hash Batches=${hashBatches}`,
        remediation: 'Filter rows earlier with selective indexes or raise work_mem for this workload.',
        fingerprint: makeFingerprint(['SG-EXP-003', sourceFile, 'hash', pathIdx]),
      });
    }

    // 4. SG-EXP-004: Cardinality misestimation >= 10x on relation-backed scan/join nodes
    if (actualRows !== undefined && relation !== 'unknown_relation' && (actualRows + planRows) >= 100) {
      const denom = Math.max(1, Math.min(actualRows, planRows));
      const numer = Math.max(actualRows, planRows);
      const skew = numer / denom;
      if (skew >= 10) {
        const sql = relation !== 'unknown_relation' ? `ANALYZE ${relation};` : undefined;
        if (sql) {
          fixes.push({
            id: `analyze-${relation}`,
            kind: 'maintenance',
            table: relation,
            sql,
            rationale: `Refreshes pg_statistic histograms after ${Math.round(skew)}x row-estimate skew.`,
            ruleIds: ['SG-EXP-004'],
          });
        }
        findings.push({
          ruleId: 'SG-EXP-004',
          category: 'explain',
          severity: 'medium',
          file: sourceFile,
          line: 1,
          column: 1,
          message: `Planner misestimated rows on ${nodeType} (${relation}): planned ${planRows} vs actual ${actualRows} (${Math.round(skew)}x skew)`,
          evidence: `Plan Rows=${planRows}, Actual Rows=${actualRows}`,
          remediation: `Run ANALYZE ${relation}; or create extended CREATE STATISTICS if filter columns are correlated.`,
          ...(sql ? { suggestedSql: sql } : {}),
          fingerprint: makeFingerprint(['SG-EXP-004', sourceFile, relation, pathIdx]),
        });
      }
    }

    // 5. SG-EXP-005: Index scan high filter discard / lossy recheck / heap fetches
    if (nodeType.includes('Index') && actualRows !== undefined) {
      if (removedFilter >= 500 && removedFilter > actualRows * 5) {
        const { columns } = extractFilterColumns(node.Filter);
        findings.push({
          ruleId: 'SG-EXP-005',
          category: 'explain',
          severity: 'high',
          file: sourceFile,
          line: 1,
          column: 1,
          message: `${nodeType} "${node['Index Name'] || ''}" on "${relation}" scanned and discarded ${removedFilter} rows by Filter`,
          evidence: `Actual Rows=${actualRows}, Rows Removed by Filter=${removedFilter}, Filter=${node.Filter || ''}`,
          remediation: `Add missing equality/range column(s) (${columns.join(', ') || 'filter columns'}) into an ESR composite index.`,
          fingerprint: makeFingerprint(['SG-EXP-005', sourceFile, relation, 'filter', pathIdx]),
        });
      } else if (removedRecheck >= 500 && removedRecheck > actualRows * 3) {
        findings.push({
          ruleId: 'SG-EXP-005',
          category: 'explain',
          severity: 'medium',
          file: sourceFile,
          line: 1,
          column: 1,
          message: `${nodeType} on "${relation}" discarded ${removedRecheck} rows during Index Recheck`,
          evidence: `Rows Removed by Index Recheck=${removedRecheck}, Actual Rows=${actualRows}`,
          remediation: 'Verify index operator class (e.g. gin_trgm_ops vs btree) or raise work_mem to prevent lossy bitmap pages.',
          fingerprint: makeFingerprint(['SG-EXP-005', sourceFile, relation, 'recheck', pathIdx]),
        });
      } else if (nodeType === 'Index Only Scan' && heapFetches > Math.max(100, actualRows * 0.25)) {
        const sql = relation !== 'unknown_relation' ? `VACUUM (ANALYZE) ${relation};` : undefined;
        if (sql) {
          fixes.push({
            id: `vacuum-${relation}`,
            kind: 'maintenance',
            table: relation,
            sql,
            rationale: `Updates visibility map to eliminate ${heapFetches} heap fetches during Index Only Scan.`,
            ruleIds: ['SG-EXP-005'],
          });
        }
        findings.push({
          ruleId: 'SG-EXP-005',
          category: 'explain',
          severity: 'medium',
          file: sourceFile,
          line: 1,
          column: 1,
          message: `Index Only Scan on "${relation}" hit ${heapFetches} Heap Fetches (stale visibility map)`,
          evidence: `Heap Fetches=${heapFetches}, Actual Rows=${actualRows}`,
          remediation: `Run VACUUM ${relation}; or tune autovacuum_vacuum_scale_factor so visibility map stays fresh.`,
          ...(sql ? { suggestedSql: sql } : {}),
          fingerprint: makeFingerprint(['SG-EXP-005', sourceFile, relation, 'heap-fetches', pathIdx]),
        });
      }
    }

    const children = node.Plans || [];
    for (let i = 0; i < children.length; i++) {
      walk(children[i]!, `${pathIdx}.${i}`, node);
    }
  }

  walk(wrapper.Plan, '0');

  const failOn = options.failOn ?? 'high';
  const minScore = options.minScore ?? 70;
  const counts = countBySeverity(findings);
  const { score, grade } = computeScore(findings);
  const passed = evaluateGatePass(findings, score, failOn, minScore);

  const report: ExplainReport = {
    tool: 'scangate',
    version: TOOL_VERSION,
    sourceFile,
    failOn,
    nodeCount,
    counts,
    score,
    grade,
    passed,
    findings,
    fixes,
  };
  if (typeof wrapper['Planning Time'] === 'number') report.planningTimeMs = wrapper['Planning Time'];
  if (typeof wrapper['Execution Time'] === 'number') report.executionTimeMs = wrapper['Execution Time'];
  return report;
}
