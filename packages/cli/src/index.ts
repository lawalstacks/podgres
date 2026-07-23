#!/usr/bin/env node

import { loadConfig } from './lib/config.js';
import { push } from './commands/push.js';
import { generate } from './commands/generate.js';
import { migrate } from './commands/migrate.js';
import { status } from './commands/status.js';
import { reset } from './commands/reset.js';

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

  const config = loadConfig(cwd, url, dir);

  console.log(`\x1b[36m[podgres]\x1b[0m ORM: ${config.orm}`);
  console.log(`\x1b[36m[podgres]\x1b[0m migrations: ${config.migrationsDir}`);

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

Options:
  --url <connectionString>    Database connection string
  --dir <path>                Migration directory
  --dry-run                   Show what would be applied (migrate only)
  --force                     Skip confirmation (reset only)
  --accept-data-loss          Skip data loss warning (push only)
  --help                      Show this help

Workflow:
  podgres push                # first deploy — apply full schema
  podgres generate            # schema change — create migration file
  podgres migrate             # deploy — apply pending migrations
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

main().catch((err) => {
  console.error(`\x1b[31m[podgres]\x1b[0m ${err.message}`);
  process.exit(1);
});
