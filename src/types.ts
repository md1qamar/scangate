export type Severity = 'critical' | 'high' | 'medium' | 'low';

export type OutputFormat = 'text' | 'json' | 'sarif' | 'html';

export type RuleCategory = 'index' | 'query' | 'migration' | 'explain';

export interface RuleMetadata {
  id: string;
  title: string;
  category: RuleCategory;
  defaultSeverity: Severity;
  summary: string;
  recommendation: string;
}

export interface Finding {
  ruleId: string;
  category: RuleCategory;
  severity: Severity;
  file: string;
  line: number;
  column: number;
  message: string;
  evidence: string;
  remediation: string;
  suggestedSql?: string;
  fingerprint: string;
}

export interface ColumnDef {
  name: string;
  type: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isUnique: boolean;
  line: number;
}

export interface ForeignKeyDef {
  table: string;
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
  file: string;
  line: number;
}

export type IndexMethod = 'btree' | 'gin' | 'gist' | 'hash' | 'brin';

export interface IndexColumnSpec {
  name: string;
  expression?: string;
  direction?: 'ASC' | 'DESC';
  opclass?: string;
}

export interface IndexDef {
  name: string;
  table: string;
  method: IndexMethod;
  columns: IndexColumnSpec[];
  include: string[];
  whereClause?: string;
  unique: boolean;
  source: 'sql' | 'prisma' | 'drizzle' | 'django';
  file: string;
  line: number;
}

export interface TableDef {
  name: string;
  aliases: string[];
  columns: Map<string, ColumnDef>;
  primaryKey: string[];
  foreignKeys: ForeignKeyDef[];
  indexes: IndexDef[];
  file: string;
  line: number;
}

export interface SchemaCatalog {
  tables: Map<string, TableDef>;
  aliases: Map<string, string>;
}

export type PredicateKind = 'eq' | 'in' | 'range' | 'like_prefix' | 'like_contains' | 'fts' | 'is_null' | 'expr';

export interface QueryPredicate {
  tableAlias?: string;
  column: string;
  kind: PredicateKind;
  operator: string;
  expression: string;
  wrappedFunction?: string;
  isOrBranch: boolean;
  lineOffset: number;
}

export interface OrderBySpec {
  tableAlias?: string;
  column: string;
  direction: 'ASC' | 'DESC';
}

export interface ParsedSqlQuery {
  kind: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CTE' | 'OTHER';
  rawSql: string;
  file: string;
  line: number;
  column: number;
  tables: Array<{ name: string; alias?: string }>;
  predicates: QueryPredicate[];
  orderBy: OrderBySpec[];
  limit?: number | 'param';
  offset?: number | 'param';
  hasSelectStar: boolean;
  hasNotInSubquery: boolean;
  hasOrAcrossColumns: boolean;
  sourceKind: 'sql' | 'ts-embedded' | 'py-embedded' | 'orm';
}

export interface FixProposal {
  id: string;
  kind: 'create_index' | 'create_extension' | 'validate_constraint' | 'query_rewrite' | 'maintenance';
  table?: string;
  indexName?: string;
  method?: IndexMethod;
  columns?: string[];
  sql: string;
  rationale: string;
  ruleIds: string[];
}

export interface AuditSummary {
  filesScanned: number;
  sqlFiles: number;
  schemaFiles: number;
  appFiles: number;
  migrationFiles: number;
  tablesDiscovered: number;
  indexesDiscovered: number;
  queriesAnalyzed: number;
  counts: Record<Severity, number>;
  totalFindings: number;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  passed: boolean;
  durationMs: number;
}

export interface AuditReport {
  tool: 'scangate';
  version: string;
  target: string;
  failOn: Severity | 'none';
  minScore: number;
  passed: boolean;
  summary: AuditSummary;
  findings: Finding[];
  fixes: FixProposal[];
}

export interface ExplainPlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Alias'?: string;
  'Index Name'?: string;
  'Scan Direction'?: string;
  'Filter'?: string;
  'Index Cond'?: string;
  'Recheck Cond'?: string;
  'Join Type'?: string;
  'Hash Cond'?: string;
  'Sort Key'?: string[];
  'Sort Method'?: string;
  'Sort Space Type'?: string;
  'Sort Space Used'?: number;
  'Startup Cost'?: number;
  'Total Cost'?: number;
  'Plan Rows'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Actual Startup Time'?: number;
  'Actual Total Time'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Heap Fetches'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  'Hash Batches'?: number;
  'Plans'?: ExplainPlanNode[];
  [key: string]: unknown;
}

export interface ExplainReport {
  tool: 'scangate';
  version: string;
  sourceFile: string;
  failOn: Severity | 'none';
  planningTimeMs?: number;
  executionTimeMs?: number;
  nodeCount: number;
  counts: Record<Severity, number>;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  passed: boolean;
  findings: Finding[];
  fixes: FixProposal[];
}

export type BenchScenarioName = 'search-trigram' | 'composite-esr' | 'n-plus-one';

export interface BenchVariantMetrics {
  name: string;
  strategy: string;
  rowsEvaluated: number;
  indexLookups: number;
  queriesExecuted: number;
  resultCount: number;
  elapsedMs: number;
  simulatedPages: number;
}

export interface BenchScenarioResult {
  scenario: BenchScenarioName;
  title: string;
  rowCount: number;
  speedupVsBaseline: number;
  scanReductionRatio: number;
  variants: BenchVariantMetrics[];
  recommendedSql: string;
}

export interface BenchReport {
  tool: 'scangate';
  version: string;
  seed: number;
  rows: number;
  scenarios: BenchScenarioResult[];
  durationMs: number;
}

export interface DiffReport {
  tool: 'scangate';
  version: string;
  baselinePath: string;
  target: string;
  newFindings: Finding[];
  resolvedCount: number;
  unchangedCount: number;
  passed: boolean;
}
