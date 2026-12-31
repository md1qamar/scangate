import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLocalBench } from './bench.js';
import { auditProject } from './engine.js';
import { analyzeExplainJson } from './explain-analyzer.js';
import { renderFixSql } from './fixer.js';
import { formatAuditText, formatBenchText, formatExplainText } from './report.js';

export function runDemo(options: { useColor?: boolean } = {}): string {
  const useColor = options.useColor ?? false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scangate-demo-'));

  try {
    const migrationsDir = path.join(tmpDir, 'migrations');
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(migrationsDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });

    // 1. Leaky migration & schema (missing FK index, blocking CREATE INDEX, missing lock_timeout)
    fs.writeFileSync(
      path.join(migrationsDir, '001_init.sql'),
      `CREATE TABLE companies (
  id BIGINT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE jobs (
  id BIGINT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  company_id BIGINT NOT NULL REFERENCES companies(id),
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_jobs_created ON jobs (created_at);
ALTER TABLE jobs ADD CONSTRAINT chk_status CHECK (status IN ('open', 'paused', 'closed'));
`,
      'utf8'
    );

    // 2. Leaky TS app code (ILIKE '%...%', misordered ESR query, N+1 loop, OFFSET, non-sargable LOWER)
    fs.writeFileSync(
      path.join(srcDir, 'jobs-service.ts'),
      `export async function searchJobs(db: any, orgId: number, term: string, pageOffset: number) {
  const list = await db.query(
    'SELECT * FROM jobs WHERE org_id = $1 AND status = $2 AND title ILIKE $3 ORDER BY created_at DESC LIMIT 20 OFFSET 200',
    [orgId, 'open', '%' + term + '%']
  );

  for (const job of list.rows) {
    await db.query('SELECT name FROM companies WHERE id = $1', [job.company_id]);
  }
  return list.rows;
}

export async function findByEmail(db: any, email: string) {
  return db.query('SELECT id, org_id FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
}
`,
      'utf8'
    );

    // 3. Real EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) artifact
    const explainPath = path.join(tmpDir, 'explain-search.json');
    fs.writeFileSync(
      explainPath,
      JSON.stringify(
        [
          {
            Plan: {
              'Node Type': 'Sort',
              'Sort Key': ['created_at DESC'],
              'Sort Method': 'external merge',
              'Sort Space Type': 'Disk',
              'Sort Space Used': 4120,
              'Plan Rows': 40,
              'Actual Rows': 1420,
              'Actual Loops': 1,
              Plans: [
                {
                  'Node Type': 'Seq Scan',
                  'Relation Name': 'jobs',
                  'Filter': "((title ~~* '%engineer%'::text) AND (org_id = 7))",
                  'Plan Rows': 40,
                  'Actual Rows': 1420,
                  'Actual Loops': 1,
                  'Rows Removed by Filter': 18580,
                },
              ],
            },
            'Planning Time': 0.42,
            'Execution Time': 1614.8,
          },
        ],
        null,
        2
      ),
      'utf8'
    );

    const beforeAudit = auditProject(tmpDir, { failOn: 'high', minScore: 70 });
    const explainReport = analyzeExplainJson(fs.readFileSync(explainPath, 'utf8'), 'explain-search.json');
    const fixSql = renderFixSql([...beforeAudit.fixes, ...explainReport.fixes]);
    const bench = runLocalBench({ rows: 8000, seed: 20261231, scenario: 'all' });

    // 4. Write hardened schema & app code to verify PASS state
    fs.writeFileSync(
      path.join(migrationsDir, '001_init.sql'),
      `SET lock_timeout = '2s';

CREATE TABLE companies (
  id BIGINT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE jobs (
  id BIGINT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  company_id BIGINT NOT NULL REFERENCES companies(id),
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE users (
  id BIGINT PRIMARY KEY,
  email TEXT NOT NULL
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_company_id ON jobs (company_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_org_status_created ON jobs (org_id, status, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_lower_email ON users ((LOWER(email)));
ALTER TABLE jobs ADD CONSTRAINT chk_status CHECK (status IN ('open', 'paused', 'closed')) NOT VALID;
ALTER TABLE jobs VALIDATE CONSTRAINT chk_status;
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(srcDir, 'jobs-service.ts'),
      `export async function searchJobs(db: any, orgId: number, term: string, cursorTs: string) {
  const list = await db.query(
    'SELECT id, company_id, title, created_at FROM jobs WHERE org_id = $1 AND status = $2 AND title ILIKE $3 AND created_at < $4 ORDER BY created_at DESC LIMIT 20',
    [orgId, 'open', '%' + term + '%', cursorTs]
  );
  const companyIds = list.rows.map((r: any) => r.company_id);
  const companies = await db.query('SELECT id, name FROM companies WHERE id = ANY($1) LIMIT 100', [companyIds]);
  return { jobs: list.rows, companies: companies.rows };
}

export async function findByEmail(db: any, email: string) {
  return db.query('SELECT id, org_id FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
}
`,
      'utf8'
    );

    const afterAudit = auditProject(tmpDir, { failOn: 'high', minScore: 70 });

    return [
      '=== 1. Baseline Static Audit (Leaky Queries + Blocking Migration) ===',
      formatAuditText(beforeAudit, useColor),
      '',
      '=== 2. PostgreSQL EXPLAIN (FORMAT JSON) Plan Forensics ===',
      formatExplainText(explainReport, useColor),
      '',
      '=== 3. Synthesized Zero-Downtime Remediation SQL ===',
      fixSql.trimEnd(),
      '',
      '=== 4. Deterministic Local Index & N+1 Benchmark ===',
      formatBenchText(bench),
      '',
      '=== 5. Post-Hardening Re-Audit ===',
      formatAuditText(afterAudit, useColor),
    ].join('\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
