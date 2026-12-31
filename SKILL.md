---
name: scangate
description: Audit SQL, ORM queries (Prisma, Drizzle, Django, SQLAlchemy), PostgreSQL EXPLAIN (FORMAT JSON) plans, and DDL migrations for sequential scans, misordered ESR composite indexes, N+1 loops, and blocking table locks. Use whenever adding queries, schema models, indexes, or migrations.
---

# scangate Skill

Run `scangate` before committing SQL queries, ORM queries, schema changes, or migrations to eliminate full-table sequential scans, N+1 amplification, and production lock outages.

## Core Workflow

1. **Audit Schema, Queries, and Migrations**
   Scan SQL DDL, Prisma/Drizzle/Django schemas, TypeScript/JavaScript/Python query code, and migration SQL:
   ```bash
   npx scangate audit . --no-color
   ```
   Export SARIF 2.1.0 for code scanning with `--format sarif --out scangate.sarif`.

2. **Synthesize Zero-Downtime Remediation SQL**
   Generate deduplicated, ESR-aligned `CREATE INDEX CONCURRENTLY` and `lock_timeout`-guarded SQL outside transaction blocks:
   ```bash
   npx scangate fix . --out migrations/remediate_indexes.sql
   ```

3. **Diagnose PostgreSQL `EXPLAIN (FORMAT JSON)` Plans**
   Inspect real query plans (`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`) for costly `Seq Scan`, `Nested Loop` inner amplification, disk `Sort` spills, `10x+` cardinality skew, and `Heap Fetches`:
   ```bash
   npx scangate explain explain-plan.json --no-color
   ```

4. **Benchmark Index Strategies Locally (Zero DB Needed)**
   Compare `Seq Scan` vs `GIN pg_trgm`, single-column vs `ESR` composite B-tree, and `N+1` vs batched `ANY($1)`:
   ```bash
   npx scangate bench --rows 12000
   ```

5. **Gate Pull Requests Against a Baseline**
   Fail CI only on newly introduced query, index, or migration regressions:
   ```bash
   npx scangate diff .scangate-baseline.json .
   ```
