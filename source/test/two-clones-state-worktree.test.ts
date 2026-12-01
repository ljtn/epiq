import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	getStateBranchRoot,
	getWorktreesRoot,
	projectIdOfStateBranchRoot,
} from '../git/git-storage.js';
import {execGit} from '../git/git-utils.js';
import {isProjectIdDrift} from '../git/git.js';
import {syncEpiqWithRemote} from '../git/sync.js';
import {toPendingFileName} from '../lib/event/pending-log.js';
import {ulid} from '../lib/event/ulid.js';
import {isFail} from '../lib/model/result-types.js';
import {readProjectId} from '../lib/project-setup/project-setup.js';
import {
	cloneRepo,
	eventLine,
	getEventsFile,
	makeTempDir,
	setupRepo,
	useTempHome,
	writeFile,
} from './helpers/git-repo.js';

useTempHome();

const git = async (cwd: string, args: string[]): Promise<string> => {
	const result = await execGit({cwd, args});
	if (isFail(result)) throw new Error(result.message);
	return result.value.stdout.trim();
};

const open = async (cwd: string, ownEventFileName: string) => {
	const result = await syncEpiqWithRemote({cwd, ownEventFileName});
	if (isFail(result)) throw new Error(result.message);
	return result.value.stateBranchRoot;
};

const projectIdOf = (repoRoot: string): string => {
	const id = readProjectId(repoRoot);
	if (isFail(id)) throw new Error(id.message);
	return id.value;
};

const twoClones = async () => {
	const {remoteRoot, repoRoot: first} = await setupRepo();
	const second = makeTempDir();
	await cloneRepo({remoteRoot, cloneRoot: second});
	return {
		first,
		second,
		plain: path.join(getWorktreesRoot(), projectIdOf(first)),
	};
};

const real = (p: string) => fs.realpathSync(p);

// An event no sync has published: a pending line git cannot see.
const writePending = (
	stateBranchRoot: string,
	fileName: string,
	id: string,
) => {
	const file = getEventsFile({
		root: stateBranchRoot,
		fileName: toPendingFileName(fileName),
	});
	writeFile(file, eventLine(id));
	return file;
};

describe('two clones of one board on one machine', () => {
	it('each get their own state worktree, and see each other through the remote', async () => {
		const {first, second, plain} = await twoClones();

		const firstRoot = await open(first, 'u1.alice.jsonl');
		const secondRoot = await open(second, 'u2.bob.jsonl');

		expect(firstRoot).toBe(plain);
		expect(secondRoot).not.toBe(firstRoot);
		expect(projectIdOfStateBranchRoot(secondRoot)).toBe(projectIdOf(first));

		const id = '01H00000000000000000000001';
		writeFile(
			getEventsFile({root: firstRoot, fileName: 'u1.alice.jsonl'}),
			eventLine(id),
		);
		await open(first, 'u1.alice.jsonl');
		await open(second, 'u2.bob.jsonl');

		const seen = fs.readFileSync(
			getEventsFile({root: secondRoot, fileName: 'u1.alice.jsonl'}),
			'utf8',
		);
		expect(seen).toContain(id);
	});

	it('gives the plain name to whichever clone opens first', async () => {
		const {first, second, plain} = await twoClones();

		expect(await open(second, 'u2.bob.jsonl')).toBe(plain);
		expect(await open(first, 'u1.alice.jsonl')).not.toBe(plain);
		expect(await open(second, 'u2.bob.jsonl')).toBe(plain);
	});

	it('keeps a single clone at the plain name', async () => {
		const {repoRoot} = await setupRepo();

		expect(await open(repoRoot, 'u1.alice.jsonl')).toBe(
			path.join(getWorktreesRoot(), projectIdOf(repoRoot)),
		);
	});

	it('keeps a suffixed worktree, and its pending events, after the plain one is gone', async () => {
		const {first, second, plain} = await twoClones();
		await open(first, 'u1.alice.jsonl');
		const secondRoot = await open(second, 'u2.bob.jsonl');
		const pending = writePending(
			secondRoot,
			'u2.bob.jsonl',
			'01H00000000000000000000002',
		);

		await git(first, ['worktree', 'remove', '--force', plain]);
		expect(fs.existsSync(plain)).toBe(false);

		const resolved = getStateBranchRoot({repoRoot: second});
		if (isFail(resolved)) throw new Error(resolved.message);
		expect(resolved.value).toBe(secondRoot);
		expect(await open(second, 'u2.bob.jsonl')).toBe(secondRoot);
		expect(
			fs.existsSync(pending)
				? fs.readFileSync(pending, 'utf8')
				: fs.readFileSync(
						getEventsFile({root: secondRoot, fileName: 'u2.bob.jsonl'}),
						'utf8',
				  ),
		).toContain('01H00000000000000000000002');
	});

	it('keeps a moved clone at its worktree, with its pending events', async () => {
		const {repoRoot} = await setupRepo();
		const root = await open(repoRoot, 'u1.alice.jsonl');
		const pending = writePending(
			root,
			'u1.alice.jsonl',
			'01H00000000000000000000003',
		);

		const moved = path.join(makeTempDir(), 'moved');
		fs.renameSync(repoRoot, moved);

		const resolved = getStateBranchRoot({repoRoot: moved});
		if (isFail(resolved)) throw new Error(resolved.message);
		expect(resolved.value).toBe(root);
		expect(fs.readFileSync(pending, 'utf8')).toContain(
			'01H00000000000000000000003',
		);
	});

	it('keeps a moved second clone at its suffixed worktree, with its pending events', async () => {
		const {first, second} = await twoClones();
		await open(first, 'u1.alice.jsonl');
		const secondRoot = await open(second, 'u2.bob.jsonl');
		const pending = writePending(
			secondRoot,
			'u2.bob.jsonl',
			'01H00000000000000000000004',
		);

		const moved = path.join(makeTempDir(), 'moved');
		fs.renameSync(second, moved);
		await git(moved, ['worktree', 'repair']);

		expect(await open(moved, 'u2.bob.jsonl')).toBe(secondRoot);
		expect(
			fs.existsSync(pending)
				? fs.readFileSync(pending, 'utf8')
				: fs.readFileSync(
						getEventsFile({root: secondRoot, fileName: 'u2.bob.jsonl'}),
						'utf8',
				  ),
		).toContain('01H00000000000000000000004');
	});

	it('leaves another clone the folder it recreated after ours was deleted by hand', async () => {
		const {first, second, plain} = await twoClones();
		await open(first, 'u1.alice.jsonl');
		fs.rmSync(plain, {recursive: true, force: true});

		expect(await open(second, 'u2.bob.jsonl')).toBe(plain);
		const pending = writePending(
			plain,
			'u2.bob.jsonl',
			'01H00000000000000000000005',
		);

		const firstRoot = await open(first, 'u1.alice.jsonl');
		expect(firstRoot).not.toBe(plain);
		expect(fs.readFileSync(pending, 'utf8')).toContain(
			'01H00000000000000000000005',
		);
		expect(await open(second, 'u2.bob.jsonl')).toBe(plain);
		expect(
			await git(plain, [
				'rev-parse',
				'--path-format=absolute',
				'--git-common-dir',
			]),
		).toBe(real(path.join(second, '.git')));
	});

	it('resolves a linked worktree of a clone to that clone’s state worktree', async () => {
		const {first, second} = await twoClones();
		await open(first, 'u1.alice.jsonl');
		const secondRoot = await open(second, 'u2.bob.jsonl');

		const linked = path.join(makeTempDir(), 'linked');
		await git(second, ['worktree', 'add', '-q', '-b', 'feature', linked]);

		const resolved = getStateBranchRoot({repoRoot: linked});
		if (isFail(resolved)) throw new Error(resolved.message);
		expect(real(resolved.value)).toBe(real(secondRoot));
	});
});

describe('a state worktree folder name', () => {
	it('splits into the project id, since a ULID has no dash', () => {
		const id = ulid();
		expect(id).not.toContain('-');
		expect(projectIdOfStateBranchRoot(`/w/${id}`)).toBe(id);
		expect(projectIdOfStateBranchRoot(`/w/${id}-0123456789ab`)).toBe(id);
	});

	it('is drift only when the project ids differ', () => {
		const worktrees = getWorktreesRoot();
		fs.mkdirSync(worktrees, {recursive: true});
		const [a, b] = [ulid(), ulid()];
		const at = (name: string) => path.join(real(worktrees), name);

		expect(isProjectIdDrift(at(a), at(`${a}-0123456789ab`))).toBe(false);
		expect(isProjectIdDrift(at(a), at(`${b}-0123456789ab`))).toBe(true);
		expect(isProjectIdDrift(at(a), at(b))).toBe(true);
	});
});
