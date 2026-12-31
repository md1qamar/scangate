import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { auditPythonApp, auditTypeScriptApp } from './app-auditor.js';
import { toPosixRelative } from './fingerprint.js';
import { deduplicateFixes } from './fixer.js';
import { auditMigrationSql } from './migration-auditor.js';
import { matchQueriesAgainstSchema } from './query-matcher.js';
import { computeScore, countBySeverity, evaluateGatePass, SEVERITY_RANK, TOOL_VERSION } from './rules.js';
import {
  auditSchemaCatalog,
  createSchemaCatalog,
  ingestDjangoModels,
  ingestDrizzleSchema,
  ingestPrismaSchema,
  ingestSqlDdl,
} from './schema.js';
import { parseSqlQuery, splitSqlStatements } from './sql-parser.js';
import { AuditReport, DiffReport, Finding, FixProposal, ParsedSqlQuery, Severity } from './types.js';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.scangate',
]);

export interface AuditOptions {
  failOn?: Severity | 'none';
  minScore?: number;
  ignore?: string[];
  includeTests?: boolean;
}

function isTestFilePath(relPosix: string): boolean {
  return (
    /(?:^|\/)(?:test|tests|__tests__|fixtures)(?:\/|$)/i.test(relPosix) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(relPosix) ||
    /(?:^|\/)(?:test_.*\.py|.*_test\.py)$/i.test(relPosix)
  );
}

function isMigrationSqlPath(relPosix: string, content: string): boolean {
  if (/(?:^|\/)(?:migrations?|drizzle|db\/migrate|alembic)(?:\/|$)/i.test(relPosix)) {
    return true;
  }
  return /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|ALTER\s+TABLE)\b/i.test(content);
}

function collectProjectFiles(rootDir: string, ignorePatterns: string[], includeTests: boolean): string[] {
  const files: string[] = [];
  const stat = fs.statSync(rootDir);
  if (stat.isFile()) {
    return [rootDir];
  }

  function walk(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const rel = toPosixRelative(rootDir, fullPath);
      if (ignorePatterns.some((pat) => rel.includes(pat))) continue;

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        if (!includeTests && isTestFilePath(rel)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (
          ext === '.sql' ||
          ext === '.prisma' ||
          ext === '.ts' ||
          ext === '.tsx' ||
          ext === '.js' ||
          ext === '.mjs' ||
          ext === '.cjs' ||
          ext === '.jsx' ||
          ext === '.py'
        ) {
          files.push(fullPath);
        }
      }
    }
  }

  walk(rootDir);
  return files.sort();
}

/**
 * Runs the complete static schema, query, ORM, and migration audit across a repository or file.
 */
export function auditProject(targetPath: string, options: AuditOptions = {}): AuditReport {
  const start = performance.now();
  const resolvedTarget = path.resolve(targetPath);
  const failOn = options.failOn ?? 'high';
  const minScore = options.minScore ?? 70;
  const ignore = options.ignore ?? [];
  const includeTests = options.includeTests ?? false;

  if (!fs.existsSync(resolvedTarget)) {
    throw new Error(`Target path does not exist: ${resolvedTarget}`);
  }

  const rootBase = fs.statSync(resolvedTarget).isDirectory()
    ? resolvedTarget
    : path.dirname(resolvedTarget);

  const files = collectProjectFiles(resolvedTarget, ignore, includeTests);
  const catalog = createSchemaCatalog();
  const allFindings: Finding[] = [];
  const allQueries: ParsedSqlQuery[] = [];
  const allFixes: FixProposal[] = [];

  let sqlFiles = 0;
  let schemaFiles = 0;
  let appFiles = 0;
  let migrationFiles = 0;

  const fileContents = new Map<string, { rel: string; content: string; ext: string }>();
  for (const full of files) {
    const stat = fs.statSync(full);
    if (stat.size > 2 * 1024 * 1024) continue;
    const rel = toPosixRelative(rootBase, full);
    const content = fs.readFileSync(full, 'utf8');
    const ext = path.extname(full).toLowerCase();
    fileContents.set(full, { rel, content, ext });
  }

  // Pass 1: Ingest schemas & DDL migrations in deterministic order
  for (const { rel, content, ext } of fileContents.values()) {
    if (ext === '.sql') {
      sqlFiles++;
      ingestSqlDdl(content, rel, catalog);
      if (isMigrationSqlPath(rel, content)) {
        migrationFiles++;
        allFindings.push(...auditMigrationSql(content, rel));
      }
      // Also extract non-DDL SELECT/UPDATE/DELETE queries in .sql files
      for (const stmt of splitSqlStatements(content)) {
        if (/^(?:WITH|SELECT|UPDATE|DELETE)\b/i.test(stmt.normalized)) {
          allQueries.push(
            parseSqlQuery(stmt.text, {
              file: rel,
              line: stmt.line,
              column: stmt.column,
              sourceKind: 'sql',
            })
          );
        }
      }
    } else if (ext === '.prisma') {
      schemaFiles++;
      ingestPrismaSchema(content, rel, catalog);
    } else if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.jsx') {
      if (/\bpgTable\s*\(/.test(content)) {
        const beforeCount = catalog.tables.size;
        ingestDrizzleSchema(content, rel, catalog);
        if (catalog.tables.size > beforeCount) schemaFiles++;
      }
    } else if (ext === '.py') {
      if (/\bmodels\.Model\b/.test(content)) {
        const beforeCount = catalog.tables.size;
        ingestDjangoModels(content, rel, catalog);
        if (catalog.tables.size > beforeCount) schemaFiles++;
      }
    }
  }

  // Pass 2: Audit schema-level invariants (FK indexes, redundant prefix indexes)
  const schemaFindings = auditSchemaCatalog(catalog);
  allFindings.push(...schemaFindings);
  for (const f of schemaFindings) {
    if (f.suggestedSql && f.ruleId === 'SG-IDX-001') {
      allFixes.push({
        id: f.fingerprint,
        kind: 'create_index',
        sql: f.suggestedSql,
        rationale: f.message,
        ruleIds: [f.ruleId],
      });
    }
  }

  // Pass 3: Audit application files (TS/JS AST + Python)
  for (const { rel, content, ext } of fileContents.values()) {
    if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.jsx') {
      appFiles++;
      const res = auditTypeScriptApp(content, rel);
      allFindings.push(...res.findings);
      allQueries.push(...res.queries);
    } else if (ext === '.py') {
      appFiles++;
      const res = auditPythonApp(content, rel);
      allFindings.push(...res.findings);
      allQueries.push(...res.queries);
    }
  }

  // Pass 4: Match extracted queries against SchemaCatalog
  const matchRes = matchQueriesAgainstSchema(allQueries, catalog);
  allFindings.push(...matchRes.findings);
  allFixes.push(...matchRes.fixes);

  // Deduplicate and sort findings deterministically
  const uniqueFindings = new Map<string, Finding>();
  for (const f of allFindings) {
    const k = `${f.ruleId}:${f.file}:${f.line}:${f.fingerprint}`;
    if (!uniqueFindings.has(k)) uniqueFindings.set(k, f);
  }

  const findings = [...uniqueFindings.values()].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) return fileDiff;
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });

  const fixes = deduplicateFixes(allFixes);
  const counts = countBySeverity(findings);
  const { score, grade } = computeScore(findings);
  const passed = evaluateGatePass(findings, score, failOn, minScore);

  let indexesDiscovered = 0;
  for (const tbl of catalog.tables.values()) {
    indexesDiscovered += tbl.indexes.length;
  }

  return {
    tool: 'scangate',
    version: TOOL_VERSION,
    target: path.basename(resolvedTarget) || resolvedTarget,
    failOn,
    minScore,
    passed,
    summary: {
      filesScanned: fileContents.size,
      sqlFiles,
      schemaFiles,
      appFiles,
      migrationFiles,
      tablesDiscovered: catalog.tables.size,
      indexesDiscovered,
      queriesAnalyzed: allQueries.length,
      counts,
      totalFindings: findings.length,
      score,
      grade,
      passed,
      durationMs: Math.round(performance.now() - start),
    },
    findings,
    fixes,
  };
}

/**
 * Compares the current audit against a saved JSON baseline report and flags only regressions.
 */
export function diffBaseline(
  baselinePath: string,
  targetPath: string,
  options: AuditOptions = {}
): DiffReport {
  const resolvedBaseline = path.resolve(baselinePath);
  if (!fs.existsSync(resolvedBaseline)) {
    throw new Error(`Baseline file not found: ${resolvedBaseline}`);
  }
  const raw = JSON.parse(fs.readFileSync(resolvedBaseline, 'utf8')) as { findings?: Finding[] };
  const baselineFindings = Array.isArray(raw.findings) ? raw.findings : [];
  const baseKeys = new Set(baselineFindings.map((f) => f.fingerprint));

  const current = auditProject(targetPath, options);
  const currentKeys = new Set(current.findings.map((f) => f.fingerprint));

  const newFindings = current.findings.filter((f) => !baseKeys.has(f.fingerprint));
  const unchangedCount = current.findings.length - newFindings.length;
  const resolvedCount = baselineFindings.filter((f) => !currentKeys.has(f.fingerprint)).length;

  const failOn = options.failOn ?? 'high';
  const passed =
    failOn === 'none'
      ? true
      : !newFindings.some((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[failOn]);

  return {
    tool: 'scangate',
    version: TOOL_VERSION,
    baselinePath: path.basename(resolvedBaseline),
    target: current.target,
    newFindings,
    resolvedCount,
    unchangedCount,
    passed,
  };
}
