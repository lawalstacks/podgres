#!/usr/bin/env node

import { loadConfig } from './lib/config.js';
import { push } from './commands/push.js';
import { generate } from './commands/generate.js';
import { migrate } from './commands/migrate.js';
import { status } from './commands/status.js';
import { reset } from './commands/reset.js';
import { dev } from './commands/dev.js';
import { merge } from './commands/merge.js';
import { seed } from './commands/seed.js';

const args = process.argv.slice(2);
const command = args[0];
const subcommand = args[1];

function parseFlag(name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 ? args[idx + 1] : undefined;
}

function hasFlag(name: string): boolean {
  return args.includes(`--${name}`);
}

async function main() {
  if (!command || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const cwd = process.cwd();
  const url = parseFlag('url');
  const dir = parseFlag('dir');
  const dryRun = hasFlag('dry-run');
  const force = hasFlag('force');
  const acceptDataLoss = hasFlag('accept-data-loss');
  const branch = parseFlag('branch');
  const mask = parseFlag('mask');
  const list = hasFlag('list');
  const deleteBranch = parseFlag('delete');
  const reuse = hasFlag('reuse');
  const pitr = parseFlag('pitr');

  // Merge flags
  const into = parseFlag('into');
  const apply = hasFlag('apply');
  const data = hasFlag('data');
  const diff = hasFlag('diff');
  const output = parseFlag('output');
  const verify = hasFlag('verify');
  const rollback = hasFlag('rollback');
  const excludeTable = parseFlag('exclude-table');
  const excludeDataTable = parseFlag('exclude-data-table');
  const stopOnError = hasFlag('stop-on-error');

  const skipMigrations = command === 'dev' || command === 'merge' || command === 'seed';
  const config = loadConfig(cwd, url, dir, skipMigrations);

  if (!skipMigrations) {
    console.log(`\x1b[36m[podgres]\x1b[0m ORM: ${config.orm}`);
    console.log(`\x1b[36m[podgres]\x1b[0m migrations: ${config.migrationsDir}`);
  }

  switch (command) {
    case 'push': {
      const result = await push(config, cwd, { acceptDataLoss });
      console.log(`\x1b[32m[podgres]\x1b[0m ${result.statements} statement(s) applied in ${result.executionMs}ms`);
      break;
    }

    case 'generate': {
      const result = await generate(config, cwd);
      if (result.name) {
        console.log(`\n\x1b[32m[podgres]\x1b[0m next: podgres migrate`);
      }
      break;
    }

    case 'migrate': {
      const result = await migrate(config, { dryRun });
      console.log('');
      if (result.failed) {
        console.log(`\x1b[31m[podgres]\x1b[0m migration failed at ${result.failed.id}`);
        process.exit(1);
      } else if (result.applied.length === 0) {
        console.log('\x1b[32m[podgres]\x1b[0m nothing to do');
      } else {
        console.log(`\x1b[32m[podgres]\x1b[0m ${result.applied.length} migration(s) applied`);
      }
      break;
    }

    case 'status': {
      const result = await status(config);
      if (!result.upToDate) {
        process.exit(1);
      }
      break;
    }

    case 'reset': {
      const result = await reset(config, { force });
      if (result.failed) {
        console.log(`\x1b[31m[podgres]\x1b[0m reset failed at ${result.failed.id}`);
        process.exit(1);
      }
      break;
    }

    case 'dev': {
      const result = await dev(config, { branch, mask, list, delete: deleteBranch, reuse, pitr });
      if (result.action === 'error') {
        console.error(`\x1b[31m[podgres]\x1b[0m ${result.message}`);
        process.exit(1);
      } else if (result.action === 'listed') {
        if (result.branches && result.branches.length > 0) {
          console.log('\nLocal branches:');
          result.branches.forEach((b) => console.log(`  - ${b}`));
        } else {
          console.log('\nNo local branches');
        }
      } else if (result.action === 'deleted') {
        console.log(`\x1b[32m[podgres]\x1b[0m ${result.message}`);
      }
      break;
    }

    case 'merge': {
      const result = await merge(config, {
        branch,
        into,
        apply,
        force,
        data,
        diff,
        output,
        verify,
        rollback,
        excludeTable,
        excludeDataTable,
        stopOnError,
      });
      if (result.action === 'error') {
        console.error(`\x1b[31m[podgres]\x1b[0m ${result.message}`);
        process.exit(1);
      }
      break;
    }

    case 'seed': {
      const truncate = hasFlag('truncate');
      const verifySeed = hasFlag('verify');
      const deepVerify = hasFlag('deep-verify');
      const verifyOnly = hasFlag('verify-only');
      const result = await seed(config, {
        branch,
        into,
        truncate,
        verify: verifySeed || deepVerify,
        deepVerify,
        verifyOnly,
      });
      if (result.mismatches && result.mismatches.length > 0) {
        process.exit(1);
      }
      if (result.deepMismatches && result.deepMismatches.length > 0) {
        process.exit(1);
      }
      break;
    }

    default:
      console.error(`\x1b[31m[podgres]\x1b[0m unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

function printHelp() {
  console.log(`
\x1b[36mpodgres\x1b[0m — migration tool for Podgres databases

Commands:
  push                        Apply full schema (drop + recreate)
  generate                    Generate new migration from schema changes
  migrate                     Apply pending migrations
  status                      Check migration status
  reset                       Drop all + re-apply all migrations
  dev                         Branch-to-Browser (local PGlite sandbox)
  merge                       Diff and merge schema changes
  seed                        Bulk transfer data local → cloud via WebSocket

Options:
  --url <connectionString>    Database connection string
  --dir <path>                Migration directory
  --dry-run                   Show what would be applied (migrate only)
  --force                     Skip confirmation (reset, merge)
  --accept-data-loss          Skip data loss warning (push only)
  --branch <name>             Branch name (dev, merge)
  --mask <table:cols>         PII masking — e.g. "users:email,phone" (dev only)
  --list                      List local branches (dev only)
  --delete <name>             Delete a local branch (dev only)
  --reuse                     Reuse existing local branch (dev only)
  --pitr <timestamp>          Restore to timestamp (ISO 8601, dev only)
  --into <target>             Target branch (merge only, default: main)
  --apply                     Apply migration (merge only, default: dry-run)
  --data                      Include data diffing (merge only)
  --diff                      Show detailed diff report (merge only)
  --output <file>             Write migration SQL to file (merge only)
  --verify                    Verify migration after apply (merge only)
  --rollback                  Generate rollback SQL (merge only)
  --exclude-table <tables>    Skip tables in diff (merge only)
  --exclude-data-table <tables>  Skip data diff for tables (merge only)
  --stop-on-error             Halt on first failed statement (merge only)
  --truncate                 Truncate target tables before seeding (seed only)
  --verify                    Verify row counts after seeding (seed only)
  --deep-verify               Verify data checksums after seeding (seed only)
  --help                      Show this help

Workflow:
  podgres push                # first deploy — apply full schema
  podgres generate            # schema change — create migration file
  podgres migrate             # deploy — apply pending migrations
  podgres status              # check what's applied
  podgres reset               # nuke and re-apply

Branch-to-Browser:
  podgres dev --branch feat   # stream snapshot → local PGlite
  podgres dev --list          # list local branches
  podgres dev --delete feat   # remove local branch
  podgres dev --branch feat --reuse   # reuse existing local copy
  podgres dev --branch feat --pitr 2026-08-06T18:57:00Z  # restore to timestamp

Merge:
  podgres merge --branch feat          # preview migration to main
  podgres merge --branch feat --into staging  # preview migration to staging
  podgres merge --branch feat --apply  # apply migration to main
  podgres merge --branch feat --apply --force  # include destructive changes

Seed:
  podgres seed --branch feat --into test-prisma          # bulk transfer data to cloud
  podgres seed --branch feat --into test-prisma --truncate  # clear target first
  podgres seed --branch feat --into test-prisma --batch 5000  # larger batches

Examples:
  podgres push
  podgres generate
  podgres migrate
  podgres migrate --dry-run
  podgres status
  podgres reset --force
  podgres dev --branch feature-alpha
  podgres dev --branch feature-alpha --mask "users:email,phone"
  podgres merge --branch feature-alpha
  podgres merge --branch feature-alpha --apply
  podgres push --url "postgres://podgres:pod_v1_...@podgres.example.workers.dev/db"

Environment:
  DATABASE_URL                Database connection string (read from .env)
`);
}

main().catch((err) => {
  console.error(`\x1b[31m[podgres]\x1b[0m ${err.message}`);
  process.exit(1);
});
