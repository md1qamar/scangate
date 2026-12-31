import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditSchemaCatalog,
  createSchemaCatalog,
  ingestDjangoModels,
  ingestDrizzleSchema,
  ingestPrismaSchema,
  ingestSqlDdl,
  maskSqlLiteralsAndComments,
  parseSqlQuery,
  splitSqlStatements,
} from '../src/index.js';

test('maskSqlLiteralsAndComments & splitSqlStatements respect strings, comments, and dollar quotes', () => {
  const sql = `
    -- comment with ; semicolon
    SELECT 'hello;world' AS txt, /* nested /* ; */ comment */ id FROM jobs WHERE status = 'open';
    DO $$ BEGIN RAISE NOTICE 'keep;inside'; END $$;
    CREATE INDEX CONCURRENTLY idx_a ON jobs (org_id);
  `;
  const masked = maskSqlLiteralsAndComments(sql);
  assert.equal(masked.length, sql.length);
  const stmts = splitSqlStatements(sql);
  assert.equal(stmts.length, 3);
  assert.match(stmts[0]!.text, /^SELECT/);
  assert.match(stmts[1]!.text, /^DO \$\$/);
  assert.match(stmts[2]!.text, /^CREATE INDEX CONCURRENTLY/);
});

test('parseSqlQuery classifies predicates, ESR parts, non-sargable functions, and pagination hazards', () => {
  const q = parseSqlQuery(
    `SELECT * FROM jobs j
     WHERE j.org_id = $1 AND LOWER(j.email) = $2 AND j.title ILIKE '%engineer%'
       AND j.created_at >= $3 AND j.id NOT IN (SELECT job_id FROM archive)
     ORDER BY j.created_at DESC
     LIMIT 25 OFFSET 500`,
    { file: 'q.sql', line: 1, column: 1, sourceKind: 'sql' }
  );

  assert.equal(q.kind, 'SELECT');
  assert.equal(q.hasSelectStar, true);
  assert.equal(q.hasNotInSubquery, true);
  assert.equal(q.limit, 25);
  assert.equal(q.offset, 500);
  assert.equal(q.orderBy.length, 1);
  assert.equal(q.orderBy[0]!.column, 'created_at');
  assert.equal(q.orderBy[0]!.direction, 'DESC');

  const byCol = new Map(q.predicates.map((p) => [p.column, p]));
  assert.equal(byCol.get('org_id')?.kind, 'eq');
  assert.equal(byCol.get('email')?.kind, 'expr');
  assert.equal(byCol.get('email')?.wrappedFunction, 'lower');
  assert.equal(byCol.get('title')?.kind, 'like_contains');
  assert.equal(byCol.get('created_at')?.kind, 'range');
});

test('ingestSqlDdl + auditSchemaCatalog catches missing FK index and redundant left-prefix index', () => {
  const catalog = createSchemaCatalog();
  ingestSqlDdl(
    `
    CREATE TABLE companies (id BIGINT PRIMARY KEY);
    CREATE TABLE jobs (
      id BIGINT PRIMARY KEY,
      org_id BIGINT NOT NULL,
      company_id BIGINT NOT NULL REFERENCES companies(id),
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX idx_jobs_org ON jobs (org_id);
    CREATE INDEX idx_jobs_org_created ON jobs (org_id, created_at DESC);
    CREATE INDEX idx_jobs_temp ON jobs (created_at);
    DROP INDEX idx_jobs_temp;
    `,
    'schema.sql',
    catalog
  );

  const jobs = catalog.tables.get('jobs');
  assert.ok(jobs);
  assert.equal(jobs.indexes.some((i) => i.name === 'idx_jobs_temp'), false);

  const findings = auditSchemaCatalog(catalog);
  assert.ok(findings.some((f) => f.ruleId === 'SG-IDX-001' && f.message.includes('company_id')));
  assert.ok(findings.some((f) => f.ruleId === 'SG-IDX-005' && f.message.includes('idx_jobs_org')));
});

test('ingestPrismaSchema, ingestDrizzleSchema, and ingestDjangoModels populate catalog accurately', () => {
  const catalog = createSchemaCatalog();

  ingestPrismaSchema(
    `
    model JobPost {
      id        Int      @id
      orgId     Int      @map("org_id")
      companyId Int      @map("company_id")
      company   Company  @relation(fields: [companyId], references: [id])
      status    String
      createdAt DateTime @map("created_at")
      @@index([orgId, status, createdAt(sort: Desc)])
      @@map("job_posts")
    }
    `,
    'prisma/schema.prisma',
    catalog
  );

  const prismaTable = catalog.tables.get('job_posts');
  assert.ok(prismaTable);
  assert.ok(prismaTable.indexes.some((i) => i.columns.map((c) => c.name).join(',') === 'org_id,status,created_at'));

  ingestDrizzleSchema(
    `
    import { pgTable, bigint, text, index } from 'drizzle-orm/pg-core';
    export const invoices = pgTable('invoices', {
      id: bigint('id', { mode: 'number' }).primaryKey(),
      tenantId: bigint('tenant_id', { mode: 'number' }).notNull(),
      status: text('status').notNull(),
    }, (t) => [
      index('idx_invoices_tenant_status').on(t.tenantId, t.status),
    ]);
    `,
    'src/db/schema.ts',
    catalog
  );
  const drizzleTable = catalog.tables.get('invoices');
  assert.ok(drizzleTable);
  assert.ok(drizzleTable.indexes.some((i) => i.columns.map((c) => c.name).join(',') === 'tenant_id,status'));

  ingestDjangoModels(
    `
    class JobListing(models.Model):
        company = models.ForeignKey('Company', on_delete=models.CASCADE)
        title = models.CharField(max_length=200)
        status = models.CharField(max_length=32)

        class Meta:
            db_table = 'job_listings'
            indexes = [
                models.Index(fields=['status', '-id']),
                GinIndex(fields=['title'], opclasses=['gin_trgm_ops']),
            ]
    `,
    'jobs/models.py',
    catalog
  );
  const djangoTable = catalog.tables.get('job_listings');
  assert.ok(djangoTable);
  assert.ok(djangoTable.indexes.some((i) => i.method === 'gin' && i.columns[0]?.opclass === 'gin_trgm_ops'));
  assert.ok(djangoTable.indexes.some((i) => i.columns.map((c) => c.name).join(',') === 'company_id'));
});
