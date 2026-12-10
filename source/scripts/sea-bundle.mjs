// The single ESM file the standalone binary runs. Shared with the test that
// starts it, as the binaries themselves are only built from a release tag.

import {readFileSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Bundles the app into `outfile`, an absolute path. */
export async function bundleForSea(outfile) {
	// Bundle to ESM (supports top-level await; react-devtools-core is stubbed)
	// The API, not the CLI: cmd.exe on Windows strips the define's quotes.
	await build({
		absWorkingDir: root,
		entryPoints: ['source/Index.tsx'],
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'node22',
		minify: true,
		define: {'process.env.NODE_ENV': '"production"'},
		alias: {'react-devtools-core': './source/scripts/react-devtools-stub.js'},
		outfile,
	});

	// Patch the ESM bundle: inject a `require` shim, since esbuild's CJS shim throws
	//    without one in ESM, and point import.meta.url at the executable.
	let inner = readFileSync(outfile, 'utf8');

	const requireShim = [
		'import { createRequire as __cjsCreateRequire } from "node:module";',
		'const require = __cjsCreateRequire(process.env.__EPIQ_SEA_URL__ || "file:///");',
		'',
	].join('\n');
	inner = requireShim + inner;

	// A placeholder keeps the two replacements apart. The bootstrap always sets
	// __EPIQ_SEA_URL__.
	const PH = '__EPIQ_IMPORT_META_URL__';
	inner = inner.replace(/\bimport\.meta\.url\b/g, PH);
	// Any other import.meta becomes a stand-in, parenthesised so it never parses as
	// a block. Its `resolve` finds nothing: the binary bundles every package.
	inner = inner.replace(
		/\bimport\.meta\b/g,
		`({url:${PH},resolve(s){throw new Error('Cannot resolve '+s)}})`,
	);
	// Expand the placeholder to the actual runtime expression.
	inner = inner.replace(new RegExp(PH, 'g'), 'process.env.__EPIQ_SEA_URL__');

	writeFileSync(outfile, inner);
}
