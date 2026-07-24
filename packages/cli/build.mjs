import * as esbuild from 'esbuild';
import path from 'path';
import { fileURLToPath } from 'url';
import { cpSync, mkdirSync, existsSync, readdirSync } from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// PGlite extension packages — keep external so import.meta.url resolves correctly at runtime
const EXTENSION_PKGS = [
  '@electric-sql/pglite-pgvector',
  '@electric-sql/pglite-postgis',
  '@electric-sql/pglite-pg_textsearch',
  '@electric-sql/pglite-pg_hashids',
  '@electric-sql/pglite-pg_ivm',
  '@electric-sql/pglite-pg_uuidv7',
  '@electric-sql/pglite-pgtap',
  '@electric-sql/pglite-age',
];

async function main() {
  const external = ['@podgres/pg', '@podgres/client', 'ws', 'dotenv', 'pg', ...EXTENSION_PKGS];

  await esbuild.build({
    entryPoints: [path.resolve(__dirname, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'esm',
    outfile: path.resolve(__dirname, 'dist', 'index.mjs'),
    external,
    keepNames: true,
  });

  // CJS build (without shebang)
  await esbuild.build({
    entryPoints: [path.resolve(__dirname, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    outfile: path.resolve(__dirname, 'dist', 'index.cjs'),
    external,
    keepNames: true,
  });

  // Copy PGlite WASM files to dist
  const pgliteDir = path.resolve(__dirname, 'node_modules', '@electric-sql', 'pglite', 'dist');
  const distDir = path.resolve(__dirname, 'dist');
  for (const file of ['pglite.data', 'pglite.wasm', 'initdb.wasm']) {
    try {
      cpSync(path.join(pgliteDir, file), path.join(distDir, file));
      console.log(`Copied ${file} to dist/`);
    } catch {
      console.warn(`Warning: could not copy ${file}`);
    }
  }

  // Copy extension WASM/asset files to dist
  for (const pkg of EXTENSION_PKGS) {
    const pkgDir = path.resolve(__dirname, 'node_modules', ...pkg.split('/'), 'dist');
    if (!existsSync(pkgDir)) continue;
    const files = readdirSync(pkgDir).filter((f) => !f.endsWith('.js') && !f.endsWith('.map') && !f.endsWith('.d.ts') && !f.endsWith('.d.cts'));
    for (const file of files) {
      const src = path.join(pkgDir, file);
      const dest = path.join(distDir, pkg.split('/').pop(), file);
      mkdirSync(path.dirname(dest), { recursive: true });
      cpSync(src, dest);
      console.log(`Copied ${pkg}/${file} to dist/`);
    }
  }

  console.log('Build complete');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
