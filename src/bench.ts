import { performance } from 'node:perf_hooks';
import { TOOL_VERSION } from './rules.js';
import { BenchReport, BenchScenarioName, BenchScenarioResult, BenchVariantMetrics } from './types.js';

interface SyntheticJobRow {
  id: number;
  orgId: number;
  companyId: number;
  status: 'open' | 'paused' | 'closed';
  createdAt: number;
  title: string;
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TITLE_ADJECTIVES = [
  'Senior', 'Staff', 'Principal', 'Lead', 'Junior', 'Platform', 'Distributed', 'Founding',
  'Cloud', 'Applied', 'Frontend', 'Backend', 'Fullstack', 'Security', 'Reliability', 'Data',
];
const TITLE_ROLES = [
  'Architect', 'Developer', 'Designer', 'Analyst', 'Manager', 'Technician', 'Specialist',
  'Consultant', 'Researcher', 'Coordinator', 'Operator', 'Administrator', 'Builder', 'Planner',
  'Scientist', 'Strategist', 'Automator', 'Tester', 'Reviewer', 'Engineer',
];
const TITLE_DOMAINS = [
  'Postgres', 'Kubernetes', 'TypeScript', 'Rust', 'Python', 'React', 'Compilers', 'Storage',
  'Telemetry', 'Billing', 'Search', 'Payments', 'Workflows', 'Indexing', 'Infrastructure',
];

function generateDataset(rowCount: number, seed: number): {
  jobs: SyntheticJobRow[];
  companyNames: Map<number, string>;
} {
  const rng = createRng(seed);
  const statuses: Array<'open' | 'paused' | 'closed'> = ['open', 'paused', 'closed'];
  const jobs: SyntheticJobRow[] = new Array(rowCount);
  const companyCount = Math.max(50, Math.floor(rowCount / 40));
  const companyNames = new Map<number, string>();
  for (let c = 1; c <= companyCount; c++) {
    companyNames.set(c, `Acme Corp #${c}`);
  }

  for (let i = 0; i < rowCount; i++) {
    const adj = TITLE_ADJECTIVES[Math.floor(rng() * TITLE_ADJECTIVES.length)]!;
    // Make 'Engineer' appear in ~3% of rows so substring search selectivity is realistic
    const roleIdx = rng() < 0.03 ? TITLE_ROLES.length - 1 : Math.floor(rng() * (TITLE_ROLES.length - 1));
    const role = TITLE_ROLES[roleIdx]!;
    const dom = TITLE_DOMAINS[Math.floor(rng() * TITLE_DOMAINS.length)]!;
    const orgId = 1 + Math.floor(rng() * 50);
    const status = statuses[Math.floor(rng() * statuses.length)]!;
    jobs[i] = {
      id: i + 1,
      orgId,
      companyId: 1 + Math.floor(rng() * companyCount),
      status,
      createdAt: 1_700_000_000 + Math.floor(rng() * 20_000_000),
      title: `${adj} ${dom} ${role}`,
    };
  }

  return { jobs, companyNames };
}

function extractTrigrams(text: string): string[] {
  const padded = `  ${text.toLowerCase()} `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return [...set];
}

function runTrigramScenario(jobs: SyntheticJobRow[]): BenchScenarioResult {
  const needle = 'engineer';
  const rounds = 20;

  // Baseline: Seq Scan checking every row substring
  let seqRowsEval = 0;
  let seqResultCount = 0;
  const seqStart = performance.now();
  for (let r = 0; r < rounds; r++) {
    const hits: number[] = [];
    for (let i = 0; i < jobs.length; i++) {
      seqRowsEval++;
      if (jobs[i]!.title.toLowerCase().includes(needle)) {
        hits.push(jobs[i]!.id);
      }
    }
    seqResultCount = hits.length;
  }
  const seqElapsed = Math.max(0.01, performance.now() - seqStart);

  // Build GIN trigram inverted index (offline build cost outside query loop)
  const trgmIndex = new Map<string, number[]>();
  for (let i = 0; i < jobs.length; i++) {
    const trigrams = extractTrigrams(jobs[i]!.title);
    for (const tri of trigrams) {
      let list = trgmIndex.get(tri);
      if (!list) {
        list = [];
        trgmIndex.set(tri, list);
      }
      list.push(i);
    }
  }

  // Indexed GIN lookup: intersect posting lists starting from rarest trigram, then recheck
  const queryTrigrams: string[] = [];
  for (let i = 0; i <= needle.length - 3; i++) {
    queryTrigrams.push(needle.slice(i, i + 3));
  }

  let ginRowsEval = 0;
  let ginLookups = 0;
  let ginResultCount = 0;
  const ginStart = performance.now();
  for (let r = 0; r < rounds; r++) {
    const lists = queryTrigrams
      .map((t) => {
        ginLookups++;
        return trgmIndex.get(t) || [];
      })
      .sort((a, b) => a.length - b.length);

    let candidates = lists[0] || [];
    for (let li = 1; li < lists.length && candidates.length > 0; li++) {
      const nextSet = new Set(lists[li]!);
      candidates = candidates.filter((rowIdx) => nextSet.has(rowIdx));
    }

    const hits: number[] = [];
    for (const rowIdx of candidates) {
      ginRowsEval++;
      if (jobs[rowIdx]!.title.toLowerCase().includes(needle)) {
        hits.push(jobs[rowIdx]!.id);
      }
    }
    ginResultCount = hits.length;
  }
  const ginElapsed = Math.max(0.01, performance.now() - ginStart);

  const baselinePages = Math.ceil(jobs.length / 80);
  const ginPages = Math.ceil(ginRowsEval / rounds / 80) + queryTrigrams.length;

  const variants: BenchVariantMetrics[] = [
    {
      name: 'baseline-seq-scan',
      strategy: "Seq Scan (title ILIKE '%engineer%')",
      rowsEvaluated: Math.round(seqRowsEval / rounds),
      indexLookups: 0,
      queriesExecuted: 1,
      resultCount: seqResultCount,
      elapsedMs: Number((seqElapsed / rounds).toFixed(3)),
      simulatedPages: baselinePages,
    },
    {
      name: 'gin-pg-trgm',
      strategy: 'Bitmap Index Scan (USING gin (title gin_trgm_ops))',
      rowsEvaluated: Math.round(ginRowsEval / rounds),
      indexLookups: Math.round(ginLookups / rounds),
      queriesExecuted: 1,
      resultCount: ginResultCount,
      elapsedMs: Number((ginElapsed / rounds).toFixed(3)),
      simulatedPages: ginPages,
    },
  ];

  const ratio = variants[1]!.rowsEvaluated > 0
    ? Number((variants[0]!.rowsEvaluated / variants[1]!.rowsEvaluated).toFixed(2))
    : variants[0]!.rowsEvaluated;

  return {
    scenario: 'search-trigram',
    title: "Substring Search: ILIKE '%engineer%' (Seq Scan vs GIN pg_trgm)",
    rowCount: jobs.length,
    speedupVsBaseline: Number((variants[0]!.elapsedMs / Math.max(0.001, variants[1]!.elapsedMs)).toFixed(2)),
    scanReductionRatio: ratio,
    variants,
    recommendedSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);',
  };
}

interface EsrEntry {
  orgId: number;
  status: string;
  createdAt: number;
  rowIdx: number;
}

function lowerBoundEsr(entries: EsrEntry[], orgId: number, status: string): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const e = entries[mid]!;
    if (e.orgId < orgId || (e.orgId === orgId && e.status < status)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function runCompositeEsrScenario(jobs: SyntheticJobRow[]): BenchScenarioResult {
  const targetOrg = 7;
  const targetStatus = 'open';
  const limit = 20;
  const rounds = 30;

  // Build single-column status index and ESR composite index
  const byStatus = new Map<string, number[]>();
  const esrEntries: EsrEntry[] = new Array(jobs.length);
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i]!;
    let sList = byStatus.get(j.status);
    if (!sList) {
      sList = [];
      byStatus.set(j.status, sList);
    }
    sList.push(i);
    esrEntries[i] = { orgId: j.orgId, status: j.status, createdAt: j.createdAt, rowIdx: i };
  }
  esrEntries.sort((a, b) => {
    if (a.orgId !== b.orgId) return a.orgId - b.orgId;
    if (a.status !== b.status) return a.status < b.status ? -1 : 1;
    return b.createdAt - a.createdAt;
  });

  // 1. Seq Scan + Sort
  let seqEval = 0;
  let seqCount = 0;
  const seqStart = performance.now();
  for (let r = 0; r < rounds; r++) {
    const matches: SyntheticJobRow[] = [];
    for (let i = 0; i < jobs.length; i++) {
      seqEval++;
      const row = jobs[i]!;
      if (row.orgId === targetOrg && row.status === targetStatus) {
        matches.push(row);
      }
    }
    matches.sort((a, b) => b.createdAt - a.createdAt);
    seqCount = matches.slice(0, limit).length;
  }
  const seqElapsed = Math.max(0.01, performance.now() - seqStart);

  // 2. Single-column wrong index (status) + Heap Filter + Sort
  let singleEval = 0;
  let singleCount = 0;
  const singleStart = performance.now();
  for (let r = 0; r < rounds; r++) {
    const bucket = byStatus.get(targetStatus) || [];
    const matches: SyntheticJobRow[] = [];
    for (const idx of bucket) {
      singleEval++;
      const row = jobs[idx]!;
      if (row.orgId === targetOrg) matches.push(row);
    }
    matches.sort((a, b) => b.createdAt - a.createdAt);
    singleCount = matches.slice(0, limit).length;
  }
  const singleElapsed = Math.max(0.01, performance.now() - singleStart);

  // 3. ESR Composite Index (org_id, status, created_at DESC)
  let esrEval = 0;
  let esrLookups = 0;
  let esrCount = 0;
  const esrStart = performance.now();
  for (let r = 0; r < rounds; r++) {
    const startIdx = lowerBoundEsr(esrEntries, targetOrg, targetStatus);
    esrLookups += Math.ceil(Math.log2(esrEntries.length));
    const hits: SyntheticJobRow[] = [];
    for (let k = startIdx; k < esrEntries.length && hits.length < limit; k++) {
      const entry = esrEntries[k]!;
      if (entry.orgId !== targetOrg || entry.status !== targetStatus) break;
      esrEval++;
      hits.push(jobs[entry.rowIdx]!);
    }
    esrCount = hits.length;
  }
  const esrElapsed = Math.max(0.01, performance.now() - esrStart);

  const variants: BenchVariantMetrics[] = [
    {
      name: 'seq-scan-sort',
      strategy: 'Seq Scan + Sort',
      rowsEvaluated: Math.round(seqEval / rounds),
      indexLookups: 0,
      queriesExecuted: 1,
      resultCount: seqCount,
      elapsedMs: Number((seqElapsed / rounds).toFixed(3)),
      simulatedPages: Math.ceil(jobs.length / 80),
    },
    {
      name: 'single-col-status',
      strategy: 'Index Scan (status) + Heap Filter (org_id) + Sort',
      rowsEvaluated: Math.round(singleEval / rounds),
      indexLookups: 1,
      queriesExecuted: 1,
      resultCount: singleCount,
      elapsedMs: Number((singleElapsed / rounds).toFixed(3)),
      simulatedPages: Math.ceil(singleEval / rounds / 40),
    },
    {
      name: 'esr-composite',
      strategy: 'Index Scan (org_id, status, created_at DESC) [0 sorts]',
      rowsEvaluated: Math.round(esrEval / rounds),
      indexLookups: Math.round(esrLookups / rounds),
      queriesExecuted: 1,
      resultCount: esrCount,
      elapsedMs: Number((esrElapsed / rounds).toFixed(3)),
      simulatedPages: 4,
    },
  ];

  return {
    scenario: 'composite-esr',
    title: 'Filtered Pagination: WHERE org_id = 7 AND status = open ORDER BY created_at DESC LIMIT 20',
    rowCount: jobs.length,
    speedupVsBaseline: Number((variants[0]!.elapsedMs / Math.max(0.001, variants[2]!.elapsedMs)).toFixed(2)),
    scanReductionRatio: Number((variants[0]!.rowsEvaluated / Math.max(1, variants[2]!.rowsEvaluated)).toFixed(2)),
    variants,
    recommendedSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_org_id_status_created_at ON jobs (org_id, status, created_at DESC);',
  };
}

function runNPlusOneScenario(jobs: SyntheticJobRow[], companyNames: Map<number, string>): BenchScenarioResult {
  const parentSlice = jobs.slice(0, 200);
  const companyRows = [...companyNames.entries()].map(([id, name]) => ({ id, name }));
  const rounds = 15;

  // Baseline: N+1 separate unindexed/per-row lookups
  let n1RowsEval = 0;
  let n1Queries = 0;
  let n1Count = 0;
  const n1Start = performance.now();
  for (let r = 0; r < rounds; r++) {
    n1Queries += 1;
    let resolved = 0;
    for (const job of parentSlice) {
      n1Queries += 1;
      for (const comp of companyRows) {
        n1RowsEval++;
        if (comp.id === job.companyId) {
          resolved++;
          break;
        }
      }
    }
    n1Count = resolved;
  }
  const n1Elapsed = Math.max(0.01, performance.now() - n1Start);

  // Batched Hash Join / ANY($1)
  let batchEval = 0;
  let batchQueries = 0;
  let batchCount = 0;
  const batchStart = performance.now();
  for (let r = 0; r < rounds; r++) {
    batchQueries += 2;
    const neededIds = new Set(parentSlice.map((j) => j.companyId));
    const lookup = new Map<number, string>();
    for (const comp of companyRows) {
      batchEval++;
      if (neededIds.has(comp.id)) lookup.set(comp.id, comp.name);
    }
    let resolved = 0;
    for (const job of parentSlice) {
      if (lookup.has(job.companyId)) resolved++;
    }
    batchCount = resolved;
  }
  const batchElapsed = Math.max(0.01, performance.now() - batchStart);

  const variants: BenchVariantMetrics[] = [
    {
      name: 'n-plus-one-loop',
      strategy: '1 parent query + 200 child queries in loop',
      rowsEvaluated: Math.round(n1RowsEval / rounds),
      indexLookups: 0,
      queriesExecuted: Math.round(n1Queries / rounds),
      resultCount: n1Count,
      elapsedMs: Number((n1Elapsed / rounds).toFixed(3)),
      simulatedPages: Math.round(n1Queries / rounds) * 2,
    },
    {
      name: 'batched-any-hash',
      strategy: 'Batched WHERE id = ANY($1) / Hash Join (2 queries)',
      rowsEvaluated: Math.round(batchEval / rounds),
      indexLookups: 1,
      queriesExecuted: Math.round(batchQueries / rounds),
      resultCount: batchCount,
      elapsedMs: Number((batchElapsed / rounds).toFixed(3)),
      simulatedPages: 6,
    },
  ];

  return {
    scenario: 'n-plus-one',
    title: 'N+1 Query Amplification: 200 Jobs -> Company Resolution',
    rowCount: jobs.length,
    speedupVsBaseline: Number((variants[0]!.elapsedMs / Math.max(0.001, variants[1]!.elapsedMs)).toFixed(2)),
    scanReductionRatio: Number((variants[0]!.rowsEvaluated / Math.max(1, variants[1]!.rowsEvaluated)).toFixed(2)),
    variants,
    recommendedSql: '-- Batch child keys: SELECT id, name FROM companies WHERE id = ANY($1);',
  };
}

/**
 * Runs deterministic local PostgreSQL index & query-strategy benchmarks without external databases.
 */
export function runLocalBench(options: {
  rows?: number;
  seed?: number;
  scenario?: BenchScenarioName | 'all';
} = {}): BenchReport {
  const rows = Math.max(500, Math.min(200_000, options.rows ?? 12_000));
  const seed = options.seed ?? 20261231;
  const scenarioFilter = options.scenario ?? 'all';
  const start = performance.now();

  const { jobs, companyNames } = generateDataset(rows, seed);
  const scenarios: BenchScenarioResult[] = [];

  if (scenarioFilter === 'all' || scenarioFilter === 'search-trigram') {
    scenarios.push(runTrigramScenario(jobs));
  }
  if (scenarioFilter === 'all' || scenarioFilter === 'composite-esr') {
    scenarios.push(runCompositeEsrScenario(jobs));
  }
  if (scenarioFilter === 'all' || scenarioFilter === 'n-plus-one') {
    scenarios.push(runNPlusOneScenario(jobs, companyNames));
  }

  return {
    tool: 'scangate',
    version: TOOL_VERSION,
    seed,
    rows,
    scenarios,
    durationMs: Math.round(performance.now() - start),
  };
}
