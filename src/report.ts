import { RULES, TOOL_VERSION } from './rules.js';
import {
  AuditReport,
  BenchReport,
  DiffReport,
  ExplainReport,
  Finding,
  Severity,
} from './types.js';

function colorize(text: string, code: string, useColor: boolean): string {
  return useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function sevBadge(sev: Severity, useColor: boolean): string {
  const label = `[${sev.toUpperCase()}]`;
  if (!useColor) return label;
  if (sev === 'critical') return colorize(label, '1;31', true);
  if (sev === 'high') return colorize(label, '31', true);
  if (sev === 'medium') return colorize(label, '33', true);
  return colorize(label, '36', true);
}

function formatFindingList(findings: Finding[], useColor: boolean): string[] {
  const lines: string[] = [];
  for (const f of findings) {
    lines.push(`${sevBadge(f.severity, useColor)} ${f.ruleId} ${f.file}:${f.line}:${f.column}`);
    lines.push(`  ${f.message}`);
    if (f.evidence) lines.push(`  Evidence: ${f.evidence}`);
    lines.push(`  Fix: ${f.remediation}`);
    if (f.suggestedSql) lines.push(`  SQL: ${f.suggestedSql}`);
  }
  return lines;
}

export function formatAuditText(report: AuditReport, useColor = true): string {
  const s = report.summary;
  const status = report.passed
    ? colorize('PASS', '1;32', useColor)
    : colorize('FAIL', '1;31', useColor);

  const lines: string[] = [
    `scangate v${report.version} :: ${status} (Health ${s.score}/100, Grade ${s.grade})`,
    `Scope: ${s.filesScanned} file(s) [sql=${s.sqlFiles}, schema=${s.schemaFiles}, app=${s.appFiles}, migrations=${s.migrationFiles}] | Tables=${s.tablesDiscovered}, Indexes=${s.indexesDiscovered}, Queries=${s.queriesAnalyzed} | Time: ${s.durationMs}ms`,
    `Counts: critical=${s.counts.critical}, high=${s.counts.high}, medium=${s.counts.medium}, low=${s.counts.low} | failOn=${report.failOn}, minScore=${report.minScore}`,
  ];

  if (report.findings.length === 0) {
    lines.push('');
    lines.push('No sequential-scan hazards, N+1 loops, or blocking DDL migrations detected.');
  } else {
    lines.push('');
    lines.push(...formatFindingList(report.findings, useColor));
  }

  if (report.fixes.length > 0) {
    lines.push('');
    lines.push(`Synthesized Remediations (${report.fixes.length}):`);
    for (const fix of report.fixes) {
      lines.push(`  - ${fix.sql}`);
    }
  }

  return lines.join('\n');
}

export function formatExplainText(report: ExplainReport, useColor = true): string {
  const status = report.passed
    ? colorize('PASS', '1;32', useColor)
    : colorize('FAIL', '1;31', useColor);
  const timing =
    report.executionTimeMs !== undefined
      ? ` | Execution: ${report.executionTimeMs}ms`
      : '';

  const lines: string[] = [
    `scangate explain v${report.version} :: ${status} (Health ${report.score}/100, Grade ${report.grade})`,
    `Plan: ${report.sourceFile} | Nodes=${report.nodeCount}${timing}`,
    `Counts: critical=${report.counts.critical}, high=${report.counts.high}, medium=${report.counts.medium}, low=${report.counts.low}`,
  ];

  if (report.findings.length === 0) {
    lines.push('');
    lines.push('No scan, spill, cardinality, or loop hazards found in EXPLAIN plan.');
  } else {
    lines.push('');
    lines.push(...formatFindingList(report.findings, useColor));
  }
  return lines.join('\n');
}

export function formatBenchText(report: BenchReport): string {
  const lines: string[] = [
    `scangate bench v${report.version} :: rows=${report.rows}, seed=${report.seed}, totalTime=${report.durationMs}ms`,
  ];

  for (const sc of report.scenarios) {
    lines.push('');
    lines.push(`=== ${sc.title} ===`);
    lines.push(
      `Speedup: ${sc.speedupVsBaseline}x faster | Scan Reduction: ${sc.scanReductionRatio}x fewer rows evaluated`
    );
    for (const v of sc.variants) {
      lines.push(
        `  - ${v.strategy}: time=${v.elapsedMs}ms, rowsEval=${v.rowsEvaluated}, queries=${v.queriesExecuted}, pages=${v.simulatedPages}, results=${v.resultCount}`
      );
    }
    lines.push(`  Recommended: ${sc.recommendedSql}`);
  }

  return lines.join('\n');
}

export function formatDiffText(report: DiffReport, useColor = true): string {
  const status = report.passed
    ? colorize('PASS', '1;32', useColor)
    : colorize('FAIL', '1;31', useColor);
  const lines: string[] = [
    `scangate diff v${report.version} :: ${status}`,
    `Baseline: ${report.baselinePath} | New=${report.newFindings.length}, Resolved=${report.resolvedCount}, Unchanged=${report.unchangedCount}`,
  ];
  if (report.newFindings.length > 0) {
    lines.push('');
    lines.push(...formatFindingList(report.newFindings, useColor));
  }
  return lines.join('\n');
}

function mapSarifLevel(sev: Severity): 'error' | 'warning' | 'note' {
  if (sev === 'critical' || sev === 'high') return 'error';
  if (sev === 'medium') return 'warning';
  return 'note';
}

export function formatSarif(findings: Finding[]): string {
  const usedRuleIds = [...new Set(findings.map((f) => f.ruleId))];
  const rules = usedRuleIds.map((id) => {
    const meta = RULES[id];
    return {
      id,
      name: meta?.title || id,
      shortDescription: { text: meta?.title || id },
      fullDescription: { text: meta?.summary || id },
      help: { text: meta?.recommendation || '' },
      defaultConfiguration: {
        level: mapSarifLevel(meta?.defaultSeverity || 'medium'),
      },
    };
  });

  const results = findings.map((f) => ({
    ruleId: f.ruleId,
    level: mapSarifLevel(f.severity),
    message: { text: `${f.message} — Fix: ${f.remediation}` },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: f.file.replace(/\\/g, '/') },
          region: {
            startLine: Math.max(1, f.line),
            startColumn: Math.max(1, f.column),
          },
        },
      },
    ],
    partialFingerprints: {
      primaryLocationLineHash: f.fingerprint,
    },
  }));

  const sarif = {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'scangate',
            version: TOOL_VERSION,
            informationUri: 'https://github.com/md1qamar/scangate',
            rules,
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatHtmlReport(report: AuditReport): string {
  const rows = report.findings
    .map(
      (f) => `<tr>
  <td><span class="badge ${f.severity}">${escapeHtml(f.severity.toUpperCase())}</span></td>
  <td><code>${escapeHtml(f.ruleId)}</code></td>
  <td><code>${escapeHtml(f.file)}:${f.line}</code></td>
  <td>${escapeHtml(f.message)}<br><small>${escapeHtml(f.remediation)}</small></td>
  <td><code>${escapeHtml(f.suggestedSql || '')}</code></td>
</tr>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>scangate Report — ${escapeHtml(report.target)}</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; background: #0f172a; color: #e2e8f0; }
  h1 { margin-bottom: 0.25rem; }
  .meta { color: #94a3b8; margin-bottom: 1.5rem; }
  table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 8px; overflow: hidden; }
  th, td { padding: 0.75rem; border-bottom: 1px solid #334155; text-align: left; vertical-align: top; }
  th { background: #0b1220; font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.04em; }
  code { font-family: ui-monospace, monospace; font-size: 0.85rem; color: #93c5fd; }
  .badge { padding: 0.2rem 0.5rem; border-radius: 4px; font-weight: 700; font-size: 0.75rem; }
  .critical { background: #7f1d1d; color: #fecaca; }
  .high { background: #9a3412; color: #fed7aa; }
  .medium { background: #713f12; color: #fef08a; }
  .low { background: #164e63; color: #a5f3fc; }
</style>
</head>
<body>
  <h1>scangate v${escapeHtml(report.version)} — ${report.passed ? 'PASS' : 'FAIL'}</h1>
  <div class="meta">Target: ${escapeHtml(report.target)} | Health ${report.summary.score}/100 (Grade ${report.summary.grade}) | Queries: ${report.summary.queriesAnalyzed} | Findings: ${report.summary.totalFindings}</div>
  <table>
    <thead><tr><th>Severity</th><th>Rule</th><th>Location</th><th>Issue &amp; Remediation</th><th>Suggested SQL</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="5">No findings detected.</td></tr>'}</tbody>
  </table>
</body>
</html>`;
}
