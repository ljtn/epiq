import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import setup from './helpers/global-tmpdir.js';
import {makeTempDir} from './helpers/git-repo.js';

const TEMP_KEYS = ['TMPDIR', 'TMP', 'TEMP'] as const;

describe('the run temp directory', () => {
	const saved = TEMP_KEYS.map(key => [key, process.env[key]] as const);

	afterEach(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	it('holds every temp dir a test makes', () => {
		expect(path.basename(os.tmpdir())).toMatch(/^epiq-vitest-/);
		expect(path.dirname(makeTempDir())).toBe(os.tmpdir());
	});

	it('is removed with what a test left in it', () => {
		const outer = os.tmpdir();
		const teardown = setup();
		const dir = os.tmpdir();
		const leaked = fs.mkdtempSync(path.join(dir, 'epiq-sync-'));

		expect(path.dirname(dir)).toBe(outer);
		for (const key of TEMP_KEYS) expect(process.env[key]).toBe(dir);

		teardown();

		expect(fs.existsSync(leaked)).toBe(false);
		expect(fs.existsSync(dir)).toBe(false);
	});
});
