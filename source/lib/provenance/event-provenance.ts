// Which commits first carried each event line: in the commit, and in none of
// its parents. Read from git history alone, keeping nothing between calls.

import fs from 'node:fs';
import path from 'node:path';
import {execGitAllowFail, isOutputOverflow} from '../../git/git-utils.js';
import {variantKey} from '../event/event-order.js';
import {
	ENVELOPE_KEYS,
	parseEventText,
	type ReconstructedEvent,
} from '../event/event-parse.js';
import {failed, isFail, Result, succeeded} from '../model/result-types.js';
import {
	EVENTS_PATH,
	gitIn,
	isLogFile,
	readCommittedEntries,
	resolveCommit,
	variantIdOf,
} from './committed-log.js';

export type EventCarry = {
	// `id@hash`: one distinct line under the id.
	event: string;
	// From the log file the line is in, never its payload.
	actor: string;
	action: string | null;
	// The nodes its payload names: its target, issue and parent.
	nodes: string[];
	commits: string[];
};

export type EventProvenance = {
	ref: string;
	since: string | null;
	carries: EventCarry[];
};

export const SINCE_NOT_ANCESTOR = 'since is not an ancestor of ref';
export const SHALLOW_HISTORY =
	'history is shallow here: a cut-off commit would pass for the first carrier of every line before it';

const COMMITS_PER_LOG = 500;

type Commit = {sha: string; parents: string[]};

// Lines a commit's diff adds and removes, by file, before parsing.
type FileDiff = {added: string[]; removed: string[]};

const listCommits = async (
	root: string,
	ref: string,
	since: string | null,
): Promise<Result<Commit[]>> => {
	const listed = await gitIn(root, [
		'rev-list',
		'--reverse',
		'--topo-order',
		'--parents',
		ref,
		...(since ? [`^${since}`] : []),
	]);
	if (isFail(listed)) return failed(listed.message);

	return succeeded(
		'Listed commits',
		listed.value.stdout
			.split('\n')
			.filter(Boolean)
			.map(line => {
				const [sha, ...parents] = line.split(' ');
				return {sha: sha!, parents};
			}),
	);
};

// Unquoted paths, so a file name is read as written.
const QUOTE_OFF = ['-c', 'core.quotePath=false'];

const DIFF_ARGS = [
	'-p',
	// A NUL byte or a `-diff` attribute would otherwise hide a file's lines.
	'--text',
	'-U0',
	'--no-renames',
	'--no-ext-diff',
	'--no-textconv',
	'--no-color',
];

// `diff --git` output into added and removed lines per log file.
const parseDiff = (
	text: string,
	onCommit: (sha: string | null, files: Map<string, FileDiff>) => void,
): void => {
	let sha: string | null = null;
	let files = new Map<string, FileDiff>();
	let file: FileDiff | null = null;
	let inHeader = false;

	for (const line of text.split('\n')) {
		if (line.startsWith('\x01')) {
			if (sha !== null) onCommit(sha, files);
			sha = line.slice(1).trim();
			files = new Map();
			file = null;
			continue;
		}
		if (line.startsWith('diff --git ')) {
			inHeader = true;
			file = null;
			continue;
		}
		if (inHeader) {
			if (line.startsWith('+++ ')) {
				const name = line.slice(4);
				const filePath = name.startsWith('b/') ? name.slice(2) : null;
				if (filePath && isLogFile(filePath)) {
					file = files.get(filePath) ?? {added: [], removed: []};
					files.set(filePath, file);
				}
			} else if (line.startsWith('--- ') && line.slice(4) !== '/dev/null') {
				const name = line.slice(4);
				const filePath = name.startsWith('a/') ? name.slice(2) : null;
				// A deleted file has no `b/` side: its lines are only removed.
				if (filePath && isLogFile(filePath)) {
					file = files.get(filePath) ?? {added: [], removed: []};
					files.set(filePath, file);
				}
			} else if (line.startsWith('@@')) inHeader = false;
			continue;
		}
		if (!file) continue;
		if (line.startsWith('+')) file.added.push(line.slice(1));
		else if (line.startsWith('-')) file.removed.push(line.slice(1));
	}

	if (sha !== null) onCommit(sha, files);
};

const parseLinesOf = (
	filePath: string,
	lines: string[],
): ReconstructedEvent[] => {
	if (lines.length === 0) return [];
	const parsed = parseEventText(lines.join('\n'), path.basename(filePath));
	return isFail(parsed) ? [] : parsed.value;
};

// The lines `files` adds that it does not also remove: a reorder shows an
// existing line as both.
const addedVariants = (
	files: Map<string, FileDiff>,
): Map<string, ReconstructedEvent> => {
	const removed = new Set<string>();
	for (const [filePath, diff] of files) {
		for (const entry of parseLinesOf(filePath, diff.removed)) {
			removed.add(variantKey(entry));
		}
	}

	const added = new Map<string, ReconstructedEvent>();
	for (const [filePath, diff] of files) {
		for (const entry of parseLinesOf(filePath, diff.added)) {
			const key = variantKey(entry);
			if (!removed.has(key)) added.set(key, entry);
		}
	}
	return added;
};

const logBatch = async (
	root: string,
	batch: Commit[],
	onCommit: (sha: string, files: Map<string, FileDiff>) => void,
): Promise<Result<true>> => {
	const logged = await gitIn(
		root,
		[
			...QUOTE_OFF,
			'log',
			'--stdin',
			'--no-walk=unsorted',
			'--format=%x01%H',
			...DIFF_ARGS,
			'--',
			EVENTS_PATH,
		],
		batch.map(({sha}) => sha).join('\n') + '\n',
	);
	// Past the output cap: halve the batch, as one huge commit may fill it.
	if (isFail(logged)) {
		if (!isOutputOverflow(logged.message) || batch.length === 1) {
			return failed(logged.message);
		}
		const half = Math.ceil(batch.length / 2);
		const first = await logBatch(root, batch.slice(0, half), onCommit);
		return isFail(first) ? first : logBatch(root, batch.slice(half), onCommit);
	}
	parseDiff(logged.value.stdout, (sha, files) => {
		if (sha) onCommit(sha, files);
	});
	return succeeded('Diffed batch', true);
};

const diffCommits = async (
	root: string,
	commits: Commit[],
	onCommit: (sha: string, files: Map<string, FileDiff>) => void,
): Promise<Result<true>> => {
	for (let at = 0; at < commits.length; at += COMMITS_PER_LOG) {
		const done = await logBatch(
			root,
			commits.slice(at, at + COMMITS_PER_LOG),
			onCommit,
		);
		if (isFail(done)) return done;
	}

	return succeeded('Diffed commits', true);
};

// Commits whose parents a shallow clone cut off: never a first carrier.
const cutOffCommits = async (root: string): Promise<Result<Set<string>>> => {
	const shallow = await gitIn(root, ['rev-parse', '--is-shallow-repository']);
	if (isFail(shallow)) return shallow;
	if (shallow.value.stdout.trim() !== 'true') {
		return succeeded('Not shallow', new Set());
	}

	const file = await gitIn(root, ['rev-parse', '--git-path', 'shallow']);
	if (isFail(file)) return file;
	try {
		const listed = fs.readFileSync(
			path.resolve(root, file.value.stdout.trim()),
			'utf8',
		);
		return succeeded('Read shallow file', new Set(listed.split(/\s+/)));
	} catch (error) {
		return failed(
			`Unable to read the shallow file: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
};

const diffAgainst = async (
	root: string,
	parent: string,
	commit: string,
): Promise<Result<Map<string, FileDiff>>> => {
	const diffed = await gitIn(root, [
		...QUOTE_OFF,
		'diff',
		...DIFF_ARGS,
		parent,
		commit,
		'--',
		EVENTS_PATH,
	]);
	if (isFail(diffed)) return failed(diffed.message);

	let files = new Map<string, FileDiff>();
	parseDiff(`\x01${commit}\n${diffed.value.stdout}`, (_, parsed) => {
		files = parsed;
	});
	return succeeded('Diffed against parent', files);
};

// What a merge adds against every one of its parents.
const addedByMerge = async (
	root: string,
	{sha, parents}: Commit,
): Promise<Result<Map<string, ReconstructedEvent>>> => {
	let common: Map<string, ReconstructedEvent> | null = null;
	for (const parent of parents) {
		const diff = await diffAgainst(root, parent, sha);
		if (isFail(diff)) return diff;
		const added = addedVariants(diff.value);
		const before: Map<string, ReconstructedEvent> = common ?? added;
		common = new Map([...before].filter(([key]) => added.has(key)));
	}
	return succeeded('Diffed merge', common ?? new Map());
};

// Every line of these actors that any of `commits` holds.
const linesHeld = async (
	root: string,
	commits: Iterable<string>,
	actors: Set<string>,
): Promise<Result<Set<string>>> => {
	const lines = new Set<string>();
	if (actors.size === 0) return succeeded('No actors to read', lines);

	for (const commit of commits) {
		const read = await readCommittedEntries(root, commit, actors);
		if (isFail(read)) return failed(read.message);
		for (const entry of read.value) lines.add(variantKey(entry));
	}
	return succeeded('Read held lines', lines);
};

// The nodes a line names, read off its payload: no board state needed.
const NODE_KEYS = ['id', 'issue', 'parent'] as const;
const namedNodes = (payload: unknown): string[] => {
	if (typeof payload !== 'object' || payload === null) return [];
	const named = NODE_KEYS.map(key => (payload as Record<string, unknown>)[key]);
	return [
		...new Set(
			named.filter((id): id is string => typeof id === 'string' && id !== ''),
		),
	];
};

const describe = (
	carried: Map<string, {entry: ReconstructedEvent; commits: string[]}>,
): EventCarry[] => {
	return [...carried.values()].map(({entry, commits}) => {
		const actions = Object.keys(entry).filter(key => !ENVELOPE_KEYS.has(key));
		return {
			event: variantIdOf(entry),
			actor: entry.userId,
			action: actions.length === 1 ? actions[0]! : null,
			nodes:
				actions.length === 1
					? namedNodes((entry as Record<string, unknown>)[actions[0]!])
					: [],
			commits,
		};
	});
};

export const eventProvenance = async (
	root: string,
	input: {ref: string; since?: string | null},
): Promise<Result<EventProvenance>> => {
	const ref = await resolveCommit(root, input.ref);
	if (isFail(ref)) return ref;

	let since: string | null = null;
	if (input.since) {
		const resolved = await resolveCommit(root, input.since);
		if (isFail(resolved)) return resolved;
		since = resolved.value;
		// Only exit 1 means "not an ancestor": anything else is its own failure.
		const ancestor = await execGitAllowFail({
			args: ['merge-base', '--is-ancestor', since, ref.value],
			cwd: root,
		});
		if (ancestor.exitCode === 1) return failed(SINCE_NOT_ANCESTOR);
		if (ancestor.exitCode !== 0) {
			return failed(ancestor.stderr.trim() || 'git merge-base failed');
		}
	}

	const listed = await listCommits(root, ref.value, since);
	if (isFail(listed)) return listed;

	const cutOff = await cutOffCommits(root);
	if (isFail(cutOff)) return cutOff;
	if (listed.value.some(({sha}) => cutOff.value.has(sha))) {
		return failed(SHALLOW_HISTORY);
	}

	// The lines each commit's diff adds: a second copy of a line counts too.
	const addedBy = new Map<string, Map<string, ReconstructedEvent>>();
	const single = listed.value.filter(({parents}) => parents.length <= 1);
	const diffed = await diffCommits(root, single, (sha, files) => {
		addedBy.set(sha, addedVariants(files));
	});
	if (isFail(diffed)) return diffed;

	for (const commit of listed.value) {
		if (commit.parents.length <= 1) continue;
		const added = await addedByMerge(root, commit);
		if (isFail(added)) return added;
		addedBy.set(commit.sha, added.value);
	}

	// Starts as what the walk's outside parents hold, so a line not in `seen`
	// is in no parent, and only the others need their parents read.
	const walked = new Set(listed.value.map(({sha}) => sha));
	const outside = new Set(
		listed.value.flatMap(({parents}) => parents.filter(p => !walked.has(p))),
	);
	const actors = new Set(
		[...addedBy.values()].flatMap(added =>
			[...added.values()].map(({userId}) => userId),
		),
	);
	const before = await linesHeld(root, outside, actors);
	if (isFail(before)) return before;
	const seen = before.value;

	const carried = new Map<
		string,
		{entry: ReconstructedEvent; commits: string[]}
	>();
	for (const {sha, parents} of listed.value) {
		const added = [...(addedBy.get(sha) ?? [])];
		const copied = added.filter(([key]) => seen.has(key));
		const held = await linesHeld(
			root,
			parents,
			new Set(copied.map(([, {userId}]) => userId)),
		);
		if (isFail(held)) return held;

		for (const [key, entry] of added) {
			if (held.value.has(key)) continue;
			const known = carried.get(key);
			if (known) known.commits.push(sha);
			else carried.set(key, {entry, commits: [sha]});
			seen.add(key);
		}
	}

	return succeeded('Traced event provenance', {
		ref: ref.value,
		since,
		carries: describe(carried),
	});
};
