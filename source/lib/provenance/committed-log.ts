// The event log as committed at a ref: read from git objects, never the
// working tree, so local and unpushed lines are not part of it.

import {createHash} from 'node:crypto';
import path from 'node:path';
import {execGit, readGitBlobsBatch} from '../../git/git-utils.js';
import {parseEventFileActor, parseEventText} from '../event/event-parse.js';
import {variantKey} from '../event/event-order.js';
import type {ReconstructedEvent} from '../event/event-parse.js';
import {isPendingFileName} from '../event/pending-log.js';
import {failed, isFail, Result, succeeded} from '../model/result-types.js';
import {EPIQ_DIR_NAME, EVENTS_DIR_NAME} from '../storage/paths.js';

export const EVENTS_PATH = `${EPIQ_DIR_NAME}/${EVENTS_DIR_NAME}`;

// Kept well under the batch reader's output cap and V8's string limit.
const BATCH_BYTES = 64 * 1024 * 1024;
const HISTORY_TIMEOUT_MS = 30 * 60_000;

/** One distinct line under an id: `id@hash`, the form callers name it by. */
export const variantIdOf = (entry: ReconstructedEvent): string =>
	`${entry.id[0]}@${createHash('sha1')
		.update(variantKey(entry))
		.digest('hex')
		.slice(0, 12)}`;

export const isLogFile = (filePath: string): boolean =>
	filePath.startsWith(`${EVENTS_PATH}/`) &&
	filePath.endsWith('.jsonl') &&
	!isPendingFileName(path.basename(filePath));

export const gitIn = (root: string, args: string[], input?: string) =>
	execGit({args, cwd: root, input, timeoutMs: HISTORY_TIMEOUT_MS});

export const resolveCommit = async (
	root: string,
	ref: string,
): Promise<Result<string>> => {
	const result = await gitIn(root, [
		'rev-parse',
		'--verify',
		'--end-of-options',
		`${ref}^{commit}`,
	]);
	if (isFail(result)) return failed(`Unknown ref: ${ref}`);

	return succeeded('Resolved ref', result.value.stdout.trim());
};

type LogBlob = {file: string; blob: string; size: number};

const listLogBlobs = async (
	root: string,
	commit: string,
): Promise<Result<LogBlob[]>> => {
	const listed = await gitIn(root, [
		'ls-tree',
		'-r',
		'-l',
		'-z',
		commit,
		'--',
		EVENTS_PATH,
	]);
	if (isFail(listed)) return failed(listed.message);

	const blobs: LogBlob[] = [];
	for (const record of listed.value.stdout.split('\0')) {
		const tab = record.indexOf('\t');
		if (tab < 0) continue;
		const [, type, blob, size] = record.slice(0, tab).split(/\s+/);
		const file = record.slice(tab + 1);
		if (type !== 'blob' || !blob || !isLogFile(file)) continue;
		blobs.push({file, blob, size: Number(size)});
	}

	return succeeded('Listed log files', blobs);
};

/** Each wanted log file's text at `commit`, a batch of files at a time. */
export const readLogFiles = async (
	root: string,
	commit: string,
	wanted: (file: string) => boolean,
	onFile: (file: string, text: string) => Result<unknown> | void,
): Promise<Result<true>> => {
	const listed = await listLogBlobs(root, commit);
	if (isFail(listed)) return failed(listed.message);

	let batch: LogBlob[] = [];
	let bytes = 0;
	const flush = async (): Promise<Result<true>> => {
		const read = await readGitBlobsBatch(
			batch.map(({blob}) => blob),
			root,
			Infinity,
		);
		if (isFail(read)) return failed(read.message);
		for (const {file, blob} of batch) {
			const text = read.value.get(blob);
			if (text === undefined) return failed(`Unable to read ${file}`);
			const answer = onFile(file, text);
			if (answer && isFail(answer)) return failed(answer.message);
		}
		batch = [];
		bytes = 0;
		return succeeded('Read batch', true);
	};

	for (const entry of listed.value) {
		if (!wanted(entry.file)) continue;
		if (batch.length > 0 && bytes + entry.size > BATCH_BYTES) {
			const flushed = await flush();
			if (isFail(flushed)) return flushed;
		}
		batch.push(entry);
		bytes += entry.size;
	}

	return batch.length > 0 ? flush() : succeeded('Read log files', true);
};

/** Committed event lines at `commit`, each copy kept: all, or some actors'. */
export const readCommittedEntries = async (
	root: string,
	commit: string,
	actors?: Set<string>,
): Promise<Result<ReconstructedEvent[]>> => {
	const wanted = (file: string): boolean => {
		if (!actors) return true;
		const actor = parseEventFileActor(file);
		return !isFail(actor) && actors.has(actor.value.userId);
	};
	const entries: ReconstructedEvent[] = [];
	const read = await readLogFiles(root, commit, wanted, (file, text) => {
		const parsed = parseEventText(text, path.basename(file));
		if (isFail(parsed)) return parsed;
		for (const entry of parsed.value) entries.push(entry);
		return parsed;
	});
	if (isFail(read)) return failed(read.message);

	return succeeded('Read committed log', entries);
};
