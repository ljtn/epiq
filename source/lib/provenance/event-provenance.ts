// Which commits first carried each event line: in the commit, and in none of
// its parents. Read from git history alone, keeping nothing between calls.

import fs from 'node:fs';
import path from 'node:path';
import {
	execGitAllowFail,
	isGitTimeout,
	isOutputOverflow,
} from '../../git/git-utils.js';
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
): Map<string, {entry: ReconstructedEvent; file: string}> => {
	const removed = new Set<string>();
	for (const [filePath, diff] of files) {
		for (const entry of parseLinesOf(filePath, diff.removed)) {
			removed.add(variantKey(entry));
		}
	}

	const added = new Map<string, {entry: ReconstructedEvent; file: string}>();
	for (const [filePath, diff] of files) {
		for (const entry of parseLinesOf(filePath, diff.added)) {
			const key = variantKey(entry);
			if (!removed.has(key)) added.set(key, {entry, file: filePath});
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

// The lines `parent` holds in `file`, read once per pair.
const parentLines = (root: string) => {
	const held = new Map<string, Set<string>>();
	return async (parent: string, file: string): Promise<Result<Set<string>>> => {
		const key = `${parent}:${file}`;
		const known = held.get(key);
		if (known) return succeeded('Known parent lines', known);

		const shown = await gitIn(root, ['cat-file', '-p', key]);
		// No such file in the parent: it holds none of its lines.
		if (isFail(shown) && isGitTimeout(shown.message)) return shown;
		const lines = new Set(
			isFail(shown)
				? []
				: parseLinesOf(file, shown.value.stdout.split('\n')).map(variantKey),
		);
		held.set(key, lines);
		return succeeded('Read parent lines', lines);
	};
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

	const carried = new Map<
		string,
		{entry: ReconstructedEvent; commits: string[]}
	>();
	const seen = new Set<string>();
	const carry = (key: string, entry: ReconstructedEvent, sha: string) => {
		const held = carried.get(key);
		if (held) held.commits.push(sha);
		else carried.set(key, {entry, commits: [sha]});
		seen.add(key);
	};

	const single = listed.value.filter(({parents}) => parents.length <= 1);
	const parentOf = new Map(single.map(({sha, parents}) => [sha, parents[0]]));
	// Lines seen earlier in the walk, to be checked against the parent itself.
	const recheck: Array<{
		sha: string;
		key: string;
		entry: ReconstructedEvent;
		file: string;
	}> = [];

	const diffed = await diffCommits(root, single, (sha, files) => {
		for (const [key, {entry, file}] of addedVariants(files)) {
			if (seen.has(key) && parentOf.get(sha)) {
				recheck.push({sha, key, entry, file});
			} else carry(key, entry, sha);
		}
	});
	if (isFail(diffed)) return diffed;

	const linesOf = parentLines(root);
	for (const {sha, key, entry, file} of recheck) {
		const held = await linesOf(parentOf.get(sha)!, file);
		if (isFail(held)) return held;
		if (!held.value.has(key)) carry(key, entry, sha);
	}

	// A merge carries only what it adds against every parent.
	for (const {sha, parents} of listed.value) {
		if (parents.length <= 1) continue;
		let common: Map<string, {entry: ReconstructedEvent}> | undefined;
		for (const parent of parents) {
			const diff = await diffAgainst(root, parent, sha);
			if (isFail(diff)) return diff;
			const added = addedVariants(diff.value);
			const before: Map<string, {entry: ReconstructedEvent}> = common ?? added;
			common = new Map([...before].filter(([key]) => added.has(key)));
		}
		for (const [key, {entry}] of common ?? []) carry(key, entry, sha);
	}

	return succeeded('Traced event provenance', {
		ref: ref.value,
		since,
		carries: describe(carried),
	});
};
