#!/usr/bin/env node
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

// src/config.ts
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
    return { url: cfg.url || cfg.database, migrationsDir: resolveMigrationsDir(cwd, cliDir, detectOrm(cwd)), orm: detectOrm(cwd) };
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

// src/migrate.ts
var import_pg = require("@podgres/pg");

// src/migrations.ts
var import_fs2 = require("fs");
var import_path2 = require("path");
var import_crypto = require("crypto");
function scanMigrations(dir) {
  const entries = (0, import_fs2.readdirSync)(dir, { withFileTypes: true });
  const migrationDirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_"));
  if (migrationDirs.length > 0) {
    const migrations = [];
    for (const entry of migrationDirs.sort((a, b) => a.name.localeCompare(b.name))) {
      const sqlPath = (0, import_path2.join)(dir, entry.name, "migration.sql");
      if ((0, import_fs2.existsSync)(sqlPath)) {
        const sql = (0, import_fs2.readFileSync)(sqlPath, "utf-8").trim();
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
    const sql = (0, import_fs2.readFileSync)((0, import_path2.join)(dir, file.name), "utf-8").trim();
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

// src/wake.ts
var import_https = __toESM(require("https"), 1);
var import_http = __toESM(require("http"), 1);
async function wakeDatabase(connectionString) {
  const url = parsePodgresUrl(connectionString);
  if (!url) return;
  const { host, database, apiKey } = url;
  const wakeUrl = `https://${host}/v1/databases/${database}/query`;
  try {
    await httpRequest(wakeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      }
    }, JSON.stringify({ sql: "SELECT 1" }));
  } catch {
  }
}
__name(wakeDatabase, "wakeDatabase");
function parsePodgresUrl(connectionString) {
  try {
    const url = new URL(connectionString);
    const host = url.hostname;
    const database = decodeURIComponent(url.pathname.replace(/^\//, "") || "");
    const apiKey = decodeURIComponent(url.password || "");
    if (!host || !database || !apiKey) return null;
    return { host, database, apiKey };
  } catch {
    return null;
  }
}
__name(parsePodgresUrl, "parsePodgresUrl");
function httpRequest(url, options, body) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? import_https.default : import_http.default;
    const req = mod.request(url, { ...options, timeout: 3e4 }, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    if (body) req.write(body);
    req.end();
  });
}
__name(httpRequest, "httpRequest");

// src/migrate.ts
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
  const pool = new import_pg.Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    const applied = await getAppliedMigrations(client);
    const appliedIds = new Set(applied.map((m) => m.id));
    const pending = migrations.filter((m) => !appliedIds.has(m.checksum));
    const duplicates = migrations.filter((m) => appliedIds.has(m.checksum));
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
  } finally {
    client.release();
    await pool.end();
  }
}
__name(migrate, "migrate");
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

// src/push.ts
var import_child_process = require("child_process");
var import_fs3 = require("fs");
var import_path3 = require("path");
var import_pg2 = require("@podgres/pg");
async function push(config2) {
  const { url, orm, migrationsDir } = config2;
  const cwd = process.cwd();
  console.log(`\x1B[36m[podgres]\x1B[0m generating full schema (ORM: ${orm})...`);
  let sql;
  switch (orm) {
    case "prisma":
      sql = generatePrismaSchema(cwd);
      break;
    case "drizzle":
      sql = readDrizzleSql(migrationsDir);
      break;
    default:
      sql = readRawSchema(cwd);
      break;
  }
  if (!sql.trim()) {
    throw new Error("Generated SQL is empty. Check your schema file.");
  }
  const statements = sql.split(";").filter((s) => s.trim()).length;
  console.log(`\x1B[36m[podgres]\x1B[0m generated ${statements} statement(s)`);
  console.log(`\x1B[33m[podgres]\x1B[0m waking database...`);
  await wakeDatabase(url);
  console.log(`\x1B[33m[podgres]\x1B[0m applying via WebSocket...`);
  const start = Date.now();
  const pool = new import_pg2.Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const stmts = splitStatements2(sql);
    for (const stmt of stmts) {
      await client.query(stmt);
    }
    await client.query("COMMIT");
    const executionMs = Date.now() - start;
    console.log(`\x1B[32m[podgres]\x1B[0m schema applied in ${executionMs}ms`);
    return { sql, executionMs, statements: stmts.length };
  } catch (err) {
    await client.query("ROLLBACK");
    throw new Error(`Schema push failed: ${err.message}`);
  } finally {
    client.release();
    await pool.end();
  }
}
__name(push, "push");
function generatePrismaSchema(cwd) {
  const schemaPath = (0, import_path3.join)(cwd, "prisma", "schema.prisma");
  if (!(0, import_fs3.existsSync)(schemaPath)) {
    throw new Error("prisma/schema.prisma not found");
  }
  try {
    return (0, import_child_process.execSync)(
      "npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script",
      { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    );
  } catch (err) {
    throw new Error(`Failed to generate Prisma schema SQL: ${err.stderr || err.message}`);
  }
}
__name(generatePrismaSchema, "generatePrismaSchema");
function readDrizzleSql(migrationsDir) {
  if (!(0, import_fs3.existsSync)(migrationsDir)) {
    console.log("\x1B[33m[podgres]\x1B[0m Drizzle schema push requires pre-generated SQL.");
    console.log("");
    console.log("  Steps to push your Drizzle schema:");
    console.log("  1. Run: npx drizzle-kit generate");
    console.log("  2. Commit the generated SQL from drizzle/");
    console.log("  3. Run: podgres push");
    console.log("");
    throw new Error(`Drizzle migrations directory not found: ${migrationsDir}`);
  }
  const files = (0, import_fs3.readdirSync)(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  if (files.length === 0) {
    console.log("\x1B[33m[podgres]\x1B[0m No SQL files found in drizzle/ directory.");
    console.log("");
    console.log("  Steps to push your Drizzle schema:");
    console.log("  1. Run: npx drizzle-kit generate");
    console.log("  2. Commit the generated SQL from drizzle/");
    console.log("  3. Run: podgres push");
    throw new Error("No SQL files found.");
  }
  return files.map((f) => (0, import_fs3.readFileSync)((0, import_path3.join)(migrationsDir, f), "utf-8")).join("\n");
}
__name(readDrizzleSql, "readDrizzleSql");
function readRawSchema(cwd) {
  const candidates = ["schema.sql", "db/schema.sql", "sql/schema.sql"];
  for (const file of candidates) {
    const path = (0, import_path3.join)(cwd, file);
    if ((0, import_fs3.existsSync)(path)) {
      return (0, import_fs3.readFileSync)(path, "utf-8");
    }
  }
  console.log("\x1B[33m[podgres]\x1B[0m No schema file found.");
  console.log("");
  console.log("  Steps to push your schema:");
  console.log("  1. Create a schema.sql file in your project root");
  console.log("  2. Add your CREATE TABLE / ALTER TABLE statements");
  console.log("  3. Run: podgres push");
  console.log("");
  throw new Error("No schema.sql found.");
}
__name(readRawSchema, "readRawSchema");
function splitStatements2(sql) {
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
__name(splitStatements2, "splitStatements");

// src/generate.ts
var import_child_process2 = require("child_process");
var import_fs4 = require("fs");
var import_path4 = require("path");
async function generate(config2) {
  const { orm, migrationsDir } = config2;
  const cwd = process.cwd();
  console.log(`\x1B[36m[podgres]\x1B[0m generating migration (ORM: ${orm})...`);
  switch (orm) {
    case "prisma": {
      const sql = generatePrisma(cwd, migrationsDir);
      if (!sql.trim()) {
        console.log("\x1B[32m[podgres]\x1B[0m schema is up to date \u2014 no migration needed");
        return { name: "", path: "", sql: "" };
      }
      const name = writeMigration(migrationsDir, sql);
      return { name, path: (0, import_path4.join)(migrationsDir, name, "migration.sql"), sql };
    }
    case "drizzle":
      printDrizzleSteps();
      process.exit(1);
      return { name: "", path: "", sql: "" };
    default:
      printRawSteps();
      process.exit(1);
      return { name: "", path: "", sql: "" };
  }
}
__name(generate, "generate");
function generatePrisma(cwd, migrationsDir) {
  const cmd = `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script`;
  try {
    return (0, import_child_process2.execSync)(cmd, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
  } catch (err) {
    throw new Error(`Prisma generate failed: ${err.stderr || err.message}`);
  }
}
__name(generatePrisma, "generatePrisma");
function writeMigration(migrationsDir, sql) {
  const name = generateMigrationName();
  const migrationDir = (0, import_path4.join)(migrationsDir, name);
  (0, import_fs4.mkdirSync)(migrationDir, { recursive: true });
  const migrationPath = (0, import_path4.join)(migrationDir, "migration.sql");
  (0, import_fs4.writeFileSync)(migrationPath, sql);
  const statements = sql.split(";").filter((s) => s.trim()).length;
  console.log(`\x1B[32m[podgres]\x1B[0m created ${name} (${statements} statement(s))`);
  console.log(`  \u2192 ${migrationPath}`);
  return name;
}
__name(writeMigration, "writeMigration");
function printDrizzleSteps() {
  console.log("");
  console.log("\x1B[31m[podgres]\x1B[0m Drizzle schema generation not supported.");
  console.log("");
  console.log("  Generate locally with drizzle-kit, then apply:");
  console.log("");
  console.log("  1. Run: npx drizzle-kit generate");
  console.log("  2. Commit the generated SQL from drizzle/");
  console.log("  3. Run: podgres migrate");
}
__name(printDrizzleSteps, "printDrizzleSteps");
function printRawSteps() {
  console.log("");
  console.log("\x1B[31m[podgres]\x1B[0m Raw SQL mode \u2014 write your own migration.");
  console.log("");
  console.log("  1. Create a schema.sql file in your project root");
  console.log("  2. Add your CREATE TABLE / ALTER TABLE statements");
  console.log("  3. Run: podgres push");
}
__name(printRawSteps, "printRawSteps");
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

// src/index.ts
var args = process.argv.slice(2);
var command = args[0];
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
  const config2 = loadConfig(cwd, url, dir);
  console.log(`\x1B[36m[podgres]\x1B[0m ORM: ${config2.orm}`);
  console.log(`\x1B[36m[podgres]\x1B[0m migrations: ${config2.migrationsDir}`);
  switch (command) {
    case "generate": {
      const result = await generate(config2);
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
    case "push": {
      console.log("");
      const result = await push(config2);
      console.log(`\x1B[32m[podgres]\x1B[0m ${result.statements} statement(s) applied in ${result.executionMs}ms`);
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
  generate                    Create new migration from schema changes
  migrate                     Apply pending migrations via WebSocket
  push                        Apply full schema from scratch via WebSocket

Options:
  --url <connectionString>    Database connection string
  --dir <path>                Migration directory
  --dry-run                   Show what would be applied (migrate only)
  --help                      Show this help

Workflow:
  podgres push                # first deploy \u2014 apply full schema
  podgres generate            # schema change \u2014 create migration file
  podgres migrate             # deploy \u2014 apply pending migrations

Examples:
  podgres push
  podgres generate
  podgres migrate
  podgres migrate --dry-run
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
