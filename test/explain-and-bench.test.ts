import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeExplainJson, deduplicateFixes, renderFixSql, runLocalBench } from '../src/index.js';

test('analyzeExplainJson detects Seq Scan filter discard, Nested Loop N+1, disk Sort, cardinality skew, and Index heap fetches', () => {
  const planJson = JSON.stringify([
    {
      Plan: {
        'Node Type': 'Sort',
        'Sort Key': ['created_at DESC'],
        'Sort Method': 'external merge',
        'Sort Space Type': 'Disk',
        'Sort Space Used': 8192,
        'Plan Rows': 10,
        'Actual Rows': 2500,
        'Actual Loops': 1,
        Plans: [
          {
            'Node Type': 'Nested Loop',
            'Plan Rows': 10,
            'Actual Rows': 2500,
            'Actual Loops': 1,
            Plans: [
              {
                'Node Type': 'Seq Scan',
                'Relation Name': 'jobs',
                'Filter': "((title ~~* '%engineer%'::text) AND (org_id = 7))",
                'Plan Rows': 10,
                'Actual Rows': 2500,
                'Actual Loops': 1,
                'Rows Removed by Filter': 17500,
              },
              {
                'Node Type': 'Index Only Scan',
                'Relation Name': 'companies',
                'Index Name': 'companies_pkey',
                'Plan Rows': 1,
                'Actual Rows': 1,
                'Actual Loops': 250,
                'Heap Fetches': 250,
              },
            ],
          },
        ],
      },
      'Planning Time': 0.5,
      'Execution Time': 1420.3,
    },
  ]);

  const report = analyzeExplainJson(planJson, 'explain.json');
  const ruleIds = new Set(report.findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('SG-EXP-001'));
  assert.ok(ruleIds.has('SG-EXP-002'));
  assert.ok(ruleIds.has('SG-EXP-003'));
  assert.ok(ruleIds.has('SG-EXP-004'));
  assert.ok(ruleIds.has('SG-EXP-005'));
  assert.equal(report.passed, false);
  assert.ok(report.fixes.some((fx) => fx.sql.includes('gin_trgm_ops')));
});

test('analyzeExplainJson passes clean Index Only Scan plan', () => {
  const cleanPlan = JSON.stringify([
    {
      Plan: {
        'Node Type': 'Limit',
        'Plan Rows': 20,
        'Actual Rows': 20,
        'Actual Loops': 1,
        Plans: [
          {
            'Node Type': 'Index Only Scan',
            'Relation Name': 'jobs',
            'Index Name': 'idx_jobs_org_status_created',
            'Plan Rows': 20,
            'Actual Rows': 20,
            'Actual Loops': 1,
            'Heap Fetches': 0,
          },
        ],
      },
      'Planning Time': 0.1,
      'Execution Time': 0.25,
    },
  ]);
  const report = analyzeExplainJson(cleanPlan, 'clean.json');
  assert.equal(report.findings.length, 0);
  assert.equal(report.passed, true);
  assert.equal(report.score, 100);
});

test('deduplicateFixes & renderFixSql subsume prefix indexes and omit BEGIN/COMMIT', () => {
  const raw = [
    {
      id: 'narrow',
      kind: 'create_index' as const,
      table: 'jobs',
      method: 'btree' as const,
      columns: ['org_id'],
      sql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_org_id ON jobs (org_id);',
      rationale: 'FK index',
      ruleIds: ['SG-IDX-001'],
    },
    {
      id: 'wide',
      kind: 'create_index' as const,
      table: 'jobs',
      method: 'btree' as const,
      columns: ['org_id', 'status', 'created_at'],
      sql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_org_status_created ON jobs (org_id, status, created_at DESC);',
      rationale: 'ESR index',
      ruleIds: ['SG-IDX-004'],
    },
    {
      id: 'trgm',
      kind: 'create_index' as const,
      table: 'jobs',
      method: 'gin' as const,
      columns: ['title'],
      sql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);',
      rationale: 'Trigram search',
      ruleIds: ['SG-IDX-002'],
    },
    {
      id: 'ext',
      kind: 'create_extension' as const,
      sql: 'CREATE EXTENSION IF NOT EXISTS pg_trgm;',
      rationale: 'Extension',
      ruleIds: ['SG-IDX-002'],
    },
  ];

  const deduped = deduplicateFixes(raw);
  assert.equal(deduped.some((f) => f.id === 'narrow'), false);
  assert.equal(deduped[0]!.kind, 'create_extension');

  const sql = renderFixSql(raw);
  assert.match(sql, /SET lock_timeout = '2s';/);
  assert.doesNotMatch(sql, /\bBEGIN\b/i);
  assert.doesNotMatch(sql, /\bCOMMIT\b/i);
  assert.match(sql, /CREATE INDEX CONCURRENTLY/);
});

test('runLocalBench returns exact matching result counts and significant scan reductions', () => {
  const bench = runLocalBench({ rows: 5000, seed: 42, scenario: 'all' });
  assert.equal(bench.scenarios.length, 3);
  for (const sc of bench.scenarios) {
    assert.ok(sc.variants.length >= 2);
    const baseline = sc.variants[0]!;
    const optimized = sc.variants[sc.variants.length - 1]!;
    assert.equal(baseline.resultCount, optimized.resultCount);
    assert.ok(sc.scanReductionRatio > 3, `Expected >3x scan reduction for ${sc.scenario}, got ${sc.scanReductionRatio}`);
  }
});
