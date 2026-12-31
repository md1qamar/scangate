<p align="center">
  <img src="./docs/images/hero-banner.svg" alt="scangate — Zero-LLM PostgreSQL & ORM Query-Plan, ESR Index & Migration Gate" width="100%" />
</p>

<p align="center">
  <strong>Zero-LLM PostgreSQL &amp; ORM sequential-scan, ESR composite index, N+1 amplification, <code>EXPLAIN</code> JSON, and zero-downtime DDL migration gate with deterministic local benchmarking.</strong>
</p>

<p align="center">
  <a href="https://github.com/md1qamar/scangate/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/md1qamar/scangate/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-16a34a?style=flat-square" alt="Node.js >= 20" /></a>
  <a href="#ci-gate--sarif-integration"><img src="https://img.shields.io/badge/SARIF-2.1.0-0284c7?style=flat-square" alt="SARIF 2.1.0" /></a>
  <a href="./SKILL.md"><img src="https://img.shields.io/badge/Agent_Skills-SKILL.md-111827?style=flat-square" alt="Agent Skills Standard" /></a>
  <a href="#architecture"><img src="https://img.shields.io/badge/paid_APIs-0_%C2%B7_100%25_local-059669?style=flat-square" alt="Zero Paid APIs, 100% Local" /></a>
</p>

<p align="center">
  <a href="#why-scangate">Why scangate?</a> ·
  <a href="#live-walkthrough">Live Demo</a> ·
  <a href="#rule-catalog-sg-">Rule Catalog</a> ·
  <a href="#ci-gate--sarif-integration">CI Gate</a> ·
  <a href="#quick-start--cli-reference">CLI Reference</a> ·
  <a href="#programmatic-api">API</a> ·
  <a href="#architecture">Architecture</a>
</p>

---

## Why `scangate`?

ORMs, query builders, and AI coding agents (`Claude Code`, `Codex`, `Cursor`, `Antigravity`) routinely generate queries and migrations that pass unit tests on 10 rows in SQLite or local Postgres, then cause 16-second sequential scans, millions of N+1 queries, or table-locking deploy outages in production:

<p align="center">
  <img src="./docs/images/scan-vs-esr.svg" alt="Before vs After scangate — Sequential Scans & Locking DDL vs ESR Composite Indexes & Safe Migrations" width="100%" />
</p>

| Production Failure Mode | What Developers & Coding Agents Ship | How `scangate` Catches & Fixes It |
| --- | --- | --- |
| **16-second substring searches** | `ILIKE '%term%'`, Prisma `contains`, or Django `__icontains` against plain `text` columns | Flags missing `GIN` `gin_trgm_ops` / `tsvector` indexes (`SG-IDX-002`) and synthesizes `pg_trgm` DDL (`34.58x` scan reduction on 12k rows) |
| **Misordered composite indexes** | `INDEX (created_at, status)` queried with `WHERE org_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 20` | Enforces **Equality → Sort → Range (ESR)** column alignment (`SG-IDX-004`) (`600x` scan reduction, `0` disk sorts) |
| **N+1 query amplification** | `for..of`, `.map(async ...)`, or Python `for` loops invoking `findUnique` / `pool.query` / `.objects.get()` | Traces TypeScript AST & Python loop blocks (`SG-QRY-001`) before roundtrips multiply (`100.9x` row reduction vs batched `ANY($1)`) |
| **Non-sargable & wide queries** | `LOWER(email) = $1`, `DATE(created_at) = ...`, deep `OFFSET`, `SELECT *`, or `NOT IN (SELECT ...)` | Catches B-tree bypasses (`SG-IDX-003`), `OFFSET` scans (`SG-QRY-002`), `Index Only Scan` blockers (`SG-QRY-003`), and NULL traps (`SG-QRY-004`) |
| **Production lock outages** | `CREATE INDEX` without `CONCURRENTLY`, `CONCURRENTLY` inside `BEGIN..COMMIT`, or `ALTER TABLE` without `lock_timeout` | Blocks unsafe migrations (`SG-DDL-001` – `SG-DDL-003`) and emits non-blocking `CONCURRENTLY` + `NOT VALID` remediations |

**100% local execution. Zero live database required. Zero network calls or paid API keys.**

---

## Live Walkthrough

Run the self-contained offline demonstration (`node dist/cli.js demo --no-color`) to audit a leaky repository, analyze a PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plan, synthesize zero-downtime remediation SQL, benchmark index strategies on 8,000 synthetic rows, and re-audit to `100/100`:

<details open>
<summary><b>Verified output from <code>node dist/cli.js demo --no-color</code></b></summary>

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

### Deterministic 12,000-Row Benchmark (`scangate bench --rows 12000`)

```text
scangate bench v0.1.0 :: rows=12000, seed=20261231, totalTime=180ms

=== Substring Search: ILIKE '%engineer%' (Seq Scan vs GIN pg_trgm) ===
Speedup: 5.42x faster | Scan Reduction: 34.58x fewer rows evaluated
  - Seq Scan (title ILIKE '%engineer%'): time=2.132ms, rowsEval=12000, queries=1, pages=150, results=347
  - Bitmap Index Scan (USING gin (title gin_trgm_ops)): time=0.393ms, rowsEval=347, queries=1, pages=11, results=347

=== Filtered Pagination: WHERE org_id = 7 AND status = open ORDER BY created_at DESC LIMIT 20 ===
Speedup: 12.08x faster | Scan Reduction: 600x fewer rows evaluated
  - Seq Scan + Sort: time=0.157ms, rowsEval=12000, queries=1, pages=150, results=20
  - Index Scan (status) + Heap Filter (org_id) + Sort: time=0.278ms, rowsEval=3983, queries=1, pages=100, results=20
  - Index Scan (org_id, status, created_at DESC) [0 sorts]: time=0.013ms, rowsEval=20, queries=1, pages=4, results=20

=== N+1 Query Amplification: 200 Jobs -> Company Resolution ===
Speedup: 14.62x faster | Scan Reduction: 100.9x fewer rows evaluated
  - 1 parent query + 200 child queries in loop: time=1.14ms, rowsEval=30269, queries=201, pages=402, results=200
  - Batched WHERE id = ANY($1) / Hash Join (2 queries): time=0.078ms, rowsEval=300, queries=2, pages=6, results=200
```

### Self-Audit (`node dist/cli.js audit . --no-color`)

```text
scangate v0.1.0 :: PASS (Health 100/100, Grade A)
Scope: 16 file(s) [sql=0, schema=0, app=16, migrations=0] | Tables=0, Indexes=0, Queries=0 | Time: 239ms
Counts: critical=0, high=0, medium=0, low=0 | failOn=high, minScore=70

No sequential-scan hazards, N+1 loops, or blocking DDL migrations detected.
```

---

## Rule Catalog (`SG-*`)

### Index & Schema Rules (`SG-IDX-*`)

| Rule ID | Severity | Trigger | Automated Fix / Recommendation |
| --- | --- | --- | --- |
| `SG-IDX-001` | `high` | Foreign-key column lacks a supporting leading B-tree index (SQL, Prisma `@relation`, Drizzle `.references()`, Django `db_index=False`) | Synthesizes `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_<table>_<fk> ON <table> (<fk>);` |
| `SG-IDX-002` | `critical` | Leading-wildcard `LIKE`/`ILIKE '%...'`, Prisma `contains`, Drizzle `ilike`, or Django `__icontains` without `GIN` `gin_trgm_ops` or FTS index | Synthesizes `CREATE EXTENSION IF NOT EXISTS pg_trgm;` + `USING gin (<col> gin_trgm_ops)` |
| `SG-IDX-003` | `high` | Non-sargable `LOWER()`, `DATE()`, `EXTRACT()`, `COALESCE()`, `CAST()`, or arithmetic wrapping a filter column | Suggests half-open range rewrite or matching expression index `((<fn>(<col>)))` |
| `SG-IDX-004` | `high` | Query `WHERE` equalities, `ORDER BY` sort, and ranges lack an **Equality → Sort → Range (ESR)** index prefix | Synthesizes ESR composite `CREATE INDEX CONCURRENTLY ... (eq..., sort..., range...)` |
| `SG-IDX-005` | `low` | Non-unique B-tree index is a strict left-prefix of a wider B-tree index on the same table | Suggests `DROP INDEX CONCURRENTLY IF EXISTS <narrow_idx>;` |

### Query & Amplification Rules (`SG-QRY-*`)

| Rule ID | Severity | Trigger | Automated Fix / Recommendation |
| --- | --- | --- | --- |
| `SG-QRY-001` | `critical` | SQL/ORM query inside `for`, `for..of`, `while`, `.map()`, or `.forEach()` across TS/JS AST or Python loop blocks | Hoist keys and batch via `WHERE col = ANY($1)` / `IN (...)` / `prefetch_related()` |
| `SG-QRY-002` | `medium` | `OFFSET >= 100` or parameterized `OFFSET` / Prisma `skip` / Django slice offset | Switch to indexed tuple keyset cursor `(sort_col, id) < ($1, $2)` |
| `SG-QRY-003` | `low` | Application `SELECT *` preventing PostgreSQL `Index Only Scan` | Project only required columns or add a covering `INCLUDE (...)` index |
| `SG-QRY-004` | `medium` | `NOT IN (SELECT ...)` nullability trap or unbounded list query lacking `LIMIT` | Rewrite to `NOT EXISTS` or add an explicit `LIMIT` / `take` bound |
| `SG-QRY-005` | `medium` | Cross-column `OR` (`col_a = $1 OR col_b = $2`) risking `BitmapOr` or `Seq Scan` | Index each branch column or rewrite as `UNION ALL` |

### DDL Migration Lock Rules (`SG-DDL-*`)

| Rule ID | Severity | Trigger | Automated Fix / Recommendation |
| --- | --- | --- | --- |
| `SG-DDL-001` | `critical` | `CREATE INDEX` or `DROP INDEX` without `CONCURRENTLY` | Add `CONCURRENTLY` to avoid `SHARE` / `ACCESS EXCLUSIVE` write blocks |
| `SG-DDL-002` | `critical` | `CREATE/DROP INDEX CONCURRENTLY` inside `BEGIN ... COMMIT` | Move `CONCURRENTLY` statements outside explicit transaction blocks |
| `SG-DDL-003` | `high` / `medium` | `ALTER COLUMN ... TYPE`, `ADD COLUMN ... NOT NULL` without safe default, `ADD CONSTRAINT` without `NOT VALID`, or missing `SET lock_timeout` | Prepend `SET lock_timeout = '2s';` and split constraints into `NOT VALID` + `VALIDATE CONSTRAINT` |

### `EXPLAIN (FORMAT JSON)` Plan Rules (`SG-EXP-*`)

| Rule ID | Severity | Trigger | Automated Fix / Recommendation |
| --- | --- | --- | --- |
| `SG-EXP-001` | `critical` / `high` | `Seq Scan` touching `>= 1000` rows (or discarding `>= 70%` via `Filter`) | Synthesizes targeted B-tree or `pg_trgm` GIN index from observed `Filter` |
| `SG-EXP-002` | `critical` / `high` | `Nested Loop` executing inner scan `>= 50` loops at high row volume | Index inner join key or refresh stats to enable `Hash Join` |
| `SG-EXP-003` | `high` / `medium` | `Sort Method: external` / `Disk` spill or `Hash Batches > 1` | Satisfy `ORDER BY` via ESR index or tune session `work_mem` |
| `SG-EXP-004` | `medium` | Relation `Actual Rows` vs `Plan Rows` diverges by `>= 10x` | Emits `ANALYZE <table>;` (or advises `CREATE STATISTICS`) |
| `SG-EXP-005` | `high` / `medium` | `Index Scan` discarding `> 5x` rows by filter/recheck, or `Index Only Scan` with high `Heap Fetches` | Align ESR composite column order or run `VACUUM (ANALYZE) <table>;` |

---

## CI Gate & SARIF Integration

Upload `scangate` findings straight to GitHub Code Scanning and fail pull requests only on newly introduced regressions:

```yaml
name: scangate Database Gate

on: [pull_request]

jobs:
  scangate:
    runs-on: ubuntu-latest
    permissions:
      security-events: write
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npx --yes scangate audit . --format sarif --out scangate.sarif --fail-on high
      - if: always()
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: scangate.sarif
```

For legacy repositories with existing technical debt, save a baseline once (`node dist/cli.js audit . --format json --out .scangate-baseline.json`) and gate PRs exclusively on new regressions:

```bash
node dist/cli.js diff .scangate-baseline.json . --fail-on high
```

---

## Quick Start & CLI Reference

### Installation

```bash
git clone https://github.com/md1qamar/scangate.git
cd scangate
npm install
npm run typecheck
npm test
```

### Commands

```bash
# Audit schemas, migrations, SQL, and TS/JS/Python ORM code
node dist/cli.js audit . --no-color

# Export SARIF 2.1.0 or a self-contained dark-mode HTML report
node dist/cli.js audit . --format sarif --out scangate.sarif
node dist/cli.js audit . --format html --out scangate-report.html

# Synthesize deduplicated zero-downtime remediation SQL
node dist/cli.js fix . --out migrations/remediate_indexes.sql

# Analyze PostgreSQL EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) output
node dist/cli.js explain ./explain-plan.json --no-color

# Run deterministic local B-tree, pg_trgm GIN, and N+1 benchmarks
node dist/cli.js bench --rows 12000 --scenario all

# Run the offline end-to-end demo
node dist/cli.js demo --no-color
```

### Options

| Flag | Commands | Description |
| --- | --- | --- |
| `--format <fmt>` | `audit`, `explain`, `fix`, `bench`, `diff` | Output format: `text`, `json`, `sarif`, `html` (`audit`), or `sql` (`fix`). |
| `--out <path>` | All commands | Write report or synthesized SQL directly to a file. |
| `--fail-on <sev>` | `audit`, `explain`, `diff` | Minimum severity to return exit code `1`: `critical`, `high` (default), `medium`, `low`, or `none`. |
| `--min-score <0-100>` | `audit`, `explain` | Minimum health score required to pass (default: `70`). |
| `--ignore <pattern>` | `audit`, `fix`, `diff` | Substring path pattern to skip (repeatable). |
| `--include-tests` | `audit`, `fix`, `diff` | Include `test/`, `tests/`, `*.test.*`, and `*.spec.*` files in query scanning. |
| `--rows <count>` | `bench` | Synthetic row count for local B-tree / `pg_trgm` / N+1 simulation (default: `12000`). |
| `--scenario <name>` | `bench` | `all`, `search-trigram`, `composite-esr`, or `n-plus-one`. |
| `--seed <int>` | `bench` | Deterministic Mulberry32 PRNG seed (default: `20261231`). |
| `--no-color` | `audit`, `explain`, `diff`, `demo` | Disable ANSI terminal color sequences. |

---

## Programmatic API

```ts
import fs from 'node:fs';
import {
  analyzeExplainJson,
  auditProject,
  diffBaseline,
  formatSarif,
  renderFixSql,
  runLocalBench,
} from 'scangate';

const report = auditProject('./services/api', { failOn: 'high', minScore: 80 });
if (!report.passed) {
  console.log(renderFixSql(report.fixes));
  fs.writeFileSync('scangate.sarif', formatSarif(report.findings));
}

const explain = analyzeExplainJson(fs.readFileSync('explain.json', 'utf8'), 'explain.json');
const bench = runLocalBench({ rows: 12000, scenario: 'composite-esr' });
const diff = diffBaseline('.scangate-baseline.json', './services/api');
```

---

## Architecture

<p align="center">
  <img src="./docs/images/pipeline-architecture.svg" alt="scangate Deterministic Four-Stage Architecture" width="100%" />
</p>

| Module | Responsibility |
| --- | --- |
| [`src/sql-parser.ts`](./src/sql-parser.ts) | Comment-, single-quote-, and dollar-quote-aware SQL splitter and clause/predicate classifier (`eq`, `in`, `range`, `like_prefix`, `like_contains`, `fts`, `expr`). |
| [`src/schema.ts`](./src/schema.ts) | Unified `SchemaCatalog` builder across SQL DDL, Prisma (`schema.prisma`), Drizzle (`pgTable` AST), and Django (`models.py`); detects missing FK indexes and redundant left-prefix indexes. |
| [`src/app-auditor.ts`](./src/app-auditor.ts) | TypeScript Compiler AST and Python query/loop auditor detecting embedded SQL, Prisma, Drizzle, TypeORM/Knex, Django ORM, SQLAlchemy, and N+1 query loops. |
| [`src/query-matcher.ts`](./src/query-matcher.ts) | Matches every extracted query against `SchemaCatalog` using Equality-Sort-Range (ESR) B-tree prefix alignment and `pg_trgm`/expression index checks. |
| [`src/migration-auditor.ts`](./src/migration-auditor.ts) | Audits DDL migrations for missing `CONCURRENTLY`, `CONCURRENTLY` inside `BEGIN..COMMIT`, table-rewriting `ALTER COLUMN ... TYPE`, missing `NOT VALID`, and missing `lock_timeout`. |
| [`src/explain-analyzer.ts`](./src/explain-analyzer.ts) | Recursive PostgreSQL `EXPLAIN (FORMAT JSON)` tree walker detecting high-discard `Seq Scan`, `Nested Loop` amplification, disk `Sort`/hash spills, `10x+` cardinality skew, and `Heap Fetches`. |
| [`src/bench.ts`](./src/bench.ts) | Deterministic Mulberry32-seeded local B-tree, `pg_trgm` trigram inverted index, and batched hash-join benchmarker. |
| [`src/fixer.ts`](./src/fixer.ts) & [`src/report.ts`](./src/report.ts) | Prefix-subsumed `CONCURRENTLY` SQL generator and `text` / `json` / `sarif` (2.1.0) / `html` formatters. |
| [`src/engine.ts`](./src/engine.ts), [`src/demo.ts`](./src/demo.ts) & [`src/cli.ts`](./src/cli.ts) | Workspace orchestrator, baseline `diff`, offline `demo`, and CLI entrypoint. |

### AI Coding Agent Skill

Follows the [Agent Skills Standard](./SKILL.md) so coding agents run `scangate audit`, `scangate fix`, `scangate explain`, and `scangate bench` before committing queries or migrations.

---

## License

[MIT](./LICENSE) © 2026 [`md1qamar`](https://github.com/md1qamar)
