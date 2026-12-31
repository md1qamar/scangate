import ts from 'typescript';
import { makeFingerprint, normalizeIdentifier, offsetToLineCol } from './fingerprint.js';
import { parseSqlQuery } from './sql-parser.js';
import { Finding, OrderBySpec, ParsedSqlQuery, QueryPredicate } from './types.js';

export interface AppAuditResult {
  findings: Finding[];
  queries: ParsedSqlQuery[];
}

const SQL_START_REGEX = /^\s*(?:WITH\b[\s\S]+?\bSELECT\b|SELECT\b|UPDATE\b|DELETE\s+FROM\b|INSERT\s+INTO\b)/i;

const RAW_SQL_METHODS = new Set([
  'query',
  'execute',
  'raw',
  '$queryraw',
  '$queryrawunsafe',
  '$executeraw',
  '$executerawunsafe',
  'one',
  'oneornone',
  'many',
  'manyornone',
  'none',
  'any',
]);

const PRISMA_METHODS = new Set([
  'findmany',
  'findfirst',
  'findfirstorthrow',
  'findunique',
  'finduniqueorthrow',
  'count',
  'aggregate',
  'groupby',
  'updatemany',
  'deletemany',
]);

const DRIZZLE_QUERY_METHODS = new Set(['select', 'selectdistinct', 'update', 'delete']);

function templateToSql(node: ts.TemplateExpression | ts.NoSubstitutionTemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  let sql = node.head.text;
  node.templateSpans.forEach((span, idx) => {
    sql += `$${idx + 1}` + span.literal.text;
  });
  return sql;
}

function extractStringFromNode(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    return templateToSql(node);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractStringFromNode(node.left);
    const right = extractStringFromNode(node.right);
    if (left !== null && right !== null) return left + right;
    if (left !== null) return left + ' $1 ';
  }
  return null;
}

function isInsideLoopNode(node: ts.Node): ts.Node | undefined {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (
      ts.isForStatement(curr) ||
      ts.isForOfStatement(curr) ||
      ts.isForInStatement(curr) ||
      ts.isWhileStatement(curr) ||
      ts.isDoStatement(curr)
    ) {
      return curr;
    }
    if (ts.isCallExpression(curr) && ts.isPropertyAccessExpression(curr.expression)) {
      const mName = curr.expression.name.text;
      if (mName === 'map' || mName === 'forEach' || mName === 'flatMap' || mName === 'reduce') {
        // Ensure `node` is inside the callback argument, not the receiver expression
        if (curr.arguments.some((arg) => isAncestor(arg, node))) {
          return curr;
        }
      }
    }
    // Stop crossing named function declarations unless nested callback inside loop
    if (ts.isFunctionDeclaration(curr)) {
      return undefined;
    }
    curr = curr.parent;
  }
  return undefined;
}

function isAncestor(ancestor: ts.Node, target: ts.Node): boolean {
  let curr: ts.Node | undefined = target;
  while (curr) {
    if (curr === ancestor) return true;
    curr = curr.parent;
  }
  return false;
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function parsePrismaCall(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  file: string
): ParsedSqlQuery | null {
  if (!ts.isPropertyAccessExpression(call.expression)) return null;
  const methodName = call.expression.name.text;
  if (!PRISMA_METHODS.has(methodName.toLowerCase())) return null;

  const modelExpr = call.expression.expression;
  if (!ts.isPropertyAccessExpression(modelExpr)) return null;
  const modelName = modelExpr.name.text.toLowerCase();
  if (!modelName || modelName.startsWith('$')) return null;

  const pos = sf.getLineAndCharacterOfPosition(call.getStart(sf));
  const predicates: QueryPredicate[] = [];
  const orderBy: OrderBySpec[] = [];
  let offset: number | 'param' | undefined;
  let limit: number | 'param' | undefined;
  let hasSelectStar = true;

  const arg0 = call.arguments[0];
  if (arg0 && ts.isObjectLiteralExpression(arg0)) {
    for (const prop of arg0.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = getPropertyNameText(prop.name);
      if (!key) continue;

      if (key === 'select') {
        hasSelectStar = false;
      } else if (key === 'take') {
        if (ts.isNumericLiteral(prop.initializer)) limit = Number(prop.initializer.text);
        else limit = 'param';
      } else if (key === 'skip') {
        if (ts.isNumericLiteral(prop.initializer)) offset = Number(prop.initializer.text);
        else offset = 'param';
      } else if (key === 'where' && ts.isObjectLiteralExpression(prop.initializer)) {
        extractPrismaWhere(prop.initializer, predicates, sf, false);
      } else if (key === 'orderBy') {
        extractPrismaOrderBy(prop.initializer, orderBy);
      }
    }
  }

  // `findUnique` is normally by PK/unique, so omit SELECT * noise on single-row unique lookup
  if (methodName.toLowerCase().startsWith('findunique')) {
    hasSelectStar = false;
  }

  const query: ParsedSqlQuery = {
    kind: 'SELECT',
    rawSql: call.getText(sf).slice(0, 260),
    file,
    line: pos.line + 1,
    column: pos.character + 1,
    tables: [{ name: modelName }],
    predicates,
    orderBy,
    hasSelectStar,
    hasNotInSubquery: false,
    hasOrAcrossColumns: new Set(predicates.filter((p) => p.isOrBranch).map((p) => p.column)).size >= 2,
    sourceKind: 'orm',
  };
  if (limit !== undefined) query.limit = limit;
  if (offset !== undefined) query.offset = offset;
  return query;
}

function extractPrismaWhere(
  obj: ts.ObjectLiteralExpression,
  out: QueryPredicate[],
  sf: ts.SourceFile,
  isOr: boolean
): void {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = getPropertyNameText(prop.name);
    if (!key) continue;

    if (key === 'OR' || key === 'AND') {
      const branchOr = isOr || key === 'OR';
      if (ts.isArrayLiteralExpression(prop.initializer)) {
        for (const el of prop.initializer.elements) {
          if (ts.isObjectLiteralExpression(el)) {
            extractPrismaWhere(el, out, sf, branchOr);
          }
        }
      }
      continue;
    }

    const col = key.toLowerCase();
    const val = prop.initializer;
    if (ts.isObjectLiteralExpression(val)) {
      let matchedOp = false;
      for (const sub of val.properties) {
        if (!ts.isPropertyAssignment(sub)) continue;
        const op = getPropertyNameText(sub.name);
        if (!op) continue;
        if (op === 'contains' || op === 'endsWith') {
          matchedOp = true;
          out.push({
            column: col,
            kind: 'like_contains',
            operator: `prisma.${op}`,
            expression: `${col}.${op}`,
            isOrBranch: isOr,
            lineOffset: 0,
          });
        } else if (op === 'startsWith') {
          matchedOp = true;
          out.push({
            column: col,
            kind: 'like_prefix',
            operator: 'prisma.startsWith',
            expression: `${col}.startsWith`,
            isOrBranch: isOr,
            lineOffset: 0,
          });
        } else if (op === 'in') {
          matchedOp = true;
          out.push({
            column: col,
            kind: 'in',
            operator: 'IN',
            expression: `${col} IN (...)`,
            isOrBranch: isOr,
            lineOffset: 0,
          });
        } else if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
          matchedOp = true;
          out.push({
            column: col,
            kind: 'range',
            operator: op,
            expression: `${col} ${op}`,
            isOrBranch: isOr,
            lineOffset: 0,
          });
        } else if (op === 'equals') {
          matchedOp = true;
          out.push({
            column: col,
            kind: 'eq',
            operator: '=',
            expression: `${col} = ?`,
            isOrBranch: isOr,
            lineOffset: 0,
          });
        } else if (op === 'search') {
          matchedOp = true;
          out.push({
            column: col,
            kind: 'fts',
            operator: '@@',
            expression: `${col} search`,
            isOrBranch: isOr,
            lineOffset: 0,
          });
        }
      }
      if (!matchedOp) {
        out.push({
          column: col,
          kind: 'eq',
          operator: '=',
          expression: val.getText(sf),
          isOrBranch: isOr,
          lineOffset: 0,
        });
      }
    } else {
      out.push({
        column: col,
        kind: 'eq',
        operator: '=',
        expression: `${col} = ?`,
        isOrBranch: isOr,
        lineOffset: 0,
      });
    }
  }
}

function extractPrismaOrderBy(expr: ts.Expression, out: OrderBySpec[]): void {
  const pushObj = (obj: ts.ObjectLiteralExpression): void => {
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = getPropertyNameText(prop.name);
      if (!key) continue;
      const dirText = ts.isStringLiteral(prop.initializer) ? prop.initializer.text.toUpperCase() : 'ASC';
      out.push({
        column: key.toLowerCase(),
        direction: dirText === 'DESC' ? 'DESC' : 'ASC',
      });
    }
  };

  if (ts.isObjectLiteralExpression(expr)) pushObj(expr);
  else if (ts.isArrayLiteralExpression(expr)) {
    for (const el of expr.elements) {
      if (ts.isObjectLiteralExpression(el)) pushObj(el);
    }
  }
}

function collectDrizzleChain(call: ts.CallExpression, sf: ts.SourceFile, file: string): ParsedSqlQuery | null {
  // Match outer call of a chain containing `.from(table)` where base starts with `db.select`
  const chainText = call.getText(sf);
  if (!/\.\s*from\s*\(/.test(chainText) || !/\.\s*select(?:Distinct)?\s*\(/.test(chainText)) return null;
  // Avoid double-counting intermediate calls inside a larger chain
  if (call.parent && ts.isPropertyAccessExpression(call.parent) && ts.isCallExpression(call.parent.parent)) {
    return null;
  }

  const fromMatch = chainText.match(/\.\s*from\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/);
  if (!fromMatch) return null;
  const tableName = fromMatch[1]!.toLowerCase();

  const predicates: QueryPredicate[] = [];
  const eqRegex = /\beq\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\.([A-Za-z_][A-Za-z0-9_]*)\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = eqRegex.exec(chainText)) !== null) {
    predicates.push({
      column: m[1]!.toLowerCase(),
      kind: 'eq',
      operator: '=',
      expression: m[0],
      isOrBranch: false,
      lineOffset: 0,
    });
  }

  const ilikeRegex = /\b(ilike|like)\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\.([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([^)]+)\)/gi;
  while ((m = ilikeRegex.exec(chainText)) !== null) {
    const rhs = m[3]!.trim();
    const contains = /^['"`]%/.test(rhs) || /\$\{/.test(rhs) || m[1]!.toLowerCase() === 'ilike';
    predicates.push({
      column: m[2]!.toLowerCase(),
      kind: contains ? 'like_contains' : 'like_prefix',
      operator: m[1]!.toUpperCase(),
      expression: m[0],
      isOrBranch: false,
      lineOffset: 0,
    });
  }

  const rangeRegex = /\b(gt|gte|lt|lte)\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\.([A-Za-z_][A-Za-z0-9_]*)\s*,/g;
  while ((m = rangeRegex.exec(chainText)) !== null) {
    predicates.push({
      column: m[2]!.toLowerCase(),
      kind: 'range',
      operator: m[1]!,
      expression: m[0],
      isOrBranch: false,
      lineOffset: 0,
    });
  }

  const orderBy: OrderBySpec[] = [];
  const orderMatch = chainText.match(/\.\s*orderBy\s*\(([^)]+)\)/);
  if (orderMatch) {
    const descMatches = orderMatch[1]!.matchAll(/\b(asc|desc)?\s*\(?\s*[A-Za-z_][A-Za-z0-9_]*\.([A-Za-z_][A-Za-z0-9_]*)/g);
    for (const om of descMatches) {
      orderBy.push({
        column: om[2]!.toLowerCase(),
        direction: om[1]?.toUpperCase() === 'DESC' ? 'DESC' : 'ASC',
      });
    }
  }

  let limit: number | 'param' | undefined;
  const limMatch = chainText.match(/\.\s*limit\s*\(\s*([^)]+)\)/);
  if (limMatch) {
    limit = /^\d+$/.test(limMatch[1]!.trim()) ? Number(limMatch[1]!.trim()) : 'param';
  }

  let offset: number | 'param' | undefined;
  const offMatch = chainText.match(/\.\s*offset\s*\(\s*([^)]+)\)/);
  if (offMatch) {
    offset = /^\d+$/.test(offMatch[1]!.trim()) ? Number(offMatch[1]!.trim()) : 'param';
  }

  const pos = sf.getLineAndCharacterOfPosition(call.getStart(sf));
  const query: ParsedSqlQuery = {
    kind: 'SELECT',
    rawSql: chainText.slice(0, 260),
    file,
    line: pos.line + 1,
    column: pos.character + 1,
    tables: [{ name: tableName }],
    predicates,
    orderBy,
    hasSelectStar: /\.\s*select\s*\(\s*\)/.test(chainText),
    hasNotInSubquery: false,
    hasOrAcrossColumns: false,
    sourceKind: 'orm',
  };
  if (limit !== undefined) query.limit = limit;
  if (offset !== undefined) query.offset = offset;
  return query;
}

/**
 * Audits TypeScript and JavaScript files via the TypeScript Compiler AST.
 */
export function auditTypeScriptApp(content: string, file: string): AppAuditResult {
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const findings: Finding[] = [];
  const queries: ParsedSqlQuery[] = [];
  const reportedLoopLines = new Set<number>();

  function recordLoopQuery(callNode: ts.Node, evidence: string): void {
    const loopNode = isInsideLoopNode(callNode);
    if (!loopNode) return;
    const pos = sf.getLineAndCharacterOfPosition(callNode.getStart(sf));
    const line = pos.line + 1;
    if (reportedLoopLines.has(line)) return;
    reportedLoopLines.add(line);

    findings.push({
      ruleId: 'SG-QRY-001',
      category: 'query',
      severity: 'critical',
      file,
      line,
      column: pos.character + 1,
      message: 'Database/ORM query executed inside an iterative loop (N+1 amplification)',
      evidence: evidence.replace(/\s+/g, ' ').slice(0, 140),
      remediation: 'Hoist keys before the loop and batch into a single WHERE col = ANY($1) / IN (...) query, JOIN, or DataLoader.',
      fingerprint: makeFingerprint(['SG-QRY-001', file, line]),
    });
  }

  function visit(node: ts.Node): void {
    // 1. Tagged template SQL: sql`SELECT ...`, Prisma.sql`SELECT ...`
    if (ts.isTaggedTemplateExpression(node)) {
      const tagText = node.tag.getText(sf).toLowerCase();
      if (tagText === 'sql' || tagText.endsWith('.sql')) {
        const sqlText = templateToSql(node.template);
        if (SQL_START_REGEX.test(sqlText)) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          queries.push(
            parseSqlQuery(sqlText, {
              file,
              line: pos.line + 1,
              column: pos.character + 1,
              sourceKind: 'ts-embedded',
            })
          );
          recordLoopQuery(node, sqlText);
        }
      }
    }

    // 2. Call expressions: pool.query(...), prisma.model.findMany(...), db.select()...
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf);
      const lowerExpr = exprText.toLowerCase();

      let methodName = '';
      if (ts.isPropertyAccessExpression(node.expression)) {
        methodName = node.expression.name.text.toLowerCase();
      } else if (ts.isIdentifier(node.expression)) {
        methodName = node.expression.text.toLowerCase();
      }

      // Raw SQL query calls
      if (RAW_SQL_METHODS.has(methodName) && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]!;
        let sqlText = extractStringFromNode(arg0);
        if (!sqlText && ts.isObjectLiteralExpression(arg0)) {
          for (const p of arg0.properties) {
            if (ts.isPropertyAssignment(p) && getPropertyNameText(p.name) === 'text') {
              sqlText = extractStringFromNode(p.initializer);
            }
          }
        }
        if (sqlText && SQL_START_REGEX.test(sqlText)) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          queries.push(
            parseSqlQuery(sqlText, {
              file,
              line: pos.line + 1,
              column: pos.character + 1,
              sourceKind: 'ts-embedded',
            })
          );
          recordLoopQuery(node, `${exprText}(${sqlText})`);
        }
      }

      // Prisma calls
      const prismaQuery = parsePrismaCall(node, sf, file);
      if (prismaQuery) {
        queries.push(prismaQuery);
        recordLoopQuery(node, prismaQuery.rawSql);
      }

      // Drizzle chains
      if (!DRIZZLE_QUERY_METHODS.has(methodName)) {
        const drizzleQuery = collectDrizzleChain(node, sf, file);
        if (drizzleQuery) {
          queries.push(drizzleQuery);
          recordLoopQuery(node, drizzleQuery.rawSql);
        }
      }

      // Generic TypeORM / Knex loop calls
      if (
        /\.(findone|findoneby|find|findby|createquerybuilder|first|select)\b/.test(lowerExpr) &&
        !prismaQuery
      ) {
        if (
          /\b(repo|repository|knex|db|em|entitymanager|querybuilder)\b/i.test(lowerExpr) &&
          isInsideLoopNode(node)
        ) {
          recordLoopQuery(node, node.getText(sf));
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { findings, queries };
}

/**
 * Audits Python files for Django ORM, SQLAlchemy, psycopg raw SQL, and N+1 loops.
 */
export function auditPythonApp(content: string, file: string): AppAuditResult {
  const findings: Finding[] = [];
  const queries: ParsedSqlQuery[] = [];
  const lines = content.split(/\r?\n/);

  // Track active Python loop indents
  const loopStack: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    const lineNo = i + 1;
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = raw.search(/\S/);
    while (loopStack.length > 0 && indent <= loopStack[loopStack.length - 1]!) {
      loopStack.pop();
    }

    if (/^(?:async\s+)?(?:for|while)\b/.test(trimmed) && trimmed.endsWith(':')) {
      loopStack.push(indent);
      continue;
    }

    const inLoop = loopStack.length > 0;

    // 1. Django ORM: Model.objects.filter(...).order_by(...)[offset:limit]
    const djangoMatch = raw.match(/\b([A-Z][A-Za-z0-9_]*)\.objects\.(filter|exclude|get|all|order_by)\s*\((.*)/);
    if (djangoMatch) {
      const modelName = djangoMatch[1]!.toLowerCase();
      let stmt = raw;
      let j = i;
      while (
        (stmt.split('(').length > stmt.split(')').length || stmt.trim().endsWith('\\')) &&
        j + 1 < lines.length
      ) {
        j++;
        stmt += ' ' + lines[j]!.trim();
      }

      if (inLoop) {
        findings.push({
          ruleId: 'SG-QRY-001',
          category: 'query',
          severity: 'critical',
          file,
          line: lineNo,
          column: indent + 1,
          message: `Django ORM query on "${djangoMatch[1]}" executed inside loop (N+1 amplification)`,
          evidence: stmt.trim().slice(0, 140),
          remediation: 'Use select_related(), prefetch_related(), or batch with __in=... before iterating.',
          fingerprint: makeFingerprint(['SG-QRY-001', file, lineNo]),
        });
      }

      const predicates: QueryPredicate[] = [];
      const argRegex = /\b([A-Za-z_][A-Za-z0-9_]*?)(?:__(icontains|contains|istartswith|startswith|iexact|exact|in|gte|lte|gt|lt))?\s*=/g;
      const filterMatch = stmt.match(/\.(?:filter|get|exclude)\s*\(([^)]*)\)/);
      if (filterMatch) {
        let am: RegExpExecArray | null;
        while ((am = argRegex.exec(filterMatch[1]!)) !== null) {
          const col = am[1]!.toLowerCase();
          const lookup = am[2]?.toLowerCase() || 'exact';
          if (lookup === 'icontains' || lookup === 'contains') {
            predicates.push({
              column: col,
              kind: 'like_contains',
              operator: `django.__${lookup}`,
              expression: `${col}__${lookup}`,
              isOrBranch: false,
              lineOffset: 0,
            });
          } else if (lookup === 'iexact') {
            predicates.push({
              column: col,
              kind: 'expr',
              operator: `django.__iexact`,
              expression: `LOWER(${col}) = LOWER(?)`,
              wrappedFunction: 'lower',
              isOrBranch: false,
              lineOffset: 0,
            });
          } else if (lookup === 'startswith' || lookup === 'istartswith') {
            predicates.push({
              column: col,
              kind: lookup === 'istartswith' ? 'like_contains' : 'like_prefix',
              operator: `django.__${lookup}`,
              expression: `${col}__${lookup}`,
              isOrBranch: false,
              lineOffset: 0,
            });
          } else if (lookup === 'in') {
            predicates.push({
              column: col,
              kind: 'in',
              operator: 'IN',
              expression: `${col} IN (...)`,
              isOrBranch: false,
              lineOffset: 0,
            });
          } else if (lookup === 'gt' || lookup === 'gte' || lookup === 'lt' || lookup === 'lte') {
            predicates.push({
              column: col,
              kind: 'range',
              operator: lookup,
              expression: `${col} ${lookup}`,
              isOrBranch: false,
              lineOffset: 0,
            });
          } else {
            predicates.push({
              column: col,
              kind: 'eq',
              operator: '=',
              expression: `${col} = ?`,
              isOrBranch: false,
              lineOffset: 0,
            });
          }
        }
      }

      // Check Q(col__icontains=...)
      const qRegex = /\bQ\s*\(\s*([A-Za-z_][A-Za-z0-9_]*?)__(icontains|contains|iexact|startswith|istartswith|gt|gte|lt|lte|in)\s*=/g;
      let qm: RegExpExecArray | null;
      const hasQOr = /\bQ\s*\([^)]+\)\s*\|/.test(stmt);
      while ((qm = qRegex.exec(stmt)) !== null) {
        const col = qm[1]!.toLowerCase();
        const lookup = qm[2]!.toLowerCase();
        if (lookup === 'icontains' || lookup === 'contains' || lookup === 'istartswith') {
          predicates.push({
            column: col,
            kind: 'like_contains',
            operator: `Q.__${lookup}`,
            expression: `${col}__${lookup}`,
            isOrBranch: hasQOr,
            lineOffset: 0,
          });
        } else if (lookup === 'iexact') {
          predicates.push({
            column: col,
            kind: 'expr',
            operator: 'Q.__iexact',
            expression: `LOWER(${col})`,
            wrappedFunction: 'lower',
            isOrBranch: hasQOr,
            lineOffset: 0,
          });
        }
      }

      const orderBy: OrderBySpec[] = [];
      const orderMatch = stmt.match(/\.order_by\s*\(([^)]+)\)/);
      if (orderMatch) {
        for (const item of orderMatch[1]!.split(',')) {
          const clean = item.replace(/['"\s]/g, '');
          if (!clean) continue;
          const desc = clean.startsWith('-');
          orderBy.push({
            column: (desc ? clean.slice(1) : clean).toLowerCase(),
            direction: desc ? 'DESC' : 'ASC',
          });
        }
      }

      let offset: number | 'param' | undefined;
      let limit: number | 'param' | undefined;
      const sliceMatch = stmt.match(/\[\s*([A-Za-z0-9_]+)\s*:\s*([A-Za-z0-9_+ ]+)\s*\]/);
      if (sliceMatch) {
        const start = sliceMatch[1]!.trim();
        if (start !== '0') {
          offset = /^\d+$/.test(start) ? Number(start) : 'param';
        }
        limit = /^\d+$/.test(sliceMatch[2]!.trim()) ? Number(sliceMatch[2]!.trim()) : 'param';
      }

      const parsed: ParsedSqlQuery = {
        kind: 'SELECT',
        rawSql: stmt.trim().slice(0, 260),
        file,
        line: lineNo,
        column: indent + 1,
        tables: [{ name: modelName }],
        predicates,
        orderBy,
        hasSelectStar: !/\.only\s*\(|\.values\s*\(|\.values_list\s*\(/.test(stmt) && djangoMatch[2] !== 'get',
        hasNotInSubquery: false,
        hasOrAcrossColumns: hasQOr && new Set(predicates.map((p) => p.column)).size >= 2,
        sourceKind: 'orm',
      };
      if (offset !== undefined) parsed.offset = offset;
      if (limit !== undefined) parsed.limit = limit;
      queries.push(parsed);
      continue;
    }

    // 2. Python raw SQL: cursor.execute("SELECT ..."), session.execute(text("..."))
    const execMatch = raw.match(/\b(?:cursor|cur|conn|session|db)\.(?:execute|executemany)\s*\(\s*(?:text\s*\(\s*)?(f?"""[\s\S]*?|f?'''[\s\S]*?|f?"[^"]+"|f?'[^']+')/);
    if (execMatch) {
      let rawLiteral = execMatch[1]!;
      let endLine = i;
      if ((rawLiteral.startsWith('"""') || rawLiteral.startsWith("'''") || rawLiteral.startsWith('f"""') || rawLiteral.startsWith("f'''")) &&
          !rawLiteral.slice(4).includes(rawLiteral.includes('"""') ? '"""' : "'''")) {
        const delim = rawLiteral.includes('"""') ? '"""' : "'''";
        while (endLine + 1 < lines.length) {
          endLine++;
          rawLiteral += '\n' + lines[endLine]!;
          if (lines[endLine]!.includes(delim)) break;
        }
      }
      const sqlText = rawLiteral
        .replace(/^f?(?:"""|'''|"|')/, '')
        .replace(/(?:"""|'''|"|')$/, '')
        .replace(/\{[^}]+\}/g, '$1');
      if (SQL_START_REGEX.test(sqlText)) {
        if (inLoop) {
          findings.push({
            ruleId: 'SG-QRY-001',
            category: 'query',
            severity: 'critical',
            file,
            line: lineNo,
            column: indent + 1,
            message: 'SQL query executed inside Python loop (N+1 amplification)',
            evidence: sqlText.replace(/\s+/g, ' ').slice(0, 140),
            remediation: 'Batch parameters outside the loop with WHERE col = ANY(%s) or executemany/JOIN.',
            fingerprint: makeFingerprint(['SG-QRY-001', file, lineNo]),
          });
        }
        queries.push(
          parseSqlQuery(sqlText, {
            file,
            line: lineNo,
            column: indent + 1,
            sourceKind: 'py-embedded',
          })
        );
      }
      i = endLine;
      continue;
    }

    // 3. SQLAlchemy session.query(...) loop check
    if (inLoop && /\bsession\.query\s*\(/.test(raw)) {
      findings.push({
        ruleId: 'SG-QRY-001',
        category: 'query',
        severity: 'critical',
        file,
        line: lineNo,
        column: indent + 1,
        message: 'SQLAlchemy session.query() executed inside Python loop (N+1 amplification)',
        evidence: trimmed.slice(0, 140),
        remediation: 'Eager-load with joinedload()/selectinload() or batch keys with .in_(keys).',
        fingerprint: makeFingerprint(['SG-QRY-001', file, lineNo]),
      });
    }
  }

  return { findings, queries };
}
