import { execSync } from 'child_process';
import { readFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';

export function generateSchema(orm: string, cwd: string, migrationsDir: string): string {
  switch (orm) {
    case 'prisma':
      return generatePrismaSchema(cwd);
    case 'drizzle':
      return readDrizzleSql(migrationsDir);
    default:
      return readRawSchema(cwd);
  }
}

function generatePrismaSchema(cwd: string): string {
  const schemaPath = join(cwd, 'prisma', 'schema.prisma');
  if (!existsSync(schemaPath)) {
    throw new Error('prisma/schema.prisma not found');
  }

  try {
    let sql = execSync(
      'npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script',
      { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
    );

    sql = sql.replace(
      /CREATE TABLE\s+"?(\w+)"?\s*\(/g,
      (match, tableName) => `CREATE TABLE IF NOT EXISTS ${tableName} (`
    );

    return sql;
  } catch (err: any) {
    throw new Error(`Failed to generate Prisma schema SQL: ${err.stderr || err.message}`);
  }
}

function readDrizzleSql(migrationsDir: string): string {
  if (!existsSync(migrationsDir)) {
    throw new Error(
      'Drizzle migrations directory not found.\n' +
      'Run: npx drizzle-kit generate\n' +
      'Then: podgres push'
    );
  }

  const files = readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    throw new Error('No SQL files found in drizzle/ directory.\nRun: npx drizzle-kit generate');
  }

  return files
    .map(f => readFileSync(join(migrationsDir, f), 'utf-8'))
    .join('\n');
}

function readRawSchema(cwd: string): string {
  const candidates = ['schema.sql', 'db/schema.sql', 'sql/schema.sql'];
  for (const file of candidates) {
    const path = join(cwd, file);
    if (existsSync(path)) {
      return readFileSync(path, 'utf-8');
    }
  }

  throw new Error(
    'No schema file found.\n' +
    'Create a schema.sql file or use --url flag.'
  );
}
