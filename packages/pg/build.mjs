import * as esbuild from 'esbuild';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const netAliasPlugin = {
	name: 'net-alias',
	setup(build) {
		const socketPath = path.resolve(__dirname, 'src', 'socket.ts');
		build.onResolve({ filter: /^net$/ }, () => ({ path: socketPath }));
	},
};

async function main() {
	const shared = {
		entryPoints: [path.resolve(__dirname, 'src', 'index.ts')],
		bundle: true,
		keepNames: true,
		target: 'es2020',
		platform: 'node',
		external: ['ws'],
		plugins: [netAliasPlugin],
	};

	await esbuild.build({
		...shared,
		format: 'cjs',
		outfile: path.resolve(__dirname, 'dist', 'index.js'),
	});

	const esmShared = {
		...shared,
		format: 'esm',
		outfile: path.resolve(__dirname, 'dist', 'index.mjs'),
		banner: {
			js: `import { createRequire } from 'module'; const require = createRequire(import.meta.url);`,
		},
	};

	await esbuild.build(esmShared);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
