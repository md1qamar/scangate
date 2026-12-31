import ts from 'typescript';
import { makeFingerprint, normalizeIdentifier, normalizeTablePath, offsetToLineCol } from './fingerprint.js';
import { splitSqlStatements } from './sql-parser.js';
import {
  ColumnDef,
  Finding,
  ForeignKeyDef,
  IndexColumnSpec,
  IndexDef,
  IndexMethod,
  SchemaCatalog,
  TableDef,
} from './types.js';

export function createSchemaCatalog(): SchemaCatalog {
  return {
    tables: new Map(),
    aliases: new Map(),
  };
}

function getOrCreateTable(
  catalog: SchemaCatalog,
  tableName: string,
  file: string,
  line: number
): TableDef {
  const norm = normalizeTablePath(tableName);
  let tbl = catalog.tables.get(norm);
  if (!tbl) {
    tbl = {
      name: norm,
      aliases: [norm],
      columns: new Map(),
      primaryKey: [],
      foreignKeys: [],
      indexes: [],
      file,
      line,
    };
    catalog.tables.set(norm, tbl);
    catalog.aliases.set(norm, norm);
  }
  return tbl;
}

export function resolveTableName(catalog: SchemaCatalog, nameOrAlias: string): TableDef | undefined {
  const norm = normalizeTablePath(nameOrAlias);
  const direct = catalog.tables.get(norm);
  if (direct) return direct;
  const mapped = catalog.aliases.get(norm);
  if (mapped) return catalog.tables.get(mapped);
  // Singular/plural fallback for ORM model names (e.g. Job -> jobs)
  if (catalog.tables.has(norm + 's')) return catalog.tables.get(norm + 's');
  if (norm.endsWith('s') && catalog.tables.has(norm.slice(0, -1))) {
    return catalog.tables.get(norm.slice(0, -1));
  }
  return undefined;
}

function splitTopLevelCommas(body: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      const part = body.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseSqlIndexColumnSpec(raw: string): IndexColumnSpec {
  const trimmed = raw.trim();
  const dirMatch = trimmed.match(/\s+(ASC|DESC)(?:\s+NULLS\s+(?:FIRST|LAST))?$/i);
  const direction = dirMatch ? (dirMatch[1]!.toUpperCase() as 'ASC' | 'DESC') : undefined;
  const withoutDir = dirMatch ? trimmed.slice(0, dirMatch.index).trim() : trimmed;

  const opclassMatch = withoutDir.match(/^(.+?)\s+(gin_trgm_ops|gist_trgm_ops|jsonb_path_ops|text_pattern_ops|varchar_pattern_ops)$/i);
  const opclass = opclassMatch ? opclassMatch[2]!.toLowerCase() : undefined;
  const core = opclassMatch ? opclassMatch[1]!.trim() : withoutDir;

  // Expression index e.g. (LOWER(email)) or LOWER(email)
  const exprInner = core.replace(/^\((.+)\)$/, '$1').trim();
  const fnColMatch = exprInner.match(/^[A-Za-z_][A-Za-z0-9_]*\s*\(\s*([A-Za-z_"][A-Za-z0-9_"]*)\s*\)$/);
  if (fnColMatch) {
    return {
      name: normalizeIdentifier(fnColMatch[1]!),
      expression: exprInner.toLowerCase().replace(/\s+/g, ''),
      ...(direction ? { direction } : {}),
      ...(opclass ? { opclass } : {}),
    };
  }

  return {
    name: normalizeIdentifier(exprInner),
    ...(direction ? { direction } : {}),
    ...(opclass ? { opclass } : {}),
  };
}

/**
 * Parses SQL DDL statements (CREATE TABLE, ALTER TABLE, CREATE INDEX, DROP INDEX) into SchemaCatalog.
 */
export function ingestSqlDdl(sql: string, file: string, catalog: SchemaCatalog): void {
  const statements = splitSqlStatements(sql);

  for (const stmt of statements) {
    const text = stmt.text.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();

    // CREATE TABLE [IF NOT EXISTS] name (...)
    const createTableMatch = text.match(
      /^CREATE\s+(?:UNLOGGED\s+|TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_"][A-Za-z0-9_".]*)\s*\(([\s\S]+)\)/i
    );
    if (createTableMatch) {
      const tableName = normalizeTablePath(createTableMatch[1]!);
      const table = getOrCreateTable(catalog, tableName, file, stmt.line);
      const items = splitTopLevelCommas(createTableMatch[2]!);

      for (const item of items) {
        // Table-level PRIMARY KEY
        const pkTableMatch = item.match(/^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i);
        if (pkTableMatch) {
          table.primaryKey = pkTableMatch[1]!.split(',').map((c) => normalizeIdentifier(c));
          table.indexes.push({
            name: `${tableName}_pkey`,
            table: tableName,
            method: 'btree',
            columns: table.primaryKey.map((c) => ({ name: c })),
            include: [],
            unique: true,
            source: 'sql',
            file,
            line: stmt.line,
          });
          continue;
        }

        // Table-level UNIQUE
        const uniqTableMatch = item.match(/^(?:CONSTRAINT\s+(\S+)\s+)?UNIQUE\s*\(([^)]+)\)/i);
        if (uniqTableMatch) {
          const cols = uniqTableMatch[2]!.split(',').map((c) => normalizeIdentifier(c));
          table.indexes.push({
            name: uniqTableMatch[1] ? normalizeIdentifier(uniqTableMatch[1]) : `${tableName}_${cols.join('_')}_key`,
            table: tableName,
            method: 'btree',
            columns: cols.map((c) => ({ name: c })),
            include: [],
            unique: true,
            source: 'sql',
            file,
            line: stmt.line,
          });
          continue;
        }

        // Table-level FOREIGN KEY
        const fkTableMatch = item.match(
          /^(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([A-Za-z_"][A-Za-z0-9_".]*)(?:\s*\(([^)]+)\))?/i
        );
        if (fkTableMatch) {
          const cols = fkTableMatch[1]!.split(',').map((c) => normalizeIdentifier(c));
          const refTable = normalizeTablePath(fkTableMatch[2]!);
          const refCols = fkTableMatch[3]
            ? fkTableMatch[3].split(',').map((c) => normalizeIdentifier(c))
            : ['id'];
          table.foreignKeys.push({
            table: tableName,
            columns: cols,
            referencesTable: refTable,
            referencesColumns: refCols,
            file,
            line: stmt.line,
          });
          continue;
        }

        if (/^(?:CONSTRAINT|CHECK|EXCLUDE)\b/i.test(item)) continue;

        // Column definition
        const colMatch = item.match(/^("?[A-Za-z_][A-Za-z0-9_]*"?)\s+([A-Za-z0-9_()[\]\s]+?)(?:\s+(?:NOT\s+NULL|NULL|DEFAULT|PRIMARY|UNIQUE|REFERENCES|CHECK|GENERATED)\b|$)/i);
        if (colMatch) {
          const colName = normalizeIdentifier(colMatch[1]!);
          const colType = colMatch[2]!.trim().toLowerCase();
          const isPk = /\bPRIMARY\s+KEY\b/i.test(item);
          const isUnique = /\bUNIQUE\b/i.test(item);
          const nullable = !/\bNOT\s+NULL\b/i.test(item) && !isPk;

          const colDef: ColumnDef = {
            name: colName,
            type: colType,
            nullable,
            isPrimaryKey: isPk,
            isUnique,
            line: stmt.line,
          };
          table.columns.set(colName, colDef);
          if (isPk) {
            table.primaryKey = [colName];
            table.indexes.push({
              name: `${tableName}_pkey`,
              table: tableName,
              method: 'btree',
              columns: [{ name: colName }],
              include: [],
              unique: true,
              source: 'sql',
              file,
              line: stmt.line,
            });
          } else if (isUnique) {
            table.indexes.push({
              name: `${tableName}_${colName}_key`,
              table: tableName,
              method: 'btree',
              columns: [{ name: colName }],
              include: [],
              unique: true,
              source: 'sql',
              file,
              line: stmt.line,
            });
          }

          const inlineFk = item.match(/\bREFERENCES\s+([A-Za-z_"][A-Za-z0-9_".]*)(?:\s*\(([^)]+)\))?/i);
          if (inlineFk) {
            table.foreignKeys.push({
              table: tableName,
              columns: [colName],
              referencesTable: normalizeTablePath(inlineFk[1]!),
              referencesColumns: inlineFk[2] ? [normalizeIdentifier(inlineFk[2])] : ['id'],
              file,
              line: stmt.line,
            });
          }
        }
      }
      continue;
    }

    // CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] idx ON table [USING method] (...)
    const createIdxMatch = text.match(
      /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_"][A-Za-z0-9_"]*)?\s*ON\s+(?:ONLY\s+)?([A-Za-z_"][A-Za-z0-9_".]*)\s*(?:USING\s+(btree|gin|gist|hash|brin)\s*)?\((.+)\)(?:\s+INCLUDE\s*\(([^)]+)\))?(?:\s+WHERE\s+(.+))?$/i
    );
    if (createIdxMatch) {
      const unique = Boolean(createIdxMatch[1]);
      const idxName = createIdxMatch[2] ? normalizeIdentifier(createIdxMatch[2]) : `idx_anon_${stmt.line}`;
      const tableName = normalizeTablePath(createIdxMatch[3]!);
      const method = (createIdxMatch[4]?.toLowerCase() || 'btree') as IndexMethod;
      const rawColsAndTail = createIdxMatch[5]!;

      // Handle nested parentheses properly if INCLUDE / WHERE was captured inside group 5
      const table = getOrCreateTable(catalog, tableName, file, stmt.line);
      let colListStr = rawColsAndTail;
      let includeCols: string[] = createIdxMatch[6]
        ? createIdxMatch[6].split(',').map((c) => normalizeIdentifier(c))
        : [];
      let whereClause = createIdxMatch[7]?.trim();

      // Re-scan balanced parens for exact column list
      const onPos = text.search(/\bON\s+(?:ONLY\s+)?/i);
      const openParen = text.indexOf('(', onPos);
      if (openParen !== -1) {
        let depth = 0;
        let closeParen = -1;
        for (let k = openParen; k < text.length; k++) {
          if (text[k] === '(') depth++;
          else if (text[k] === ')') {
            depth--;
            if (depth === 0) {
              closeParen = k;
              break;
            }
          }
        }
        if (closeParen !== -1) {
          colListStr = text.slice(openParen + 1, closeParen);
          const rest = text.slice(closeParen + 1);
          const incMatch = rest.match(/\bINCLUDE\s*\(([^)]+)\)/i);
          if (incMatch) {
            includeCols = incMatch[1]!.split(',').map((c) => normalizeIdentifier(c));
          }
          const whMatch = rest.match(/\bWHERE\s+(.+)$/i);
          if (whMatch) whereClause = whMatch[1]!.trim();
        }
      }

      const columns = splitTopLevelCommas(colListStr).map(parseSqlIndexColumnSpec);
      const idx: IndexDef = {
        name: idxName,
        table: tableName,
        method,
        columns,
        include: includeCols,
        unique,
        source: 'sql',
        file,
        line: stmt.line,
      };
      if (whereClause) idx.whereClause = whereClause;
      table.indexes.push(idx);
      continue;
    }

    // DROP INDEX [CONCURRENTLY] [IF EXISTS] name
    const dropIdxMatch = text.match(/^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([A-Za-z_"][A-Za-z0-9_".]*)/i);
    if (dropIdxMatch) {
      const idxName = normalizeIdentifier(dropIdxMatch[1]!);
      for (const tbl of catalog.tables.values()) {
        tbl.indexes = tbl.indexes.filter((idx) => idx.name !== idxName);
      }
      continue;
    }

    // ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY
    const alterFkMatch = text.match(
      /^ALTER\s+TABLE\s+(?:ONLY\s+)?([A-Za-z_"][A-Za-z0-9_".]*)\s+ADD\s+(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([A-Za-z_"][A-Za-z0-9_".]*)(?:\s*\(([^)]+)\))?/i
    );
    if (alterFkMatch) {
      const tableName = normalizeTablePath(alterFkMatch[1]!);
      const table = getOrCreateTable(catalog, tableName, file, stmt.line);
      table.foreignKeys.push({
        table: tableName,
        columns: alterFkMatch[2]!.split(',').map((c) => normalizeIdentifier(c)),
        referencesTable: normalizeTablePath(alterFkMatch[3]!),
        referencesColumns: alterFkMatch[4]
          ? alterFkMatch[4].split(',').map((c) => normalizeIdentifier(c))
          : ['id'],
        file,
        line: stmt.line,
      });
    }
  }
}

/**
 * Parses Prisma schema models, field mappings, relations, and indexes.
 */
export function ingestPrismaSchema(content: string, file: string, catalog: SchemaCatalog): void {
  const modelRegex = /model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)\}/g;
  let m: RegExpExecArray | null;

  while ((m = modelRegex.exec(content)) !== null) {
    const modelName = m[1]!;
    const body = m[2]!;
    const modelPos = offsetToLineCol(content, m.index);

    const mapMatch = body.match(/@@map\(\s*"([^"]+)"\s*\)/);
    const tableName = (mapMatch ? mapMatch[1]! : modelName).toLowerCase();
    const table = getOrCreateTable(catalog, tableName, file, modelPos.line);
    if (modelName.toLowerCase() !== tableName) {
      table.aliases.push(modelName.toLowerCase());
      catalog.aliases.set(modelName.toLowerCase(), tableName);
    }

    const fieldMap = new Map<string, string>();
    const lines = body.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!.trim();
      const lineNo = modelPos.line + i;
      if (!lineText || lineText.startsWith('//') || lineText.startsWith('@@')) continue;

      const fieldMatch = lineText.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_?[\]]*)(.*)$/);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1]!;
      const fieldType = fieldMatch[2]!;
      const attrs = fieldMatch[3] || '';

      const colMapMatch = attrs.match(/@map\(\s*"([^"]+)"\s*\)/);
      const dbCol = (colMapMatch ? colMapMatch[1]! : fieldName).toLowerCase();
      fieldMap.set(fieldName, dbCol);

      const relMatch = attrs.match(/@relation\(([^)]*)\)/);
      if (relMatch) {
        const relBody = relMatch[1]!;
        const fkFieldsMatch = relBody.match(/fields\s*:\s*\[([^\]]+)\]/);
        const refFieldsMatch = relBody.match(/references\s*:\s*\[([^\]]+)\]/);
        if (fkFieldsMatch) {
          const fkCols = fkFieldsMatch[1]!.split(',').map((s) => {
            const k = s.trim();
            return (fieldMap.get(k) || k).toLowerCase();
          });
          const refCols = refFieldsMatch
            ? refFieldsMatch[1]!.split(',').map((s) => s.trim().toLowerCase())
            : ['id'];
          table.foreignKeys.push({
            table: tableName,
            columns: fkCols,
            referencesTable: fieldType.replace(/[?[\]]/g, '').toLowerCase(),
            referencesColumns: refCols,
            file,
            line: lineNo,
          });
        }
        continue;
      }

      const isPk = /@id\b/.test(attrs);
      const isUnique = /@unique\b/.test(attrs);
      table.columns.set(dbCol, {
        name: dbCol,
        type: fieldType,
        nullable: fieldType.endsWith('?'),
        isPrimaryKey: isPk,
        isUnique,
        line: lineNo,
      });

      if (isPk || isUnique) {
        table.indexes.push({
          name: `${tableName}_${dbCol}_${isPk ? 'pkey' : 'key'}`,
          table: tableName,
          method: 'btree',
          columns: [{ name: dbCol }],
          include: [],
          unique: true,
          source: 'prisma',
          file,
          line: lineNo,
        });
      }
    }

    // Parse @@index([...]) and @@unique([...])
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!.trim();
      const lineNo = modelPos.line + i;
      const idxMatch = lineText.match(/^@@(index|unique)\(\s*(?:fields\s*:\s*)?\[([^\]]+)\]([^)]*)\)/);
      if (!idxMatch) continue;
      const unique = idxMatch[1] === 'unique';
      const rawCols = idxMatch[2]!.split(',').map((s) => s.trim()).filter(Boolean);
      const opts = idxMatch[3] || '';
      const typeMatch = opts.match(/type\s*:\s*(Gin|Gist|Hash|Brin|BTree)/i);
      const method = (typeMatch ? typeMatch[1]!.toLowerCase() : 'btree') as IndexMethod;

      const columns: IndexColumnSpec[] = rawCols.map((c) => {
        const namePart = c.replace(/\(.*\)$/, '').trim();
        const sortMatch = c.match(/sort\s*:\s*(Asc|Desc)/i);
        const opsMatch = c.match(/ops\s*:\s*([A-Za-z0-9_]+)/i);
        const mapped = (fieldMap.get(namePart) || namePart).toLowerCase();
        const spec: IndexColumnSpec = { name: mapped };
        if (sortMatch) spec.direction = sortMatch[1]!.toUpperCase() as 'ASC' | 'DESC';
        if (opsMatch && /trgm/i.test(opsMatch[1]!)) spec.opclass = 'gin_trgm_ops';
        return spec;
      });

      table.indexes.push({
        name: `${tableName}_${columns.map((c) => c.name).join('_')}_${unique ? 'key' : 'idx'}`,
        table: tableName,
        method,
        columns,
        include: [],
        unique,
        source: 'prisma',
        file,
        line: lineNo,
      });
    }
  }
}

/**
 * Parses Drizzle pgTable definitions via the TypeScript Compiler AST.
 */
export function ingestDrizzleSchema(content: string, file: string, catalog: SchemaCatalog): void {
  if (!/\bpgTable\b/.test(content)) return;
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'pgTable' &&
      node.arguments.length >= 2
    ) {
      const nameArg = node.arguments[0]!;
      const colsArg = node.arguments[1]!;
      if (ts.isStringLiteral(nameArg) && ts.isObjectLiteralExpression(colsArg)) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const tableName = nameArg.text.toLowerCase();
        const table = getOrCreateTable(catalog, tableName, file, pos.line + 1);
        const propToDbCol = new Map<string, string>();

        for (const prop of colsArg.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
          const propName = prop.name.text;
          const initText = prop.initializer.getText(sf);
          const colNameMatch = initText.match(/^[A-Za-z_][A-Za-z0-9_]*\(\s*['"]([^'"]+)['"]/);
          const dbCol = (colNameMatch ? colNameMatch[1]! : propName).toLowerCase();
          propToDbCol.set(propName, dbCol);
          const colPos = sf.getLineAndCharacterOfPosition(prop.getStart(sf));
          const isPk = /\.primaryKey\s*\(/.test(initText);
          const isUnique = /\.unique\s*\(/.test(initText);

          table.columns.set(dbCol, {
            name: dbCol,
            type: 'drizzle',
            nullable: !/\.notNull\s*\(/.test(initText) && !isPk,
            isPrimaryKey: isPk,
            isUnique,
            line: colPos.line + 1,
          });
          if (isPk || isUnique) {
            table.indexes.push({
              name: `${tableName}_${dbCol}_${isPk ? 'pkey' : 'key'}`,
              table: tableName,
              method: 'btree',
              columns: [{ name: dbCol }],
              include: [],
              unique: true,
              source: 'drizzle',
              file,
              line: colPos.line + 1,
            });
          }
          const refMatch = initText.match(/\.references\s*\(\s*\(\)\s*=>\s*([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/);
          if (refMatch) {
            table.foreignKeys.push({
              table: tableName,
              columns: [dbCol],
              referencesTable: refMatch[1]!.toLowerCase(),
              referencesColumns: [refMatch[2]!.toLowerCase()],
              file,
              line: colPos.line + 1,
            });
          }
        }

        const extraArg = node.arguments[2];
        if (extraArg) {
          const extraText = extraArg.getText(sf);
          const idxCallRegex = /(uniqueIndex|index)\s*\(\s*['"]([^'"]+)['"]\s*\)\s*(?:\.using\s*\(\s*['"]([^'"]+)['"]\s*,\s*([^)]+)\)|\.on\s*\(([^)]+)\))/g;
          let im: RegExpExecArray | null;
          while ((im = idxCallRegex.exec(extraText)) !== null) {
            const unique = im[1] === 'uniqueIndex';
            const idxName = im[2]!.toLowerCase();
            const method = (im[3]?.toLowerCase() || 'btree') as IndexMethod;
            const colArgsStr = im[4] || im[5] || '';
            const cols = colArgsStr
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s): IndexColumnSpec => {
                const propRef = s.match(/\b[A-Za-z_][A-Za-z0-9_]*\.([A-Za-z_][A-Za-z0-9_]*)/);
                const rawName = propRef ? propRef[1]! : s;
                return { name: (propToDbCol.get(rawName) || rawName).toLowerCase() };
              });
            if (cols.length > 0) {
              table.indexes.push({
                name: idxName,
                table: tableName,
                method,
                columns: cols,
                include: [],
                unique,
                source: 'drizzle',
                file,
                line: pos.line + 1,
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

/**
 * Parses Django models.py classes, ForeignKeys, db_index fields, and Meta.indexes.
 */
export function ingestDjangoModels(content: string, file: string, catalog: SchemaCatalog): void {
  if (!/\bmodels\.Model\b/.test(content)) return;
  const lines = content.split(/\r?\n/);
  let currentTable: TableDef | null = null;
  let currentModelName = '';
  let classIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const lineNo = i + 1;
    const trimmed = raw.trim();
    const indent = raw.search(/\S/);
    const classMatch = raw.match(/^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*models\.Model[^)]*\)\s*:/);
    if (classMatch) {
      classIndent = classMatch[1]!.length;
      currentModelName = classMatch[2]!.toLowerCase();
      currentTable = getOrCreateTable(catalog, currentModelName, file, lineNo);
      continue;
    }

    if (currentTable && trimmed && !trimmed.startsWith('#') && indent !== -1 && indent <= classIndent) {
      currentTable = null;
      currentModelName = '';
      classIndent = -1;
    }
    if (!currentTable) continue;

    const dbTableMatch = raw.match(/^\s+db_table\s*=\s*['"]([^'"]+)['"]/);
    if (dbTableMatch) {
      const explicitName = dbTableMatch[1]!.toLowerCase();
      if (explicitName !== currentTable.name) {
        catalog.tables.delete(currentTable.name);
        currentTable.name = explicitName;
        currentTable.aliases.push(currentModelName);
        catalog.tables.set(explicitName, currentTable);
        catalog.aliases.set(currentModelName, explicitName);
      }
      continue;
    }

    const fieldMatch = raw.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*models\.([A-Za-z_][A-Za-z0-9_]*)\((.*)/);
    if (fieldMatch) {
      const fieldName = fieldMatch[1]!.toLowerCase();
      const fieldKind = fieldMatch[2]!;
      let fieldArgs = fieldMatch[3]!;
      let j = i;
      while (!fieldArgs.includes(')') && j + 1 < lines.length) {
        j++;
        fieldArgs += ' ' + lines[j]!.trim();
      }
      const isFk = fieldKind === 'ForeignKey' || fieldKind === 'OneToOneField';
      const colName = isFk ? `${fieldName}_id` : fieldName;
      const isPk = /\bprimary_key\s*=\s*True\b/.test(fieldArgs);
      const isUnique = /\bunique\s*=\s*True\b/.test(fieldArgs) || fieldKind === 'OneToOneField';
      const explicitDbIndexFalse = /\bdb_index\s*=\s*False\b/.test(fieldArgs);
      const hasDbIndex = /\bdb_index\s*=\s*True\b/.test(fieldArgs) || (isFk && !explicitDbIndexFalse);

      currentTable.columns.set(colName, {
        name: colName,
        type: fieldKind,
        nullable: /\bnull\s*=\s*True\b/.test(fieldArgs),
        isPrimaryKey: isPk,
        isUnique,
        line: lineNo,
      });

      if (isFk) {
        const targetMatch = fieldArgs.match(/^\s*['"]?([A-Za-z_][A-Za-z0-9_.]*)['"]?/);
        currentTable.foreignKeys.push({
          table: currentTable.name,
          columns: [colName],
          referencesTable: (targetMatch ? targetMatch[1]! : fieldName).toLowerCase(),
          referencesColumns: ['id'],
          file,
          line: lineNo,
        });
      }

      if (isPk || isUnique || hasDbIndex) {
        currentTable.indexes.push({
          name: `${currentTable.name}_${colName}_idx`,
          table: currentTable.name,
          method: 'btree',
          columns: [{ name: colName }],
          include: [],
          unique: isPk || isUnique,
          source: 'django',
          file,
          line: lineNo,
        });
      }
      continue;
    }

    // Meta.indexes: models.Index(fields=[...]) or GinIndex(fields=[...], opclasses=['gin_trgm_ops'])
    const metaIdxMatch = raw.match(/(models\.Index|GinIndex)\s*\(([^)]*)\)/);
    if (metaIdxMatch) {
      const isGin = metaIdxMatch[1] === 'GinIndex';
      const args = metaIdxMatch[2]!;
      const fieldsMatch = args.match(/fields\s*=\s*\[([^\]]+)\]/);
      if (fieldsMatch) {
        const opclassMatch = args.match(/opclasses\s*=\s*\[([^\]]+)\]/);
        const opclasses = opclassMatch
          ? opclassMatch[1]!.split(',').map((s) => s.replace(/['"\s]/g, '').toLowerCase())
          : [];
        const cols = fieldsMatch[1]!
          .split(',')
          .map((s, idx): IndexColumnSpec => {
            const clean = s.replace(/['"\s]/g, '');
            const desc = clean.startsWith('-');
            const name = (desc ? clean.slice(1) : clean).toLowerCase();
            return {
              name,
              ...(desc ? { direction: 'DESC' } : {}),
              ...(opclasses[idx] ? { opclass: opclasses[idx] } : {}),
            };
          })
          .filter((c) => Boolean(c.name));
        if (cols.length > 0) {
          currentTable.indexes.push({
            name: `${currentTable.name}_${cols.map((c) => c.name).join('_')}_${isGin ? 'gin' : 'idx'}`,
            table: currentTable.name,
            method: isGin ? 'gin' : 'btree',
            columns: cols,
            include: [],
            unique: false,
            source: 'django',
            file,
            line: lineNo,
          });
        }
      }
    }
  }
}

/**
 * Checks schema-level invariants: missing foreign-key indexes (SG-IDX-001) and redundant prefix indexes (SG-IDX-005).
 */
export function auditSchemaCatalog(catalog: SchemaCatalog): Finding[] {
  const findings: Finding[] = [];

  for (const table of catalog.tables.values()) {
    // SG-IDX-001: Missing FK index
    for (const fk of table.foreignKeys) {
      const fkCols = fk.columns.map((c) => c.toLowerCase());
      const covered = table.indexes.some((idx) => {
        if (idx.method !== 'btree' || idx.whereClause) return false;
        if (idx.columns.length < fkCols.length) return false;
        return fkCols.every((col, pos) => idx.columns[pos]?.name === col && !idx.columns[pos]?.expression);
      });

      if (!covered) {
        const idxName = `idx_${table.name}_${fkCols.join('_')}`;
        const suggestedSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${table.name} (${fkCols.join(', ')});`;
        findings.push({
          ruleId: 'SG-IDX-001',
          category: 'index',
          severity: 'high',
          file: fk.file,
          line: fk.line,
          column: 1,
          message: `Foreign key (${fkCols.join(', ')}) on "${table.name}" -> "${fk.referencesTable}" has no supporting index`,
          evidence: `${table.name}.${fkCols.join(', ')} REFERENCES ${fk.referencesTable}(${fk.referencesColumns.join(', ')})`,
          remediation: `Create a B-tree index on (${fkCols.join(', ')}) so parent deletes/updates and joins avoid sequential scans.`,
          suggestedSql,
          fingerprint: makeFingerprint(['SG-IDX-001', table.name, fkCols.join(',')]),
        });
      }
    }

    // SG-IDX-005: Redundant left-prefix non-unique B-tree indexes
    const btrees = table.indexes.filter((idx) => idx.method === 'btree' && !idx.whereClause);
    for (const narrow of btrees) {
      if (narrow.unique) continue;
      const wider = btrees.find((other) => {
        if (other === narrow || other.columns.length <= narrow.columns.length) return false;
        return narrow.columns.every((c, idx) => {
          const oc = other.columns[idx];
          return oc && oc.name === c.name && (oc.expression || '') === (c.expression || '');
        });
      });
      if (wider) {
        findings.push({
          ruleId: 'SG-IDX-005',
          category: 'index',
          severity: 'low',
          file: narrow.file,
          line: narrow.line,
          column: 1,
          message: `Index "${narrow.name}" (${narrow.columns.map((c) => c.name).join(', ')}) is a redundant left-prefix of "${wider.name}" (${wider.columns.map((c) => c.name).join(', ')})`,
          evidence: `${narrow.name} covered by ${wider.name}`,
          remediation: `Drop redundant index "${narrow.name}" concurrently to reduce write amplification.`,
          suggestedSql: `DROP INDEX CONCURRENTLY IF EXISTS ${narrow.name};`,
          fingerprint: makeFingerprint(['SG-IDX-005', table.name, narrow.name, wider.name]),
        });
      }
    }
  }

  return findings;
}
