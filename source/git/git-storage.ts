import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {readProjectId} from '../lib/project-setup/project-setup.js';
import {failed, isFail, Result, succeeded} from '../lib/model/result-types.js';
import {getGlobalConfigDir} from '../lib/storage/global-config-dir.js';
import {
	EPIQ_DIR_NAME,
	EVENTS_DIR_NAME,
	MEDIA_DIR_NAME,
} from '../lib/storage/paths.js';
import {memoizeResult} from '../lib/utils/memoize.js';
import {logger} from '../logger.js';
import {commitAndGetSha, execGit} from './git-utils.js';

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export const getRelativeEventFilePath = (fileName: string): string =>
	path.join(EPIQ_DIR_NAME, EVENTS_DIR_NAME, fileName);

export const getRelativeMediaDirPath = (): string =>
	path.join(EPIQ_DIR_NAME, MEDIA_DIR_NAME);

export const getEpiqGlobal = getGlobalConfigDir;

export const getWorktreesRoot = (): string =>
	path.join(getEpiqGlobal(), 'worktrees');

export const getStateBranchRoot = ({
	repoRoot,
}: {
	repoRoot: string;
}): Result<string> => {
	const projectIdResult = readProjectId(repoRoot);
	if (isFail(projectIdResult)) return failed(projectIdResult.message);

	return succeeded(
		'Resolved state branch root',
		stateBranchRootOfClone({repoRoot, projectId: projectIdResult.value}),
	);
};

const CLONE_SUFFIX = /-[0-9a-f]{12}$/;

/** The project id a state worktree's folder is named after. */
export const projectIdOfStateBranchRoot = (stateBranchRoot: string): string =>
	path.basename(stateBranchRoot).replace(CLONE_SUFFIX, '');

const realpath = (p: string): string | undefined => {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return undefined;
	}
};

const readGitdirFile = (dotGit: string): string | undefined => {
	try {
		const match = /^gitdir: (.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
		return match
			? path.resolve(path.dirname(dotGit), match[1]!.trim())
			: undefined;
	} catch {
		return undefined;
	}
};

// A linked worktree's git dir names the shared one in its `commondir`.
const commonDirOf = (gitDir: string): string | undefined => {
	try {
		const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8');
		return realpath(path.resolve(gitDir, common.trim()));
	} catch {
		return realpath(gitDir);
	}
};

/** The clone's shared git dir, read from files: the same for all its linked worktrees. */
export const gitCommonDir = (repoRoot: string): string | undefined => {
	const dotGit = path.join(repoRoot, '.git');
	try {
		if (fs.statSync(dotGit).isDirectory()) return realpath(dotGit);
	} catch {
		return undefined;
	}
	const gitDir = readGitdirFile(dotGit);
	return gitDir ? commonDirOf(gitDir) : undefined;
};

// Worktree folders this clone has registered, each with its entry under `<common>/worktrees/`.
const registeredWorktrees = (commonDir: string): Map<string, string> => {
	const registry = path.join(commonDir, 'worktrees');
	const roots = new Map<string, string>();
	let names: string[] = [];
	try {
		names = fs.readdirSync(registry);
	} catch {
		return roots;
	}
	for (const name of names) {
		try {
			const entry = path.join(registry, name);
			const dotGit = fs.readFileSync(path.join(entry, 'gitdir'), 'utf8').trim();
			const root = realpath(path.dirname(dotGit));
			if (root) roots.set(root, entry);
		} catch {
			// An entry without a gitdir file is git's to prune.
		}
	}
	return roots;
};

// Another clone's live worktree: its `.git` names a git dir that still exists, outside ours.
const isOtherClonesWorktree = (folder: string, commonDir: string): boolean => {
	const gitDir = readGitdirFile(path.join(folder, '.git'));
	if (!gitDir || !fs.existsSync(gitDir)) return false;
	const owner = commonDirOf(gitDir);
	return owner !== undefined && owner !== commonDir;
};

/**
 * One state worktree per clone: the clone's own if it has one, else
 * `<projectId>` unless another clone holds it, else `<projectId>-<hash of the clone>`.
 */
export const stateBranchRootOfClone = ({
	repoRoot,
	projectId,
}: {
	repoRoot: string;
	projectId: string;
}): string => {
	const plain = path.join(getWorktreesRoot(), projectId);
	const commonDir = gitCommonDir(repoRoot);
	if (!commonDir) return plain;

	// Any suffix: a moved clone hashes differently from when it made its worktree.
	const worktrees = realpath(getWorktreesRoot());
	const own = [...registeredWorktrees(commonDir).keys()]
		.filter(
			root =>
				path.dirname(root) === worktrees &&
				projectIdOfStateBranchRoot(root) === projectId &&
				!isOtherClonesWorktree(root, commonDir),
		)
		.sort((a, b) => a.length - b.length)[0];
	if (own) return path.join(getWorktreesRoot(), path.basename(own));

	if (!(fs.existsSync(plain) && isOtherClonesWorktree(plain, commonDir))) {
		return plain;
	}
	const hash = createHash('sha256').update(commonDir).digest('hex');
	return `${plain}-${hash.slice(0, 12)}`;
};

/**
 * Drops this clone's registration of a folder another clone now holds, as
 * `git worktree prune` would were the folder gone. The folder is left alone.
 */
export const forgetWorktreeHeldByAnotherClone = ({
	repoRoot,
	worktreeRoot,
}: {
	repoRoot: string;
	worktreeRoot: string;
}): Result<boolean> => {
	const commonDir = gitCommonDir(repoRoot);
	const root = realpath(worktreeRoot);
	if (!commonDir || !root || !isOtherClonesWorktree(root, commonDir)) {
		return succeeded('Worktree is not held by another clone', false);
	}
	const entry = registeredWorktrees(commonDir).get(root);
	if (!entry) return succeeded('No registration to drop', false);
	try {
		fs.rmSync(entry, {recursive: true, force: true});
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
	return succeeded('Dropped a registration another clone holds', true);
};

const getEpiqRoot = (root: string): string => path.join(root, EPIQ_DIR_NAME);

export const getEventsDir = (root: string): string =>
	path.join(getEpiqRoot(root), EVENTS_DIR_NAME);

export const getEventFilePath = ({
	root,
	fileName,
}: {
	root: string;
	fileName: string;
}): string => path.join(getEventsDir(root), fileName);

export const ensureDir = (dirPath: string): Result<void> => {
	try {
		fs.mkdirSync(dirPath, {recursive: true});
		return succeeded('Ensured directory', undefined);
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
};

export const ensureWorktreesDir = (): Result<boolean> => {
	const home = getEpiqGlobal();
	const worktrees = getWorktreesRoot();
	// Read before creating: callers use this to mean "bootstrap changed
	// something", and a plain `true` makes every sync look like a first one.
	const created = !fs.existsSync(home) || !fs.existsSync(worktrees);

	const homeResult = ensureDir(home);
	if (isFail(homeResult)) {
		return failed('Ensure epiq home failed.\n' + homeResult.message);
	}

	const worktreesResult = ensureDir(worktrees);
	if (isFail(worktreesResult)) {
		return failed('Ensure worktrees dir failed.\n' + worktreesResult.message);
	}

	return succeeded('Ensured epiq storage', created);
};

export const removePath = (targetPath: string): void => {
	if (!fs.existsSync(targetPath)) return;

	logger.debug('[sync] remove path', targetPath);
	fs.rmSync(targetPath, {recursive: true, force: true});
};
export const listEventFiles = (root: string): Result<string[]> => {
	const eventsDir = getEventsDir(root);

	if (!fs.existsSync(eventsDir)) return succeeded('Events dir missing', []);

	const files = fs
		.readdirSync(eventsDir, {withFileTypes: true})
		.filter(entry => entry.isFile())
		.map(entry => entry.name)
		.filter(name => name.endsWith('.jsonl'))
		.sort();

	return succeeded('Listed event files', files);
};
// Union merge is safe since line order is not load-bearing. Kept under `.epiq/`,
// since `ensureStateBranchIsStorageOnly` removes anything else at the root.
const EVENT_LOG_ATTRIBUTES = '*.jsonl merge=union\n';

// Pending logs must stay untracked, or git resets them; ignored so `git add -A` can't commit one.
const EVENT_LOG_IGNORES = '*~pending*.jsonl\n';

export const getRelativeEventAttributesPath = (): string =>
	path.join(EPIQ_DIR_NAME, EVENTS_DIR_NAME, '.gitattributes');

export const getRelativeEventIgnorePath = (): string =>
	path.join(EPIQ_DIR_NAME, EVENTS_DIR_NAME, '.gitignore');

const writeIfDifferent = (filePath: string, content: string): void => {
	try {
		if (fs.readFileSync(filePath, 'utf8') !== content) {
			fs.writeFileSync(filePath, content);
		}
	} catch {
		fs.writeFileSync(filePath, content);
	}
};

export const ensureStateBranchLayout = (
	repoRoot: string,
	stateBranchRoot: string,
): Result<void> => {
	for (const dir of [getEventsDir(repoRoot), getEventsDir(stateBranchRoot)]) {
		const result = ensureDir(dir);
		if (isFail(result)) return failed(result.message);
	}

	writeIfDifferent(
		path.join(stateBranchRoot, getRelativeEventAttributesPath()),
		EVENT_LOG_ATTRIBUTES,
	);

	writeIfDifferent(
		path.join(stateBranchRoot, getRelativeEventIgnorePath()),
		EVENT_LOG_IGNORES,
	);

	return succeeded('Ensured state branch', undefined);
};

/** Makes sure the state branch only contains the .epiq folder. */
export const ensureStateBranchIsStorageOnly = async (
	stateBranchRoot: string,
): Promise<Result<boolean>> => {
	const remoteFiles = await execGit({
		args: ['ls-tree', '--name-only', 'HEAD'],
		cwd: stateBranchRoot,
	});

	if (isFail(remoteFiles))
		return failed(
			'ensure state branch is storage only failed\n' + remoteFiles.message,
		);

	const topLevelFiles = remoteFiles.value.stdout
		.trim()
		.split('\n')
		.filter(Boolean);
	const disallowedFiles = topLevelFiles.filter(file => file !== EPIQ_DIR_NAME);

	if (disallowedFiles.length === 0) {
		return succeeded('State branch is storage-only', false);
	}

	const removeResult = await execGit({
		args: ['rm', '-r', '--ignore-unmatch', '--', ...disallowedFiles],
		cwd: stateBranchRoot,
	});

	if (isFail(removeResult)) {
		return failed(`Failed to clean storage branch\n${removeResult.message}`);
	}

	// Only the removed paths: anything else staged would skip `assertLogOnlyGrew`.
	const commitResult = await commitAndGetSha({
		cwd: stateBranchRoot,
		message: '[epiq:repair-storage-branch]',
		pathspec: disallowedFiles,
	});

	if (isFail(commitResult)) return failed(commitResult.message);

	return succeeded('Cleaned storage branch', true);
};

export const getRepoRootDir = memoizeResult(
	async (cwd = process.cwd()): Promise<Result<string>> => {
		const result = await execGit({
			args: ['rev-parse', '--show-toplevel'],
			cwd,
		});

		if (isFail(result)) return failed('Not inside a Git repository');

		return succeeded('Resolved repo root', result.value.stdout.trim());
	},
	cwd => path.resolve(cwd),
);
export const getGitDir = memoizeResult(
	async (repoRoot: string): Promise<Result<string>> => {
		const result = await execGit({
			args: ['rev-parse', '--git-dir'],
			cwd: repoRoot,
		});

		if (isFail(result)) return failed(result.message);

		const gitDir = result.value.stdout.trim();
		const resolved = path.isAbsolute(gitDir)
			? gitDir
			: path.join(repoRoot, gitDir);

		return succeeded('Resolved git dir', resolved);
	},
	(repoRoot: string) => path.resolve(repoRoot),
);
