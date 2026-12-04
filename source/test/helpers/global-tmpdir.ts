import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Give the whole vitest run its own TMPDIR so every temp dir a test leaks is removed at the end.
export default function setup() {
	const dir = mkdtempSync(join(tmpdir(), 'epiq-vitest-'));
	process.env['TMPDIR'] = dir;
	process.env['TMP'] = dir;
	process.env['TEMP'] = dir;
	return () => {
		rmSync(dir, {recursive: true, force: true});
	};
}
