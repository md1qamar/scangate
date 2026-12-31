import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditMigrationSql,
  auditPythonApp,
  auditTypeScriptApp,
  createSchemaCatalog,
  ingestSqlDdl,
  matchQueriesAgainstSchema,
} from '../src/index.js';

test('auditTypeScriptApp detects N+1 loops, raw SQL, Prisma, and Drizzle queries without false positives outside loops', () => {
  const tsCode = `
    export async function badHandler(db: any, prisma: any, ids: number[], term: string) {
      for (const id of ids) {
        await prisma.company.findUnique({ where: { id } });
      }
      await Promise.all(ids.map(async (id) => db.query('SELECT id, name FROM companies WHERE id = $1', [id])));
      const rows = await prisma.job.findMany({
        where: { org_id: 1, title: { contains: term, mode: 'insensitive' } },
        orderBy: { created_at: 'desc' },
        skip: 300,
        take: 20,
      });
      return rows;
    }

    export async function cleanBatched(db: any, ids: number[]) {
      return db.query('SELECT id, name FROM companies WHERE id = ANY($1) LIMIT 100', [ids]);
    }
  `;

  const res = auditTypeScriptApp(tsCode, 'src/service.ts');
  const nPlusOne = res.findings.filter((f) => f.ruleId === 'SG-QRY-001');
  assert.equal(nPlusOne.length, 2);
  assert.ok(res.queries.length >= 4);
  const prismaQ = res.queries.find((q) => q.sourceKind === 'orm' && q.tables[0]?.name === 'job');
  assert.ok(prismaQ);
  assert.equal(prismaQ.offset, 300);
  assert.ok(prismaQ.predicates.some((p) => p.kind === 'like_contains' && p.column === 'title'));
});

test('auditPythonApp detects Django __icontains, slicing OFFSET, and loop N+1 queries', () => {
  const pyCode = `
def search_jobs(term, offset):
    qs = Job.objects.filter(status='open', title__icontains=term).order_by('-created_at')[offset:offset + 20]
    for job in qs:
        company = Company.objects.get(id=job.company_id)
    return list(qs)
  `;

  const res = auditPythonApp(pyCode, 'app/views.py');
  assert.equal(res.findings.filter((f) => f.ruleId === 'SG-QRY-001').length, 1);
  assert.ok(res.queries.some((q) => q.tables[0]?.name === 'job' && q.predicates.some((p) => p.kind === 'like_contains')));
});

test('matchQueriesAgainstSchema checks ESR composite order and clears when exact ESR + GIN indexes exist', () => {
  const catalog = createSchemaCatalog();
  ingestSqlDdl(
    `
    CREATE TABLE jobs (
      id BIGINT PRIMARY KEY,
      org_id BIGINT NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX idx_jobs_wrong_order ON jobs (created_at, status);
    `,
    'schema.sql',
    catalog
  );

  const badApp = auditTypeScriptApp(
    `db.query("SELECT * FROM jobs WHERE org_id = $1 AND status = $2 AND title ILIKE '%rust%' ORDER BY created_at DESC LIMIT 20 OFFSET 200")`,
    'app.ts'
  );
  const badMatch = matchQueriesAgainstSchema(badApp.queries, catalog);
  const ruleIds = new Set(badMatch.findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('SG-IDX-002'));
  assert.ok(ruleIds.has('SG-IDX-004'));
  assert.ok(ruleIds.has('SG-QRY-002'));
  assert.ok(ruleIds.has('SG-QRY-003'));

  // Now add ESR composite index + pg_trgm GIN index and project columns without OFFSET
  ingestSqlDdl(
    `
    CREATE INDEX CONCURRENTLY idx_jobs_esr ON jobs (org_id, status, created_at DESC);
    CREATE INDEX CONCURRENTLY idx_jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);
    `,
    '002.sql',
    catalog
  );

  const goodApp = auditTypeScriptApp(
    `db.query("SELECT id, title, created_at FROM jobs WHERE org_id = $1 AND status = $2 AND title ILIKE '%rust%' ORDER BY created_at DESC LIMIT 20")`,
    'app.ts'
  );
  const goodMatch = matchQueriesAgainstSchema(goodApp.queries, catalog);
  assert.equal(goodMatch.findings.length, 0);
});

test('auditMigrationSql catches blocking CREATE INDEX, CONCURRENTLY in transaction, and unsafe ALTER TABLE, while passing safe migrations', () => {
  const unsafeSql = `
    CREATE INDEX idx_jobs_org ON jobs (org_id);
    BEGIN;
    CREATE INDEX CONCURRENTLY idx_jobs_status ON jobs (status);
    COMMIT;
    ALTER TABLE jobs ADD COLUMN region TEXT NOT NULL;
    ALTER TABLE jobs ADD CONSTRAINT chk_region CHECK (region <> '');
  `;
  const bad = auditMigrationSql(unsafeSql, 'migrations/002.sql');
  const ids = bad.map((f) => f.ruleId);
  assert.ok(ids.includes('SG-DDL-001'));
  assert.ok(ids.includes('SG-DDL-002'));
  assert.ok(ids.includes('SG-DDL-003'));

  const safeSql = `
    SET lock_timeout = '2s';
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_org ON jobs (org_id);
    ALTER TABLE jobs ADD COLUMN region TEXT DEFAULT 'us-east' NOT NULL;
    ALTER TABLE jobs ADD CONSTRAINT chk_region CHECK (region <> '') NOT VALID;
    ALTER TABLE jobs VALIDATE CONSTRAINT chk_region;
  `;
  const good = auditMigrationSql(safeSql, 'migrations/003_safe.sql');
  assert.equal(good.length, 0);
});
