import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {bundleForSea} from '../scripts/sea-bundle.mjs';
import {EPIQ_VERSION} from '../version.js';

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epiq-sea-bundle-'));
});

afterEach(() => {
	fs.rmSync(dir, {recursive: true, force: true});
});

// The binary exits 0 on a deadlocked import, so the output is the check.
it('starts from the single bundle the binary ships', async () => {
	const bundle = path.join(dir, 'epiq.mjs');
	await bundleForSea(bundle);

	const printed = execFileSync(process.execPath, [bundle, '--version'], {
		cwd: dir,
		encoding: 'utf8',
		env: {
			...process.env,
			EPIQ_GLOBAL_DIR: dir,
			__EPIQ_SEA_URL__: pathToFileURL(process.execPath).href,
		},
	});
	expect(printed.trim()).toBe(EPIQ_VERSION);
}, 60_000);
