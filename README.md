# scangate

**Zero-LLM PostgreSQL & ORM sequential-scan, ESR index, N+1 amplification, `EXPLAIN` JSON, and zero-downtime DDL migration gate with deterministic B-tree and trigram benchmarking.**

100% local execution with zero external database connections, zero network calls, and zero paid API keys. Powered by a comment/dollar-quote-aware SQL parser, TypeScript Compiler AST analysis, Django/Prisma/Drizzle/SQL schema ingestion, Equality-Sort-Range (ESR) composite index synthesis, recursive PostgreSQL `EXPLAIN (FORMAT JSON)` forensics, and an in-memory B-tree & `pg_trgm` execution benchmarker.

[![CI](https://github.com/md1qamar/scangate/actions/workflows/ci.yml/badge.svg)](https://github.com/md1qamar/scangate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2563eb.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-16a34a.svg)](https://nodejs.org/)
[![SARIF 2.1.0](https://img.shields.io/badge/SARIF-2.1.0-0284c7.svg)](#cli-reference)
[![Agent Skills](https://img.shields.io/badge/Agent_Skills-SKILL.md-111827.svg)](./SKILL.md)
[![Zero Paid APIs](https://img.shields.io/badge/paid_APIs-0-059669.svg)](#architecture)

---

## Why `scangate`?

ORMs, query builders, and AI coding agents routinely write queries and migrations that pass unit tests on 10 rows in development, then cause 16-second sequential scans, millions of N+1 roundtrips, or production table locks:

1. **Missing foreign-key, substring (`pg_trgm`), expression, and ESR composite indexes (`SG-IDX-001` – `SG-IDX-005`)**: PostgreSQL does not auto-index foreign keys, leading-wildcard `ILIKE '%term%'` / Prisma `contains` / Django `__icontains` bypass B-trees without `gin_trgm_ops`, wrapping columns in `LOWER()`/`DATE()` defeats indexes, and composite indexes ordered `(created_at, status)` instead of Equality → Sort → Range (`(org_id, status, created_at DESC)`) still force heap filters and disk sorts.
2. **N+1 loops, deep `OFFSET`, `SELECT *`, and `NOT IN` null traps (`SG-QRY-001` – `SG-QRY-005`)**: AST inspection across TypeScript/JavaScript (`pg`, `Prisma`, `Drizzle`, `TypeORM`, `Knex`) and Python (`Django ORM`, `SQLAlchemy`, `psycopg`) catches queries executed inside `for`/`while`/`.map(async ...)` loops, deep `OFFSET` scans, wide `SELECT *` blocking Index-Only Scans, and `NOT IN (SELECT ...)` nullability bugs.
3. **Lock-unsafe DDL migrations (`SG-DDL-001` – `SG-DDL-003`)**: Catches `CREATE INDEX` / `DROP INDEX` without `CONCURRENTLY`, `CONCURRENTLY` accidentally wrapped inside `BEGIN ... COMMIT` (runtime deploy failure), `ALTER COLUMN ... TYPE` full table rewrites, `ADD CONSTRAINT` without `NOT VALID`, and `ALTER TABLE` lacking `SET lock_timeout`.
4. **`EXPLAIN (FORMAT JSON)` forensics & deterministic local benchmarking (`SG-EXP-001` – `SG-EXP-005`, `scangate bench`)**: Diagnoses real Postgres `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plans and empirically measures `Seq Scan` vs `GIN pg_trgm`, single-column vs ESR composite B-tree, and `N+1` vs batched `ANY($1)` locally in milliseconds.

---

## Quick Start

```bash
git clone https://github.com/md1qamar/scangate.git
cd scangate
npm install
npm run typecheck
npm test
```

Run the self-contained offline walkthrough (`scangate demo --no-color`):

```bash
node dist/cli.js demo --no-color
```

<details>
<summary>Verified output from <code>node dist/cli.js demo --no-color</code></summary>

```text
=== 1. Baseline Static Audit (Leaky Queries + Blocking Migration) ===
scangate v0.1.0 :: FAIL (Health 0/100, Grade F)
Scope: 2 file(s) [sql=1, schema=0, app=1, migrations=1] | Tables=2, Indexes=3, Queries=3 | Time: 53ms
Counts: critical=3, high=4, medium=2, low=1 | failOn=high, minScore=70

[CRITICAL] SG-DDL-001 migrations/001_init.sql:15:1
  CREATE INDEX without CONCURRENTLY acquires a blocking table lock
  Evidence: CREATE INDEX idx_jobs_created ON jobs (created_at)
  Fix: Add CONCURRENTLY (CREATE INDEX CONCURRENTLY ...) and execute outside a transaction block.
  SQL: CREATE INDEX CONCURRENTLY idx_jobs_created ON jobs (created_at);
[CRITICAL] SG-IDX-002 src/jobs-service.ts:2:22
  Substring/pattern filter on "jobs.title" (ILIKE) lacks a GIN pg_trgm index
  Evidence: title ILIKE $3
  Fix: Enable pg_trgm and add a GIN (gin_trgm_ops) index on "jobs.title", or switch to prefix/tsvector search.
  SQL: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);
[CRITICAL] SG-QRY-001 src/jobs-service.ts:8:11
  Database/ORM query executed inside an iterative loop (N+1 amplification)
  Evidence: db.query(SELECT name FROM companies WHERE id = $1)
  Fix: Hoist keys before the loop and batch into a single WHERE col = ANY($1) / IN (...) query, JOIN, or DataLoader.
[HIGH] SG-IDX-001 migrations/001_init.sql:6:1
  Foreign key (company_id) on "jobs" -> "companies" has no supporting index
  Evidence: jobs.company_id REFERENCES companies(id)
  Fix: Create a B-tree index on (company_id) so parent deletes/updates and joins avoid sequential scans.
  SQL: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_company_id ON jobs (company_id);
[HIGH] SG-DDL-003 migrations/001_init.sql:16:1
  Adding constraint on "jobs" without NOT VALID scans the full table while holding a write-blocking lock
  Evidence: ALTER TABLE jobs ADD CONSTRAINT chk_status CHECK (status IN ('open', 'paused', 'closed'))
  Fix: Split into ADD CONSTRAINT ... NOT VALID (fast metadata lock) followed by VALIDATE CONSTRAINT (SHARE UPDATE EXCLUSIVE).
  SQL: ALTER TABLE jobs ADD CONSTRAINT chk_status CHECK (status IN ('open', 'paused', 'closed')) NOT VALID;
[HIGH] SG-IDX-004 src/jobs-service.ts:2:22
  Query on "jobs" lacks an Equality-Sort-Range (ESR) aligned index (org_id, status, created_at DESC)
  Evidence: Existing indexes: jobs_pkey(id); idx_jobs_created(created_at) | Query: SELECT * FROM jobs WHERE org_id = $1 AND status = $2 AND title ILIKE $3 ORDER BY created_at DESC LIM
  Fix: Add composite B-tree index (org_id, status, created_at DESC) following Equality -> Sort -> Range column order.
  SQL: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_org_id_status_created_at ON jobs (org_id, status, created_at DESC);
[HIGH] SG-IDX-003 src/jobs-service.ts:14:10
  Non-sargable LOWER() predicate on "users.email" bypasses B-tree indexes
  Evidence: LOWER(email) = $1
  Fix: Unwrap "email" from LOWER() or add a matching expression index.
  SQL: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_lower_email ON users ((lower(email)));
...

=== 2. PostgreSQL EXPLAIN (FORMAT JSON) Plan Forensics ===
scangate explain v0.1.0 :: FAIL (Health 53/100, Grade D)
Plan: explain-search.json | Nodes=2 | Execution: 1614.8ms
Counts: critical=1, high=1, medium=1, low=0

[HIGH] SG-EXP-003 explain-search.json:1:1
  Sort spilled to disk (external merge, 4120 kB) on [created_at DESC]
[CRITICAL] SG-EXP-001 explain-search.json:1:1
  Seq Scan on "jobs" touched 20000 rows (Filter discarded 93%)
[MEDIUM] SG-EXP-004 explain-search.json:1:1
  Planner misestimated rows on Seq Scan (jobs): planned 40 vs actual 1420 (36x skew)

=== 3. Synthesized Zero-Downtime Remediation SQL ===
-- Generated by scangate v0.1.0
-- Execute outside an explicit transaction block (CONCURRENTLY cannot run inside a transaction).
SET lock_timeout = '2s';
SET statement_timeout = '60s';

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_company_id ON jobs (company_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_org_id_status_created_at ON jobs (org_id, status, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_lower_email ON users ((lower(email)));
ANALYZE jobs;

=== 4. Deterministic Local Index & N+1 Benchmark ===
scangate bench v0.1.0 :: rows=8000, seed=20261231, totalTime=121ms

=== Substring Search: ILIKE '%engineer%' (Seq Scan vs GIN pg_trgm) ===
Speedup: 7.87x faster | Scan Reduction: 33.76x fewer rows evaluated
  - Seq Scan (title ILIKE '%engineer%'): time=1.44ms, rowsEval=8000, queries=1, pages=100, results=237
  - Bitmap Index Scan (USING gin (title gin_trgm_ops)): time=0.183ms, rowsEval=237, queries=1, pages=9, results=237

=== Filtered Pagination: WHERE org_id = 7 AND status = open ORDER BY created_at DESC LIMIT 20 ===
Speedup: 10x faster | Scan Reduction: 400x fewer rows evaluated
  - Seq Scan + Sort: time=0.14ms, rowsEval=8000, queries=1, pages=100, results=20
  - Index Scan (status) + Heap Filter (org_id) + Sort: time=0.255ms, rowsEval=2670, queries=1, pages=67, results=20
  - Index Scan (org_id, status, created_at DESC) [0 sorts]: time=0.014ms, rowsEval=20, queries=1, pages=4, results=20

=== N+1 Query Amplification: 200 Jobs -> Company Resolution ===
Speedup: 8.4x faster | Scan Reduction: 101.03x fewer rows evaluated
  - 1 parent query + 200 child queries in loop: time=0.916ms, rowsEval=20206, queries=201, pages=402, results=200
  - Batched WHERE id = ANY($1) / Hash Join (2 queries): time=0.109ms, rowsEval=200, queries=2, pages=6, results=200

=== 5. Post-Hardening Re-Audit ===
scangate v0.1.0 :: PASS (Health 100/100, Grade A)
Scope: 2 file(s) [sql=1, schema=0, app=1, migrations=1] | Tables=3, Indexes=7, Queries=3 | Time: 13ms
Counts: critical=0, high=0, medium=0, low=0 | failOn=high, minScore=70

No sequential-scan hazards, N+1 loops, or blocking DDL migrations detected.
```

</details>

Self-audit against `scangate` itself:

```bash
node dist/cli.js audit . --no-color
```

```text
scangate v0.1.0 :: PASS (Health 100/100, Grade A)
Scope: 16 file(s) [sql=0, schema=0, app=16, migrations=0] | Tables=0, Indexes=0, Queries=0 | Time: 276ms
Counts: critical=0, high=0, medium=0, low=0 | failOn=high, minScore=70

No sequential-scan hazards, N+1 loops, or blocking DDL migrations detected.
```

---

## CLI Reference

| Command | Purpose |
| --- | --- |
| `scangate audit [dir]` | Audit SQL DDL, Prisma/Drizzle/Django schemas, TS/JS/Python queries, and migrations (`--format text\|json\|sarif\|html`, `--out`, `--fail-on`, `--min-score`, `--ignore`, `--include-tests`). |
| `scangate explain <plan.json>` | Diagnose PostgreSQL `EXPLAIN (FORMAT JSON)` / `EXPLAIN ANALYZE` plans (`--format text\|json\|sarif`, `--fail-on`, `--min-score`). |
| `scangate fix [dir]` | Synthesize deduplicated, ESR-subsumed `CREATE INDEX CONCURRENTLY` + `lock_timeout` SQL (`--format sql\|json`, `--out`). |
| `scangate bench` | Run deterministic local B-tree, `pg_trgm` GIN, and N+1 execution benchmark (`--rows`, `--scenario`, `--seed`, `--format text\|json`). |
| `scangate diff <baseline.json> [dir]` | Gate PRs solely on newly introduced query/index/migration regressions (`--fail-on`, `--format text\|json`). |
| `scangate demo` | Execute a self-contained offline walkthrough on a synthetic leaky repository and `EXPLAIN` plan. |

---

## Architecture

| Module | Responsibility |
| --- | --- |
| `src/sql-parser.ts` | Comment/literal/dollar-quote-aware SQL splitter and clause/predicate classifier (`eq`, `in`, `range`, `like_prefix`, `like_contains`, `fts`, `expr`). |
| `src/schema.ts` | Unified `SchemaCatalog` builder across SQL DDL, Prisma (`schema.prisma`), Drizzle (`pgTable` AST), and Django (`models.py`); detects missing FK indexes and redundant prefix indexes. |
| `src/app-auditor.ts` | TypeScript Compiler AST and Python query/loop auditor detecting embedded SQL, Prisma, Drizzle, Django ORM, SQLAlchemy, and N+1 query loops. |
| `src/query-matcher.ts` | Matches every extracted query against `SchemaCatalog` using Equality-Sort-Range (ESR) B-tree prefix alignment and `pg_trgm`/expression index checks. |
| `src/migration-auditor.ts` | Audits DDL migrations for missing `CONCURRENTLY`, `CONCURRENTLY` inside `BEGIN..COMMIT`, table-rewriting `ALTER COLUMN ... TYPE`, missing `NOT VALID`, and missing `lock_timeout`. |
| `src/explain-analyzer.ts` | Recursive PostgreSQL `EXPLAIN (FORMAT JSON)` analyzer detecting high-discard `Seq Scan`, `Nested Loop` amplification, disk `Sort`/hash spills, `10x+` cardinality skew, and `Heap Fetches`. |
| `src/bench.ts` | Deterministic Mulberry32-seeded local B-tree, `pg_trgm` trigram inverted index, and batched hash-join benchmarker. |
| `src/fixer.ts` & `src/report.ts` | Subsumption-aware SQL migration generator (`CONCURRENTLY` outside transactions) and `text` / `json` / `sarif` (2.1.0) / `html` formatters. |

---

## License

MIT © 2026 [md1qamar](./LICENSE)
