#!/usr/bin/env node
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/lib/config.ts
var import_fs = require("fs");
var import_path = require("path");
var import_dotenv = require("dotenv");
function loadConfig(cwd, cliUrl, cliDir) {
  if (cliUrl) {
    return { url: cliUrl, migrationsDir: resolveMigrationsDir(cwd, cliDir, "raw"), orm: "raw" };
  }
  const podgresConfigPath = (0, import_path.join)(cwd, "podgres.config.js");
  if ((0, import_fs.existsSync)(podgresConfigPath)) {
    const cfg = require(podgresConfigPath);
    const orm2 = detectOrm(cwd);
    return { url: cfg.url || cfg.database, migrationsDir: resolveMigrationsDir(cwd, cliDir, orm2), orm: orm2 };
  }
  const envPath = (0, import_path.join)(cwd, ".env");
  if ((0, import_fs.existsSync)(envPath)) {
    (0, import_dotenv.config)({ path: envPath });
  }
  const prismaEnvPath = (0, import_path.join)(cwd, "prisma", ".env");
  if ((0, import_fs.existsSync)(prismaEnvPath)) {
    (0, import_dotenv.config)({ path: prismaEnvPath });
  }
  const url = process.env.DATABASE_URL || process.env.PODGRES_URL;
  if (!url) {
    throw new Error(
      'No database URL found.\nSet DATABASE_URL in .env or pass --url flag.\nExample: podgres migrate --url "postgres://podgres:pod_v1_...@podgres.example.workers.dev/db"'
    );
  }
  const orm = detectOrm(cwd);
  const migrationsDir = resolveMigrationsDir(cwd, cliDir, orm);
  return { url, migrationsDir, orm };
}
__name(loadConfig, "loadConfig");
function detectOrm(cwd) {
  if ((0, import_fs.existsSync)((0, import_path.join)(cwd, "prisma", "schema.prisma"))) return "prisma";
  if ((0, import_fs.existsSync)((0, import_path.join)(cwd, "drizzle.config.ts")) || (0, import_fs.existsSync)((0, import_path.join)(cwd, "drizzle.config.js"))) return "drizzle";
  return "raw";
}
__name(detectOrm, "detectOrm");
function resolveMigrationsDir(cwd, cliDir, orm) {
  if (cliDir) {
    const resolved = (0, import_path.join)(cwd, cliDir);
    if ((0, import_fs.existsSync)(resolved)) return resolved;
    throw new Error(`Migration directory not found: ${resolved}`);
  }
  const candidates = {
    prisma: ["prisma/migrations"],
    drizzle: ["drizzle"],
    raw: ["migrations", "sql", "db/migrations"]
  };
  for (const dir of candidates[orm || "raw"] || candidates.raw) {
    const resolved = (0, import_path.join)(cwd, dir);
    if ((0, import_fs.existsSync)(resolved)) return resolved;
  }
  throw new Error(
    "No migration directory found.\nSearched: prisma/migrations, drizzle, migrations, sql, db/migrations\nUse --dir to specify the path."
  );
}
__name(resolveMigrationsDir, "resolveMigrationsDir");

// src/lib/sql.ts
function splitStatements(sql) {
  const statements = [];
  let current = "";
  let inDollarQuote = false;
  let dollarTag = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "$") {
      const rest = sql.slice(i);
      const match = rest.match(/^\$([^$]*)\$/);
      if (match) {
        const tag = match[0];
        if (!inDollarQuote) {
          inDollarQuote = true;
          dollarTag = tag;
          current += tag;
          i += tag.length - 1;
          continue;
        } else if (tag === dollarTag) {
          inDollarQuote = false;
          current += tag;
          i += tag.length - 1;
          dollarTag = "";
          continue;
        }
      }
    }
    if (ch === ";" && !inDollarQuote) {
      const stmt = current.trim();
      if (stmt) statements.push(stmt);
      current = "";
    } else {
      current += ch;
    }
  }
  const last = current.trim();
  if (last) statements.push(last);
  return statements;
}
__name(splitStatements, "splitStatements");
function extractDelta(fullSql, existingSql) {
  const fullStmts = splitStatements(fullSql);
  const existingStmts = splitStatements(existingSql);
  const normalize = /* @__PURE__ */ __name((s) => s.replace(/--.*$/gm, "").replace(/"[^"]*"/g, (m) => m.replace(/"/g, "").toLowerCase()).replace(/\bIF NOT EXISTS\b/gi, "").replace(/\bIF EXISTS\b/gi, "").replace(/\s+/g, " ").trim().toLowerCase(), "normalize");
  const existingNormalized = new Set(existingStmts.map(normalize));
  return fullStmts.filter((stmt) => !existingNormalized.has(normalize(stmt))).map((stmt) => stmt.endsWith(";") ? stmt : stmt + ";").join("\n");
}
__name(extractDelta, "extractDelta");

// src/lib/schema.ts
var import_child_process = require("child_process");
var import_fs2 = require("fs");
var import_path2 = require("path");
function generateSchema(orm, cwd, migrationsDir) {
  switch (orm) {
    case "prisma":
      return generatePrismaSchema(cwd);
    case "drizzle":
      return readDrizzleSql(migrationsDir);
    default:
      return readRawSchema(cwd);
  }
}
__name(generateSchema, "generateSchema");
function generatePrismaSchema(cwd) {
  const schemaPath = (0, import_path2.join)(cwd, "prisma", "schema.prisma");
  if (!(0, import_fs2.existsSync)(schemaPath)) {
    throw new Error("prisma/schema.prisma not found");
  }
  try {
    let sql = (0, import_child_process.execSync)(
      "npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script",
      { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    );
    sql = sql.replace(
      /CREATE TABLE\s+"?(\w+)"?\s*\(/g,
      (match, tableName) => `CREATE TABLE IF NOT EXISTS ${tableName} (`
    );
    return sql;
  } catch (err) {
    throw new Error(`Failed to generate Prisma schema SQL: ${err.stderr || err.message}`);
  }
}
__name(generatePrismaSchema, "generatePrismaSchema");
function readDrizzleSql(migrationsDir) {
  if (!(0, import_fs2.existsSync)(migrationsDir)) {
    throw new Error(
      "Drizzle migrations directory not found.\nRun: npx drizzle-kit generate\nThen: podgres push"
    );
  }
  const files = (0, import_fs2.readdirSync)(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  if (files.length === 0) {
    throw new Error("No SQL files found in drizzle/ directory.\nRun: npx drizzle-kit generate");
  }
  return files.map((f) => (0, import_fs2.readFileSync)((0, import_path2.join)(migrationsDir, f), "utf-8")).join("\n");
}
__name(readDrizzleSql, "readDrizzleSql");
function readRawSchema(cwd) {
  const candidates = ["schema.sql", "db/schema.sql", "sql/schema.sql"];
  for (const file of candidates) {
    const path = (0, import_path2.join)(cwd, file);
    if ((0, import_fs2.existsSync)(path)) {
      return (0, import_fs2.readFileSync)(path, "utf-8");
    }
  }
  throw new Error(
    "No schema file found.\nCreate a schema.sql file or use --url flag."
  );
}
__name(readRawSchema, "readRawSchema");

// src/lib/db.ts
var import_pg = require("@podgres/pg");
async function connectDb(url) {
  const pool = new import_pg.Pool({ connectionString: url });
  const pgPool = pool;
  const client = await pgPool.connect();
  let ended = false;
  return {
    pool,
    client: {
      query: /* @__PURE__ */ __name((sql, params) => client.query(sql, params), "query"),
      release: /* @__PURE__ */ __name(() => {
        client.release();
        if (!ended) {
          ended = true;
          pgPool.end();
        }
      }, "release")
    }
  };
}
__name(connectDb, "connectDb");
async function withDb(url, fn) {
  const { client } = await connectDb(url);
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}
__name(withDb, "withDb");

// src/lib/wake.ts
async function wakeDatabase(url) {
  const maxRetries = 5;
  const baseDelay = 500;
  const match = url.match(/postgres:\/\/[^:]+:([^@]+)@([^/]+)\/(.+)/);
  if (!match) return;
  const [, apiKey, host, dbName] = match;
  const protocol = host.includes("localhost") ? "http" : "https";
  const wakeUrl = `${protocol}://${host}/v1/databases/${dbName}/query`;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(wakeUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify({ sql: "SELECT 1" })
      });
      if (response.ok) {
        console.log(`\x1B[32m[podgres]\x1B[0m database awake`);
        return;
      }
      if (response.status === 404) {
        console.log(`\x1B[33m[podgres]\x1B[0m database not found (404)`);
        return;
      }
      if (response.status === 401 || response.status === 403) {
        console.log(`\x1B[33m[podgres]\x1B[0m wake auth error (${response.status})`);
        return;
      }
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt);
        console.log(`\x1B[33m[podgres]\x1B[0m wake returned ${response.status}, retrying in ${delay}ms (${attempt + 1}/${maxRetries})...`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      console.log(`\x1B[33m[podgres]\x1B[0m wake failed after ${maxRetries} retries (last status: ${response.status})`);
      return;
    } catch (err) {
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt);
        console.log(`\x1B[33m[podgres]\x1B[0m wake failed: ${err.message}, retrying in ${delay}ms (${attempt + 1}/${maxRetries})...`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      console.log(`\x1B[33m[podgres]\x1B[0m wake failed after ${maxRetries} retries: ${err.message}`);
      return;
    }
  }
}
__name(wakeDatabase, "wakeDatabase");

// src/commands/push.ts
async function push(config2, cwd, opts = {}) {
  const { url, orm, migrationsDir } = config2;
  console.log(`\x1B[36m[podgres]\x1B[0m generating full schema (ORM: ${orm})...`);
  const sql = generateSchema(orm, cwd, migrationsDir);
  if (!sql.trim()) {
    throw new Error("Generated SQL is empty. Check your schema file.");
  }
  const totalStatements = sql.split(";").filter((s) => s.trim()).length;
  console.log(`\x1B[36m[podgres]\x1B[0m generated ${totalStatements} statement(s)`);
  console.log(`\x1B[33m[podgres]\x1B[0m waking database...`);
  await wakeDatabase(url);
  return withDb(url, async (client) => {
    const tablesWithData = await checkForData(client);
    if (tablesWithData.length > 0) {
      console.log(`
\x1B[33m\u26A0  There are ${tablesWithData.length} table(s) with data:\x1B[0m`);
      for (const t of tablesWithData) {
        console.log(`   \u2022 ${t.table} (${t.rowCount} row${t.rowCount === 1 ? "" : "s"})`);
      }
      console.log("");
      if (!opts.acceptDataLoss) {
        if (process.stdin.isTTY) {
          const readline = await import("readline");
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          const answer = await new Promise((resolve) => {
            rl.question("\x1B[31m[podgres]\x1B[0m All data will be lost. Continue? (yes/no): ", resolve);
          });
          rl.close();
          if (answer.toLowerCase() !== "yes") {
            console.log("\n\x1B[33m[podgres]\x1B[0m Push cancelled.");
            return { sql, executionMs: 0, statements: 0 };
          }
        } else {
          throw new Error(
            "Data loss detected. Use --accept-data-loss to confirm.\nThis will drop all tables and re-apply the schema."
          );
        }
      }
    }
    console.log(`\x1B[33m[podgres]\x1B[0m applying via WebSocket...`);
    const start = Date.now();
    await dropExistingObjects(client);
    const stmts = splitStatements(sql);
    let applied = 0;
    let skipped = 0;
    for (const stmt of stmts) {
      try {
        await client.query(stmt);
        applied++;
      } catch (err) {
        if (err.message?.includes("already exists") || err.message?.includes("duplicate key") || err.message?.includes("already defined")) {
          skipped++;
          continue;
        }
        throw err;
      }
    }
    const executionMs = Date.now() - start;
    console.log(`\x1B[32m[podgres]\x1B[0m schema applied in ${executionMs}ms`);
    if (skipped > 0) {
      console.log(`\x1B[36m[podgres]\x1B[0m ${skipped} statement(s) skipped (already exist)`);
    }
    return { sql, executionMs, statements: applied };
  });
}
__name(push, "push");
async function checkForData(client) {
  try {
    const tablesResult = await client.query(`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'
    `);
    const results = [];
    for (const row of tablesResult.rows) {
      const countResult = await client.query(`SELECT COUNT(*) AS cnt FROM ${row.tablename}`);
      const cnt = parseInt(countResult.rows[0].cnt, 10);
      if (cnt > 0) {
        results.push({ table: row.tablename, rowCount: cnt });
      }
    }
    return results;
  } catch {
    return [];
  }
}
__name(checkForData, "checkForData");
async function dropExistingObjects(client) {
  const dropQueries = [
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.tablename) || ' CASCADE'; END LOOP; END $$;`,
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT typname FROM pg_type WHERE typtype = 'e' AND typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')) LOOP EXECUTE 'DROP TYPE IF EXISTS ' || quote_ident(r.typname) || ' CASCADE'; END LOOP; END $$;`
  ];
  for (const q of dropQueries) {
    try {
      await client.query(q);
    } catch {
    }
  }
}
__name(dropExistingObjects, "dropExistingObjects");

// src/commands/generate.ts
var import_child_process2 = require("child_process");
var import_fs3 = require("fs");
var import_path3 = require("path");
async function generate(config2, cwd) {
  const { orm, migrationsDir } = config2;
  console.log(`\x1B[36m[podgres]\x1B[0m generating migration (ORM: ${orm})...`);
  switch (orm) {
    case "prisma":
      return generatePrisma(cwd, migrationsDir);
    case "drizzle":
      return generateDrizzle(cwd);
    default:
      throw new Error(
        "Raw SQL mode \u2014 write your own migration.\n  1. Create a schema.sql file\n  2. Run: podgres push"
      );
  }
}
__name(generate, "generate");
function generatePrisma(cwd, migrationsDir) {
  const fullSql = (0, import_child_process2.execSync)(
    "npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script",
    { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
  );
  const existingSql = collectExistingMigrationSql(migrationsDir);
  const sql = existingSql.trim() ? extractDelta(fullSql, existingSql) : fullSql;
  if (!sql.trim()) {
    console.log("\x1B[32m[podgres]\x1B[0m schema is up to date \u2014 no migration needed");
    return { name: "", path: "", sql: "" };
  }
  const name = writeMigration(migrationsDir, sql);
  return { name, path: (0, import_path3.join)(migrationsDir, name, "migration.sql"), sql };
}
__name(generatePrisma, "generatePrisma");
function generateDrizzle(cwd) {
  try {
    const output = (0, import_child_process2.execSync)("npx drizzle-kit generate", {
      cwd,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    console.log(output);
    console.log("\x1B[32m[podgres]\x1B[0m migration generated");
    console.log("\x1B[36m[podgres]\x1B[0m next: podgres migrate");
    return { name: "drizzle", path: "", sql: "" };
  } catch (err) {
    throw new Error(`Failed to generate Drizzle migration: ${err.stderr || err.message}`);
  }
}
__name(generateDrizzle, "generateDrizzle");
function collectExistingMigrationSql(migrationsDir) {
  if (!(0, import_fs3.existsSync)(migrationsDir)) return "";
  const entries = (0, import_fs3.readdirSync)(migrationsDir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_")).sort((a, b) => a.name.localeCompare(b.name));
  let sql = "";
  for (const dir of dirs) {
    const sqlPath = (0, import_path3.join)(migrationsDir, dir.name, "migration.sql");
    if ((0, import_fs3.existsSync)(sqlPath)) {
      sql += (0, import_fs3.readFileSync)(sqlPath, "utf-8") + "\n";
    }
  }
  return sql;
}
__name(collectExistingMigrationSql, "collectExistingMigrationSql");
function writeMigration(migrationsDir, sql) {
  const name = generateMigrationName();
  const migrationDir = (0, import_path3.join)(migrationsDir, name);
  (0, import_fs3.mkdirSync)(migrationDir, { recursive: true });
  const migrationPath = (0, import_path3.join)(migrationDir, "migration.sql");
  (0, import_fs3.writeFileSync)(migrationPath, sql);
  const statements = sql.split(";").filter((s) => s.trim()).length;
  console.log(`\x1B[32m[podgres]\x1B[0m created ${name} (${statements} statement(s))`);
  console.log(`  \u2192 ${migrationPath}`);
  return name;
}
__name(writeMigration, "writeMigration");
function generateMigrationName() {
  const now = /* @__PURE__ */ new Date();
  const pad = /* @__PURE__ */ __name((n) => n.toString().padStart(2, "0"), "pad");
  const ts = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join("");
  const rand = Math.random().toString(36).slice(2, 6);
  return `${ts}_${rand}`;
}
__name(generateMigrationName, "generateMigrationName");

// src/lib/migrations.ts
var import_fs4 = require("fs");
var import_path4 = require("path");
var import_crypto = require("crypto");
function scanMigrations(dir) {
  if (!(0, import_fs4.existsSync)(dir)) return [];
  const entries = (0, import_fs4.readdirSync)(dir, { withFileTypes: true });
  const migrationDirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_"));
  if (migrationDirs.length > 0) {
    const migrations = [];
    for (const entry of migrationDirs.sort((a, b) => a.name.localeCompare(b.name))) {
      const sqlPath = (0, import_path4.join)(dir, entry.name, "migration.sql");
      if ((0, import_fs4.existsSync)(sqlPath)) {
        const sql = (0, import_fs4.readFileSync)(sqlPath, "utf-8").trim();
        if (sql) {
          migrations.push({
            id: entry.name,
            name: entry.name.replace(/^\d+_/, "").replace(/_/g, " "),
            sql,
            checksum: (0, import_crypto.createHash)("sha256").update(sql).digest("hex")
          });
        }
      }
    }
    return migrations;
  }
  const sqlFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".sql")).sort((a, b) => a.name.localeCompare(b.name));
  return sqlFiles.map((file) => {
    const sql = (0, import_fs4.readFileSync)((0, import_path4.join)(dir, file.name), "utf-8").trim();
    const id = file.name.replace(/\.sql$/, "");
    const name = id.replace(/^\d+_/, "").replace(/_/g, " ");
    return { id, name, sql, checksum: (0, import_crypto.createHash)("sha256").update(sql).digest("hex") };
  });
}
__name(scanMigrations, "scanMigrations");
async function getAppliedMigrations(client) {
  try {
    const result = await client.query(
      "SELECT id, name, checksum, applied_at, execution_ms FROM _podgres_migrations ORDER BY applied_at"
    );
    return result.rows;
  } catch {
    return [];
  }
}
__name(getAppliedMigrations, "getAppliedMigrations");
async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS _podgres_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMP DEFAULT NOW(),
      execution_ms INTEGER NOT NULL
    )
  `);
}
__name(ensureMigrationsTable, "ensureMigrationsTable");

// src/commands/migrate.ts
async function migrate(config2, opts = {}) {
  const { url, migrationsDir } = config2;
  console.log(`\x1B[36m[podgres]\x1B[0m scanning ${migrationsDir}...`);
  const migrations = scanMigrations(migrationsDir);
  console.log(`\x1B[36m[podgres]\x1B[0m found ${migrations.length} migration(s)`);
  if (migrations.length === 0) {
    console.log("\x1B[33m[podgres]\x1B[0m no migrations to apply");
    return { applied: [], skipped: [] };
  }
  await wakeDatabase(url);
  return withDb(url, async (client) => {
    await ensureMigrationsTable(client);
    const applied = await getAppliedMigrations(client);
    if (applied.length === 0 && migrations.length > 0) {
      const seeded = await autoSeedMigrations(client, migrations);
      if (seeded > 0) {
        console.log(`\x1B[36m[podgres]\x1B[0m seeded ${seeded} existing migration(s) as applied`);
        const seededApplied = await getAppliedMigrations(client);
        return await runPending(client, migrations, seededApplied, opts);
      }
    }
    return await runPending(client, migrations, applied, opts);
  });
}
__name(migrate, "migrate");
async function runPending(client, migrations, applied, opts) {
  const appliedIds = new Set(applied.map((m) => m.id));
  const appliedChecksums = new Set(applied.map((m) => m.checksum));
  const pending = migrations.filter((m) => !appliedIds.has(m.id) && !appliedChecksums.has(m.checksum));
  const duplicates = migrations.filter((m) => appliedIds.has(m.id) || appliedChecksums.has(m.checksum));
  if (duplicates.length > 0) {
    console.log(`\x1B[33m[podgres]\x1B[0m ${duplicates.length} already applied (checksum match)`);
  }
  if (pending.length === 0) {
    console.log("\x1B[32m[podgres]\x1B[0m all migrations up to date");
    return { applied: [], skipped: duplicates.map((m) => m.id) };
  }
  console.log(`\x1B[36m[podgres]\x1B[0m ${pending.length} pending migration(s):
`);
  for (const m of pending) {
    console.log(`  \u2192 ${m.id} (${m.name})`);
  }
  if (opts.dryRun) {
    console.log("\n\x1B[33m[podgres]\x1B[0m dry run \u2014 not applying");
    return { applied: [], skipped: duplicates.map((m) => m.id) };
  }
  console.log("");
  const result = { applied: [], skipped: duplicates.map((m) => m.id) };
  for (const migration of pending) {
    const start = Date.now();
    try {
      await client.query("BEGIN");
      const statements = splitStatements(migration.sql);
      for (const stmt of statements) {
        await client.query(stmt);
      }
      const executionMs = Date.now() - start;
      await client.query(
        "INSERT INTO _podgres_migrations (id, name, checksum, execution_ms) VALUES ($1, $2, $3, $4)",
        [migration.id, migration.name, migration.checksum, executionMs]
      );
      await client.query("COMMIT");
      console.log(`\x1B[32m[podgres]\x1B[0m \u2713 ${migration.id} (${executionMs}ms)`);
      result.applied.push({ id: migration.id, name: migration.name, executionMs });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(`\x1B[31m[podgres]\x1B[0m \u2717 ${migration.id}: ${err.message}`);
      result.failed = { id: migration.id, error: err.message };
      break;
    }
  }
  return result;
}
__name(runPending, "runPending");
async function autoSeedMigrations(client, migrations) {
  let seeded = 0;
  for (const migration of migrations) {
    try {
      await client.query(
        "INSERT INTO _podgres_migrations (id, name, checksum, execution_ms) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING",
        [migration.id, migration.name, migration.checksum, 0]
      );
      seeded++;
    } catch {
    }
  }
  return seeded;
}
__name(autoSeedMigrations, "autoSeedMigrations");

// src/commands/status.ts
async function status(config2) {
  const { url, migrationsDir } = config2;
  console.log(`\x1B[36m[podgres]\x1B[0m scanning ${migrationsDir}...`);
  const migrations = scanMigrations(migrationsDir);
  console.log(`\x1B[36m[podgres]\x1B[0m found ${migrations.length} migration(s) on disk`);
  if (migrations.length === 0) {
    console.log("\x1B[33m[podgres]\x1B[0m no migration files found");
    return { migrationsOnDisk: 0, applied: [], pending: [], checksumMismatch: [], upToDate: true };
  }
  await wakeDatabase(url);
  return withDb(url, async (client) => {
    await ensureMigrationsTable(client);
    const appliedRows = await getAppliedMigrations(client);
    const appliedMap = new Map(appliedRows.map((r) => [r.id, r.checksum]));
    const applied = [];
    const pending = [];
    const checksumMismatch = [];
    for (const migration of migrations) {
      const dbChecksum = appliedMap.get(migration.id);
      if (dbChecksum === void 0) {
        pending.push(migration.id);
      } else if (dbChecksum !== migration.checksum) {
        checksumMismatch.push(migration.id);
      } else {
        applied.push(migration.id);
      }
    }
    const upToDate = pending.length === 0 && checksumMismatch.length === 0;
    if (upToDate) {
      console.log("\n\x1B[32m[podgres]\x1B[0m Database schema is up to date!");
    } else {
      if (pending.length > 0) {
        console.log(`
\x1B[33m[podgres]\x1B[0m ${pending.length} pending migration(s):`);
        for (const id of pending) {
          console.log(`  \u2192 ${id}`);
        }
      }
      if (checksumMismatch.length > 0) {
        console.log(`
\x1B[31m[podgres]\x1B[0m ${checksumMismatch.length} migration(s) have checksum mismatch:`);
        for (const id of checksumMismatch) {
          console.log(`  \u2717 ${id}`);
        }
      }
      console.log(`
\x1B[36m[podgres]\x1B[0m Run "podgres migrate" to apply pending migrations.`);
    }
    return { migrationsOnDisk: migrations.length, applied, pending, checksumMismatch, upToDate };
  });
}
__name(status, "status");

// src/commands/reset.ts
async function reset(config2, opts = {}) {
  const { url, migrationsDir } = config2;
  console.log(`\x1B[36m[podgres]\x1B[0m scanning ${migrationsDir}...`);
  const migrations = scanMigrations(migrationsDir);
  console.log(`\x1B[36m[podgres]\x1B[0m found ${migrations.length} migration(s)`);
  if (migrations.length === 0) {
    console.log("\x1B[33m[podgres]\x1B[0m no migrations to apply");
    return { applied: [] };
  }
  if (!opts.force) {
    console.log("\n\x1B[31m[podgres]\x1B[0m WARNING: This will drop all tables and re-apply all migrations.");
    console.log("\x1B[31m[podgres]\x1B[0m All data will be lost.\n");
    if (!process.stdin.isTTY) {
      throw new Error("Non-interactive mode. Use --force to confirm reset.");
    }
    const readline = await import("readline");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => {
      rl.question("\x1B[33m[podgres]\x1B[0m Are you sure? (yes/no): ", resolve);
    });
    rl.close();
    if (answer.toLowerCase() !== "yes") {
      console.log("\n\x1B[33m[podgres]\x1B[0m Reset cancelled.");
      return { applied: [] };
    }
  }
  await wakeDatabase(url);
  return withDb(url, async (client) => {
    console.log("\n\x1B[33m[podgres]\x1B[0m dropping all tables and enums...");
    await dropAll(client);
    await client.query("DELETE FROM _podgres_migrations");
    console.log("\x1B[36m[podgres]\x1B[0m re-applying all migrations...\n");
    const result = { applied: [] };
    for (const migration of migrations) {
      const start = Date.now();
      try {
        await client.query("BEGIN");
        const statements = splitStatements(migration.sql);
        for (const stmt of statements) {
          await client.query(stmt);
        }
        const executionMs = Date.now() - start;
        await client.query(
          "INSERT INTO _podgres_migrations (id, name, checksum, execution_ms) VALUES ($1, $2, $3, $4)",
          [migration.id, migration.name, migration.checksum, executionMs]
        );
        await client.query("COMMIT");
        console.log(`\x1B[32m[podgres]\x1B[0m \u2713 ${migration.id} (${executionMs}ms)`);
        result.applied.push({ id: migration.id, name: migration.name, executionMs });
      } catch (err) {
        await client.query("ROLLBACK");
        console.error(`\x1B[31m[podgres]\x1B[0m \u2717 ${migration.id}: ${err.message}`);
        result.failed = { id: migration.id, error: err.message };
        break;
      }
    }
    console.log("\n\x1B[32m[podgres]\x1B[0m Database reset successful");
    return result;
  });
}
__name(reset, "reset");
async function dropAll(client) {
  const dropQueries = [
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.tablename) || ' CASCADE'; END LOOP; END $$;`,
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT typname FROM pg_type WHERE typtype = 'e' AND typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')) LOOP EXECUTE 'DROP TYPE IF EXISTS ' || quote_ident(r.typname) || ' CASCADE'; END LOOP; END $$;`
  ];
  for (const q of dropQueries) {
    try {
      await client.query(q);
    } catch {
    }
  }
}
__name(dropAll, "dropAll");

// src/index.ts
var args = process.argv.slice(2);
var command = args[0];
var subcommand = args[1];
function parseFlag(name) {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 ? args[idx + 1] : void 0;
}
__name(parseFlag, "parseFlag");
function hasFlag(name) {
  return args.includes(`--${name}`);
}
__name(hasFlag, "hasFlag");
async function main() {
  if (!command || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  const cwd = process.cwd();
  const url = parseFlag("url");
  const dir = parseFlag("dir");
  const dryRun = hasFlag("dry-run");
  const force = hasFlag("force");
  const acceptDataLoss = hasFlag("accept-data-loss");
  const config2 = loadConfig(cwd, url, dir);
  console.log(`\x1B[36m[podgres]\x1B[0m ORM: ${config2.orm}`);
  console.log(`\x1B[36m[podgres]\x1B[0m migrations: ${config2.migrationsDir}`);
  switch (command) {
    case "push": {
      const result = await push(config2, cwd, { acceptDataLoss });
      console.log(`\x1B[32m[podgres]\x1B[0m ${result.statements} statement(s) applied in ${result.executionMs}ms`);
      break;
    }
    case "generate": {
      const result = await generate(config2, cwd);
      if (result.name) {
        console.log(`
\x1B[32m[podgres]\x1B[0m next: podgres migrate`);
      }
      break;
    }
    case "migrate": {
      const result = await migrate(config2, { dryRun });
      console.log("");
      if (result.failed) {
        console.log(`\x1B[31m[podgres]\x1B[0m migration failed at ${result.failed.id}`);
        process.exit(1);
      } else if (result.applied.length === 0) {
        console.log("\x1B[32m[podgres]\x1B[0m nothing to do");
      } else {
        console.log(`\x1B[32m[podgres]\x1B[0m ${result.applied.length} migration(s) applied`);
      }
      break;
    }
    case "status": {
      const result = await status(config2);
      if (!result.upToDate) {
        process.exit(1);
      }
      break;
    }
    case "reset": {
      const result = await reset(config2, { force });
      if (result.failed) {
        console.log(`\x1B[31m[podgres]\x1B[0m reset failed at ${result.failed.id}`);
        process.exit(1);
      }
      break;
    }
    default:
      console.error(`\x1B[31m[podgres]\x1B[0m unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}
__name(main, "main");
function printHelp() {
  console.log(`
\x1B[36mpodgres\x1B[0m \u2014 migration tool for Podgres databases

Commands:
  push                        Apply full schema (drop + recreate)
  generate                    Generate new migration from schema changes
  migrate                     Apply pending migrations
  status                      Check migration status
  reset                       Drop all + re-apply all migrations

Options:
  --url <connectionString>    Database connection string
  --dir <path>                Migration directory
  --dry-run                   Show what would be applied (migrate only)
  --force                     Skip confirmation (reset only)
  --accept-data-loss          Skip data loss warning (push only)
  --help                      Show this help

Workflow:
  podgres push                # first deploy \u2014 apply full schema
  podgres generate            # schema change \u2014 create migration file
  podgres migrate             # deploy \u2014 apply pending migrations
  podgres status              # check what's applied
  podgres reset               # nuke and re-apply

Examples:
  podgres push
  podgres generate
  podgres migrate
  podgres migrate --dry-run
  podgres status
  podgres reset --force
  podgres push --url "postgres://podgres:pod_v1_...@podgres.example.workers.dev/db"

Environment:
  DATABASE_URL                Database connection string (read from .env)
`);
}
__name(printHelp, "printHelp");
main().catch((err) => {
  console.error(`\x1B[31m[podgres]\x1B[0m ${err.message}`);
  process.exit(1);
});
