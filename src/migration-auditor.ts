import { makeFingerprint } from './fingerprint.js';
import { splitSqlStatements } from './sql-parser.js';
import { Finding } from './types.js';

/**
 * Audits PostgreSQL DDL migration scripts for blocking table locks and unsafe operations.
 */
export function auditMigrationSql(content: string, file: string): Finding[] {
  const findings: Finding[] = [];
  const statements = splitSqlStatements(content);

  let inExplicitTransaction = false;
  let hasLockTimeout = false;

  for (const stmt of statements) {
    const clean = stmt.text
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (/^(?:BEGIN|START\s+TRANSACTION)\b/i.test(clean)) {
      inExplicitTransaction = true;
      continue;
    }
    if (/^(?:COMMIT|END|ROLLBACK)\b/i.test(clean)) {
      inExplicitTransaction = false;
      continue;
    }
    if (/^SET\s+(?:LOCAL\s+)?lock_timeout\b/i.test(clean)) {
      hasLockTimeout = true;
      continue;
    }

    // CREATE / DROP INDEX check
    const idxStmt = clean.match(/^(CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\b(.*)$/i);
    if (idxStmt) {
      const verb = idxStmt[1]!.toUpperCase();
      const rest = idxStmt[2]!;
      const isConcurrent = /\bCONCURRENTLY\b/i.test(rest);

      if (!isConcurrent) {
        const fixedSql = clean.replace(/^(CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\b/i, '$1 CONCURRENTLY');
        findings.push({
          ruleId: 'SG-DDL-001',
          category: 'migration',
          severity: 'critical',
          file,
          line: stmt.line,
          column: stmt.column,
          message: `${verb} without CONCURRENTLY acquires a blocking table lock`,
          evidence: clean.slice(0, 140),
          remediation: `Add CONCURRENTLY (${verb} CONCURRENTLY ...) and execute outside a transaction block.`,
          suggestedSql: `${fixedSql};`,
          fingerprint: makeFingerprint(['SG-DDL-001', file, stmt.line, verb]),
        });
      } else if (inExplicitTransaction) {
        findings.push({
          ruleId: 'SG-DDL-002',
          category: 'migration',
          severity: 'critical',
          file,
          line: stmt.line,
          column: stmt.column,
          message: `${verb} CONCURRENTLY cannot execute inside a BEGIN...COMMIT transaction block`,
          evidence: clean.slice(0, 140),
          remediation: 'Move CONCURRENTLY index statements outside explicit BEGIN/COMMIT transaction boundaries.',
          fingerprint: makeFingerprint(['SG-DDL-002', file, stmt.line, verb]),
        });
      }
      continue;
    }

    // ALTER TABLE lock hazards
    const alterMatch = clean.match(/^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([A-Za-z_"][A-Za-z0-9_".]*)\s+(.+)$/i);
    if (alterMatch) {
      const tableName = alterMatch[1]!.replace(/"/g, '').toLowerCase();
      const action = alterMatch[2]!;
      const isPureValidate = /^VALIDATE\s+CONSTRAINT\b/i.test(action);

      // Check ALTER COLUMN ... TYPE (ACCESS EXCLUSIVE full table rewrite)
      if (/\bALTER\s+(?:COLUMN\s+)?[A-Za-z_"][A-Za-z0-9_"]*\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(action)) {
        findings.push({
          ruleId: 'SG-DDL-003',
          category: 'migration',
          severity: 'high',
          file,
          line: stmt.line,
          column: stmt.column,
          message: `ALTER TABLE "${tableName}" ALTER COLUMN ... TYPE rewrites the table under an ACCESS EXCLUSIVE lock`,
          evidence: clean.slice(0, 140),
          remediation: 'Use expand-and-contract: add a new column, backfill in batches, dual-write, then swap.',
          fingerprint: makeFingerprint(['SG-DDL-003', file, stmt.line, 'alter-type']),
        });
      }

      // Check ADD COLUMN ... NOT NULL without DEFAULT or with volatile DEFAULT
      const addNotNull = action.match(/\bADD\s+(?:COLUMN\s+)?([A-Za-z_"][A-Za-z0-9_"]*)\b[\s\S]*\bNOT\s+NULL\b/i);
      if (addNotNull) {
        const hasDefault = /\bDEFAULT\b/i.test(action);
        const hasVolatileDefault = /\bDEFAULT\s+(?:random|clock_timestamp|timeofday|statement_timestamp|uuid_generate_v\d+)\s*\(/i.test(action);
        if (!hasDefault || hasVolatileDefault) {
          findings.push({
            ruleId: 'SG-DDL-003',
            category: 'migration',
            severity: 'high',
            file,
            line: stmt.line,
            column: stmt.column,
            message: hasVolatileDefault
              ? `ADD COLUMN "${addNotNull[1]}" with volatile DEFAULT forces a full table rewrite on "${tableName}"`
              : `ADD COLUMN "${addNotNull[1]}" NOT NULL without DEFAULT fails on populated "${tableName}" or locks table`,
            evidence: clean.slice(0, 140),
            remediation: 'Add the column nullable first, backfill in batches, then add a CHECK (col IS NOT NULL) NOT VALID and VALIDATE CONSTRAINT.',
            fingerprint: makeFingerprint(['SG-DDL-003', file, stmt.line, 'add-not-null']),
          });
        }
      }

      // Check ADD CONSTRAINT (FOREIGN KEY | CHECK | EXCLUDE) without NOT VALID
      if (
        /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:FOREIGN\s+KEY|CHECK|EXCLUDE)\b/i.test(action) &&
        !/\bNOT\s+VALID\b/i.test(action)
      ) {
        const withNotValid = `${clean} NOT VALID;`;
        findings.push({
          ruleId: 'SG-DDL-003',
          category: 'migration',
          severity: 'high',
          file,
          line: stmt.line,
          column: stmt.column,
          message: `Adding constraint on "${tableName}" without NOT VALID scans the full table while holding a write-blocking lock`,
          evidence: clean.slice(0, 140),
          remediation: 'Split into ADD CONSTRAINT ... NOT VALID (fast metadata lock) followed by VALIDATE CONSTRAINT (SHARE UPDATE EXCLUSIVE).',
          suggestedSql: withNotValid,
          fingerprint: makeFingerprint(['SG-DDL-003', file, stmt.line, 'constraint-not-valid']),
        });
      }

      // Check missing SET lock_timeout before ALTER TABLE
      if (!isPureValidate && !hasLockTimeout) {
        findings.push({
          ruleId: 'SG-DDL-003',
          category: 'migration',
          severity: 'medium',
          file,
          line: stmt.line,
          column: stmt.column,
          message: `ALTER TABLE "${tableName}" lacks a preceding SET lock_timeout guard`,
          evidence: clean.slice(0, 140),
          remediation: "Prepend `SET lock_timeout = '2s';` before ALTER TABLE so waiting DDL fails fast instead of queuing behind long transactions and blocking SELECTs.",
          suggestedSql: `SET lock_timeout = '2s';`,
          fingerprint: makeFingerprint(['SG-DDL-003', file, stmt.line, 'lock-timeout']),
        });
      }
    }
  }

  return findings;
}
