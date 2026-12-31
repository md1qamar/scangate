#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { runLocalBench } from './bench.js';
import { runDemo } from './demo.js';
import { auditProject, diffBaseline } from './engine.js';
import { analyzeExplainJson } from './explain-analyzer.js';
import { renderFixSql } from './fixer.js';
import {
  formatAuditText,
  formatBenchText,
  formatDiffText,
  formatExplainText,
  formatHtmlReport,
  formatSarif,
} from './report.js';
import { TOOL_VERSION } from './rules.js';
import { BenchScenarioName, OutputFormat, Severity } from './types.js';

function printHelp(): void {
  console.log(`scangate v${TOOL_VERSION} — Zero-LLM PostgreSQL & ORM Query-Plan, Index & Migration Gate

Usage:
  scangate audit [dir] [options]           Audit schemas, migrations, SQL, and TS/JS/Python ORM code
  scangate explain <plan.json> [options]   Analyze PostgreSQL EXPLAIN (FORMAT JSON) output
  scangate fix [dir] [options]             Generate CONCURRENTLY + lock_timeout remediation SQL
  scangate bench [options]                 Run deterministic local B-tree / pg_trgm / N+1 benchmark
  scangate diff <baseline.json> [dir]      Fail only on newly introduced findings vs baseline JSON
  scangate demo [--no-color]               Run self-contained offline demonstration

Options:
  --format <text|json|sarif|html|sql>      Output format (default: text; sql for fix)
  --out <path>                             Write output to file instead of stdout
  --fail-on <critical|high|medium|low|none> Severity threshold to fail (default: high)
  --min-score <0-100>                      Minimum health score to pass (default: 70)
  --ignore <pattern>                       Substring path pattern to skip (repeatable)
  --include-tests                          Include test/spec files during audit
  --rows <count>                           Row count for bench (default: 12000)
  --scenario <all|search-trigram|composite-esr|n-plus-one>  Benchmark scenario (default: all)
  --seed <int>                             Deterministic PRNG seed for bench
  --no-color                               Disable ANSI colors
  -h, --help                               Show help
  -v, --version                            Show version`);
}

function parseArgs(argv: string[]): {
  command: string;
  positionals: string[];
  format?: string;
  out?: string;
  failOn: Severity | 'none';
  minScore: number;
  ignore: string[];
  includeTests: boolean;
  noColor: boolean;
  rows: number;
  scenario: BenchScenarioName | 'all';
  seed: number;
} {
  const positionals: string[] = [];
  let format: string | undefined;
  let out: string | undefined;
  let failOn: Severity | 'none' = 'high';
  let minScore = 70;
  const ignore: string[] = [];
  let includeTests = false;
  let noColor = !process.stdout.isTTY;
  let rows = 12_000;
  let scenario: BenchScenarioName | 'all' = 'all';
  let seed = 20261231;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') {
      printHelp();
      process.exit(0);
    } else if (a === '-v' || a === '--version') {
      console.log(TOOL_VERSION);
      process.exit(0);
    } else if (a === '--no-color') {
      noColor = true;
    } else if (a === '--include-tests') {
      includeTests = true;
    } else if (a === '--format') {
      format = argv[++i];
    } else if (a === '--out') {
      out = argv[++i];
    } else if (a === '--fail-on') {
      const val = (argv[++i] || 'high').toLowerCase();
      if (val === 'critical' || val === 'high' || val === 'medium' || val === 'low' || val === 'none') {
        failOn = val;
      } else {
        throw new Error(`Invalid --fail-on value: ${val}`);
      }
    } else if (a === '--min-score') {
      minScore = Number(argv[++i]);
      if (Number.isNaN(minScore) || minScore < 0 || minScore > 100) {
        throw new Error('--min-score must be between 0 and 100');
      }
    } else if (a === '--ignore') {
      const pat = argv[++i];
      if (pat) ignore.push(pat);
    } else if (a === '--rows') {
      rows = Number(argv[++i] || '12000');
    } else if (a === '--seed') {
      seed = Number(argv[++i] || '20261231');
    } else if (a === '--scenario') {
      const sc = argv[++i] || 'all';
      if (sc === 'all' || sc === 'search-trigram' || sc === 'composite-esr' || sc === 'n-plus-one') {
        scenario = sc;
      } else {
        throw new Error(`Invalid --scenario value: ${sc}`);
      }
    } else if (!a.startsWith('-')) {
      positionals.push(a);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  const command = positionals[0] || 'help';
  const rest = positionals.slice(1);
  return {
    command,
    positionals: rest,
    ...(format ? { format } : {}),
    ...(out ? { out } : {}),
    failOn,
    minScore,
    ignore,
    includeTests,
    noColor,
    rows,
    scenario,
    seed,
  };
}

function writeOutput(text: string, outPath?: string): void {
  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, text + '\n', 'utf8');
  } else {
    console.log(text);
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const useColor = !args.noColor;

  if (args.command === 'help') {
    printHelp();
    process.exit(0);
  }

  if (args.command === 'demo') {
    const out = runDemo({ useColor });
    writeOutput(out, args.out);
    process.exit(0);
  }

  if (args.command === 'audit') {
    const target = args.positionals[0] || '.';
    const report = auditProject(target, {
      failOn: args.failOn,
      minScore: args.minScore,
      ignore: args.ignore,
      includeTests: args.includeTests,
    });

    const fmt = (args.format || 'text') as OutputFormat;
    let rendered = '';
    if (fmt === 'json') rendered = JSON.stringify(report, null, 2);
    else if (fmt === 'sarif') rendered = formatSarif(report.findings);
    else if (fmt === 'html') rendered = formatHtmlReport(report);
    else rendered = formatAuditText(report, useColor);

    writeOutput(rendered, args.out);
    process.exit(report.passed ? 0 : 1);
  }

  if (args.command === 'explain') {
    const planFile = args.positionals[0];
    if (!planFile) {
      throw new Error('Usage: scangate explain <plan.json>');
    }
    const resolved = path.resolve(planFile);
    const raw = fs.readFileSync(resolved, 'utf8');
    const report = analyzeExplainJson(raw, path.basename(resolved), {
      failOn: args.failOn,
      minScore: args.minScore,
    });

    const fmt = (args.format || 'text') as OutputFormat;
    let rendered = '';
    if (fmt === 'json') rendered = JSON.stringify(report, null, 2);
    else if (fmt === 'sarif') rendered = formatSarif(report.findings);
    else rendered = formatExplainText(report, useColor);

    writeOutput(rendered, args.out);
    process.exit(report.passed ? 0 : 1);
  }

  if (args.command === 'fix') {
    const target = args.positionals[0] || '.';
    const report = auditProject(target, {
      failOn: 'none',
      ignore: args.ignore,
      includeTests: args.includeTests,
    });
    const rendered =
      args.format === 'json'
        ? JSON.stringify({ fixes: report.fixes }, null, 2)
        : renderFixSql(report.fixes);
    writeOutput(rendered, args.out);
    process.exit(0);
  }

  if (args.command === 'bench') {
    const bench = runLocalBench({
      rows: args.rows,
      seed: args.seed,
      scenario: args.scenario,
    });
    const rendered = args.format === 'json' ? JSON.stringify(bench, null, 2) : formatBenchText(bench);
    writeOutput(rendered, args.out);
    process.exit(0);
  }

  if (args.command === 'diff') {
    const baselinePath = args.positionals[0];
    const target = args.positionals[1] || '.';
    if (!baselinePath) {
      throw new Error('Usage: scangate diff <baseline.json> [dir]');
    }
    const diff = diffBaseline(baselinePath, target, {
      failOn: args.failOn,
      ignore: args.ignore,
      includeTests: args.includeTests,
    });
    const rendered = args.format === 'json' ? JSON.stringify(diff, null, 2) : formatDiffText(diff, useColor);
    writeOutput(rendered, args.out);
    process.exit(diff.passed ? 0 : 1);
  }

  throw new Error(`Unknown command "${args.command}". Run "scangate --help" for usage.`);
}

try {
  main();
} catch (err) {
  console.error(`scangate error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
