import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  auditProject,
  diffBaseline,
  formatHtmlReport,
  formatSarif,
  runDemo,
} from '../src/index.js';

const CLI_PATH = path.resolve(process.cwd(), 'dist', 'cli.js');

test('auditProject end-to-end detects issues, exports valid SARIF/HTML, and diffBaseline isolates regressions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scangate-e2e-'));
  try {
    fs.mkdirSync(path.join(tmp, 'migrations'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, 'migrations', '001.sql'),
      `CREATE TABLE users (id BIGINT PRIMARY KEY, email TEXT NOT NULL);
       CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL);
       CREATE INDEX idx_orders_created ON orders (created_at);`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmp, 'src', 'repo.ts'),
      `export async function listOrders(db: any) {
        return db.query('SELECT id, status FROM orders WHERE user_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 20', [1, 'paid']);
      }`,
      'utf8'
    );

    const report1 = auditProject(tmp, { failOn: 'high', minScore: 70 });
    assert.equal(report1.passed, false);
    assert.ok(report1.findings.some((f) => f.ruleId === 'SG-DDL-001'));
    assert.ok(report1.findings.some((f) => f.ruleId === 'SG-IDX-001'));
    assert.ok(report1.findings.some((f) => f.ruleId === 'SG-IDX-004'));

    const sarif = JSON.parse(formatSarif(report1.findings)) as { version: string; runs: Array<{ results: unknown[] }> };
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0]!.results.length, report1.findings.length);

    const html = formatHtmlReport(report1);
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /SG-DDL-001/);

    // Save baseline JSON, verify diff passes with 0 new findings
    const baselinePath = path.join(tmp, 'baseline.json');
    fs.writeFileSync(baselinePath, JSON.stringify(report1, null, 2), 'utf8');
    const cleanDiff = diffBaseline(baselinePath, tmp);
    assert.equal(cleanDiff.passed, true);
    assert.equal(cleanDiff.newFindings.length, 0);

    // Introduce a new N+1 regression and verify diff fails only on the new finding
    fs.writeFileSync(
      path.join(tmp, 'src', 'new-endpoint.ts'),
      `export async function loadUsers(db: any, ids: number[]) {
        for (const id of ids) {
          await db.query('SELECT id FROM users WHERE id = $1', [id]);
        }
      }`,
      'utf8'
    );
    const badDiff = diffBaseline(baselinePath, tmp);
    assert.equal(badDiff.passed, false);
    assert.ok(badDiff.newFindings.some((f) => f.ruleId === 'SG-QRY-001'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runDemo executes end-to-end and transitions from FAIL to PASS', () => {
  const out = runDemo({ useColor: false });
  assert.match(out, /1\. Baseline Static Audit/);
  assert.match(out, /FAIL/);
  assert.match(out, /5\. Post-Hardening Re-Audit/);
  assert.match(out, /PASS \(Health 100\/100, Grade A\)/);
});

test('CLI supports self-audit (100/100 PASS), bench JSON, and help exit code 0', () => {
  const helpOut = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /scangate v0\.1\.0/);

  const selfAudit = spawnSync(
    process.execPath,
    [CLI_PATH, 'audit', '.', '--format', 'json', '--no-color'],
    { encoding: 'utf8' }
  );
  assert.equal(selfAudit.status, 0, selfAudit.stderr || selfAudit.stdout);
  const parsed = JSON.parse(selfAudit.stdout) as { passed: boolean; summary: { score: number } };
  assert.equal(parsed.passed, true);
  assert.equal(parsed.summary.score, 100);

  const benchOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'bench', '--rows', '2000', '--format', 'json'],
    { encoding: 'utf8' }
  );
  const benchJson = JSON.parse(benchOut) as { rows: number; scenarios: unknown[] };
  assert.equal(benchJson.rows, 2000);
  assert.equal(benchJson.scenarios.length, 3);
});
