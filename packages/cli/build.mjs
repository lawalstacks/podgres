import * as esbuild from 'esbuild';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  await esbuild.build({
    entryPoints: [path.resolve(__dirname, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'esm',
    outfile: path.resolve(__dirname, 'dist', 'index.mjs'),
    external: ['@podgres/pg', 'ws', 'dotenv'],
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
    external: ['@podgres/pg', 'ws', 'dotenv'],
    keepNames: true,
  });

  console.log('Build complete');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
