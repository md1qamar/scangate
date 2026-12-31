import { AuditSummary, Finding, RuleMetadata, Severity } from './types.js';

export const TOOL_VERSION = '0.1.0';

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export const SEVERITY_WEIGHT: Record<Severity, number> = {
  critical: 25,
  high: 15,
  medium: 7,
  low: 2,
};

export const RULES: Record<string, RuleMetadata> = {
  'SG-IDX-001': {
    id: 'SG-IDX-001',
    title: 'Missing Foreign-Key Index',
    category: 'index',
    defaultSeverity: 'high',
    summary: 'PostgreSQL does not automatically index foreign-key columns, causing sequential scans on joins and parent DELETE/UPDATE checks.',
    recommendation: 'Add a concurrent B-tree index whose leading column matches the foreign-key column(s).',
  },
  'SG-IDX-002': {
    id: 'SG-IDX-002',
    title: 'Unindexed Leading-Wildcard or Substring Search',
    category: 'index',
    defaultSeverity: 'critical',
    summary: 'Leading-wildcard LIKE/ILIKE, Prisma contains, or Django __icontains bypasses standard B-tree indexes and triggers full sequential scans.',
    recommendation: 'Add a GIN index using pg_trgm (gin_trgm_ops) or a stored tsvector full-text index.',
  },
  'SG-IDX-003': {
    id: 'SG-IDX-003',
    title: 'Non-Sargable Predicate on Filter Column',
    category: 'index',
    defaultSeverity: 'high',
    summary: 'Wrapping a column in LOWER(), DATE(), EXTRACT(), COALESCE(), or arithmetic inside WHERE prevents plain B-tree index usage.',
    recommendation: 'Rewrite to a sargable half-open range or add an expression index matching the exact expression.',
  },
  'SG-IDX-004': {
    id: 'SG-IDX-004',
    title: 'Missing or Misordered ESR Composite Index',
    category: 'index',
    defaultSeverity: 'high',
    summary: 'Query WHERE equality, ORDER BY sort, and range predicates lack an Equality-Sort-Range (ESR) aligned index prefix.',
    recommendation: 'Create a composite B-tree index ordering equality columns first, then ORDER BY columns, then range columns.',
  },
  'SG-IDX-005': {
    id: 'SG-IDX-005',
    title: 'Redundant Left-Prefix Index',
    category: 'index',
    defaultSeverity: 'low',
    summary: 'A narrower non-unique B-tree index is already covered by the leading columns of a wider B-tree index on the same table.',
    recommendation: 'Drop the redundant prefix index concurrently to eliminate unnecessary write amplification.',
  },
  'SG-QRY-001': {
    id: 'SG-QRY-001',
    title: 'N+1 Query Amplification Loop',
    category: 'query',
    defaultSeverity: 'critical',
    summary: 'Database or ORM query executed inside an iterative loop or async map/forEach multiplies roundtrips linearly with result count.',
    recommendation: 'Batch keys into a single WHERE col = ANY($1) / IN (...) query, JOIN, or ORM prefetch/include.',
  },
  'SG-QRY-002': {
    id: 'SG-QRY-002',
    title: 'Deep OFFSET Pagination Scan',
    category: 'query',
    defaultSeverity: 'medium',
    summary: 'Large or parameterized OFFSET forces PostgreSQL to scan and discard all preceding rows before returning the page.',
    recommendation: 'Switch to keyset/cursor pagination using an indexed tuple comparison such as (created_at, id) < ($1, $2).',
  },
  'SG-QRY-003': {
    id: 'SG-QRY-003',
    title: 'Unbounded SELECT * Blocking Index-Only Scans',
    category: 'query',
    defaultSeverity: 'low',
    summary: 'SELECT * fetches all columns including wide text/JSONB attributes and prevents PostgreSQL Index-Only Scans.',
    recommendation: 'Project only the columns required by the caller.',
  },
  'SG-QRY-004': {
    id: 'SG-QRY-004',
    title: 'NOT IN Subquery Nullability Trap or Unbounded Scan',
    category: 'query',
    defaultSeverity: 'medium',
    summary: 'NOT IN (SELECT ...) evaluates to empty if any NULL row exists; unbounded equality/scan queries without LIMIT risk memory spikes.',
    recommendation: 'Replace NOT IN (SELECT ...) with NOT EXISTS and bound list queries with explicit LIMIT.',
  },
  'SG-QRY-005': {
    id: 'SG-QRY-005',
    title: 'Unindexed Cross-Column OR Filter',
    category: 'query',
    defaultSeverity: 'medium',
    summary: 'OR across distinct columns often prevents single-index scans or forces expensive BitmapOr/Seq Scan plans.',
    recommendation: 'Ensure each branch column is indexed or rewrite as UNION ALL over separate indexed branches.',
  },
  'SG-DDL-001': {
    id: 'SG-DDL-001',
    title: 'Blocking Index Creation or Drop Without CONCURRENTLY',
    category: 'migration',
    defaultSeverity: 'critical',
    summary: 'CREATE INDEX or DROP INDEX without CONCURRENTLY takes a SHARE or ACCESS EXCLUSIVE lock that blocks writes in production.',
    recommendation: 'Use CREATE INDEX CONCURRENTLY / DROP INDEX CONCURRENTLY outside a transaction block.',
  },
  'SG-DDL-002': {
    id: 'SG-DDL-002',
    title: 'CONCURRENTLY Index Inside Transaction Block',
    category: 'migration',
    defaultSeverity: 'critical',
    summary: 'PostgreSQL rejects CREATE/DROP INDEX CONCURRENTLY inside BEGIN...COMMIT transactions at deploy time.',
    recommendation: 'Move CONCURRENTLY index statements outside explicit transaction blocks.',
  },
  'SG-DDL-003': {
    id: 'SG-DDL-003',
    title: 'Lock-Unsafe ALTER TABLE Migration',
    category: 'migration',
    defaultSeverity: 'high',
    summary: 'ALTER TABLE rewrites, unguarded constraint validation, or missing lock_timeout risks queue pileups and outages.',
    recommendation: 'Set lock_timeout before ALTER TABLE and validate new constraints in two steps (NOT VALID then VALIDATE CONSTRAINT).',
  },
  'SG-EXP-001': {
    id: 'SG-EXP-001',
    title: 'Costly Sequential Scan in EXPLAIN Plan',
    category: 'explain',
    defaultSeverity: 'critical',
    summary: 'EXPLAIN shows a sequential scan reading and discarding a large volume of rows.',
    recommendation: 'Create a selective index covering the Filter predicate columns.',
  },
  'SG-EXP-002': {
    id: 'SG-EXP-002',
    title: 'Nested Loop Amplification in EXPLAIN Plan',
    category: 'explain',
    defaultSeverity: 'high',
    summary: 'Nested Loop repeatedly executes its inner plan node across many outer rows.',
    recommendation: 'Add an index on the inner join key or verify statistics so the planner can choose a Hash Join.',
  },
  'SG-EXP-003': {
    id: 'SG-EXP-003',
    title: 'Disk Sort or Multi-Batch Hash Spill',
    category: 'explain',
    defaultSeverity: 'high',
    summary: 'Sort or Hash node exceeded work_mem and spilled temporary blocks to disk.',
    recommendation: 'Satisfy ORDER BY via an ESR index or raise session work_mem for analytical queries.',
  },
  'SG-EXP-004': {
    id: 'SG-EXP-004',
    title: 'Severe Planner Cardinality Misestimation',
    category: 'explain',
    defaultSeverity: 'medium',
    summary: 'Actual Rows diverged from Plan Rows by >= 10x, risking suboptimal join order or scan strategy.',
    recommendation: 'Run ANALYZE on the affected table or add extended multi-column statistics (CREATE STATISTICS).',
  },
  'SG-EXP-005': {
    id: 'SG-EXP-005',
    title: 'High Heap Fetches, Recheck Discard, or Buffer Read Miss',
    category: 'explain',
    defaultSeverity: 'medium',
    summary: 'Index scan discarded most fetched tuples by filter/recheck, or Index Only Scan hit high heap fetches.',
    recommendation: 'Align composite index column order with ESR filters or VACUUM the table visibility map.',
  },
};

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const f of findings) {
    counts[f.severity] += 1;
  }
  return counts;
}

export function computeScore(findings: Finding[]): { score: number; grade: AuditSummary['grade'] } {
  let penalty = 0;
  for (const f of findings) {
    penalty += SEVERITY_WEIGHT[f.severity];
  }
  const score = Math.max(0, 100 - penalty);
  let grade: AuditSummary['grade'] = 'F';
  if (score >= 90) grade = 'A';
  else if (score >= 75) grade = 'B';
  else if (score >= 60) grade = 'C';
  else if (score >= 40) grade = 'D';
  return { score, grade };
}

export function evaluateGatePass(
  findings: Finding[],
  score: number,
  failOn: Severity | 'none',
  minScore: number
): boolean {
  if (score < minScore) return false;
  if (failOn === 'none') return true;
  const threshold = SEVERITY_RANK[failOn];
  return !findings.some((f) => SEVERITY_RANK[f.severity] >= threshold);
}
