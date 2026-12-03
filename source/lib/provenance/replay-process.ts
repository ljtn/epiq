// Ticket replays run in a child process of this same program: a large board
// takes seconds to materialize, and the server's loop and store stay free.

import {ChildProcess, spawn} from 'node:child_process';
import {failed, Result} from '../model/result-types.js';
import type {ReplayAnswer, ReplayInput} from './ticket-replay.js';

const CHILD_FLAG = 'EPIQ_REPLAY_CHILD';

type Request = {id: number; root: string; input: ReplayInput};
type Reply = {id: number; answer: Result<ReplayAnswer>};

export const isReplayChild = (): boolean => process.env[CHILD_FLAG] === '1';

/** In the child: answers replays until the parent goes away. */
export const serveReplay = async (): Promise<void> => {
	const {replayTickets} = await import('./ticket-replay.js');

	await new Promise<void>(resolve => {
		process.on('message', async (request: Request) => {
			const answer = await replayTickets(request.root, request.input);
			process.send?.({id: request.id, answer} satisfies Reply);
		});
		process.on('disconnect', resolve);
	});
};

// This program again: its script under node, the binary itself as a SEA.
let command: (() => Promise<string[]>) | null = null;
const thisProgram = async (): Promise<string[]> => {
	const sea = await import('node:sea').catch(() => null);
	return sea?.isSea() ? [] : [...process.execArgv, process.argv[1]!];
};

/** The tests run the child from its source, not the test runner's script. */
export const setReplayChildArgs = (args: () => Promise<string[]>): void => {
	command = args;
};

// A child holds a whole board: it is retired once no pass has used it for this
// long, and the next call starts another.
const IDLE_MS = 10 * 60_000;

type Child = {
	process: ChildProcess;
	pending: Map<number, (reply: Result<ReplayAnswer>) => void>;
	idle: NodeJS.Timeout | null;
};

// The spawn itself, so two first calls at once share one child.
let child: Promise<Child> | null = null;
let nextId = 0;
let spawns = 0;

/** How many children this process has started, for the tests. */
export const replayChildSpawns = (): number => spawns;

const retire = (running: Child, message: string) => {
	if (running.idle) clearTimeout(running.idle);
	for (const settle of running.pending.values()) settle(failed(message));
	running.pending.clear();
};

const startChild = async (): Promise<Child> => {
	const args = await (command ?? thisProgram)();
	spawns++;
	const started: Child = {
		process: spawn(process.execPath, args, {
			env: {...process.env, [CHILD_FLAG]: '1'},
			stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
		}),
		pending: new Map(),
		idle: null,
	};
	const forget = (message: string) => {
		if (current === started) child = null;
		retire(started, message);
	};
	let current: Child | null = started;
	const {process: proc} = started;

	proc.on('message', ({id, answer}: Reply) => {
		started.pending.get(id)?.(answer);
		started.pending.delete(id);
		if (started.pending.size > 0) return;
		proc.channel?.unref();
		started.idle = setTimeout(() => {
			current = null;
			child = null;
			proc.kill();
		}, IDLE_MS);
		started.idle.unref();
	});
	proc.on('exit', code =>
		forget(`The replay process exited (${code ?? 'signal'})`),
	);
	proc.on('error', error =>
		forget(`The replay process failed: ${error.message}`),
	);
	// Never what keeps this process alive: only a request in flight does.
	proc.unref();
	proc.channel?.unref();
	return started;
};

export const replayInChild = async (
	root: string,
	input: ReplayInput,
): Promise<Result<ReplayAnswer>> => {
	child ??= startChild();
	const running = await child;
	const id = ++nextId;
	if (running.idle) clearTimeout(running.idle);
	running.idle = null;

	return new Promise(resolve => {
		running.pending.set(id, resolve);
		running.process.channel?.ref();
		// A child that died before its exit was handled fails the send itself.
		running.process.send({id, root, input} satisfies Request, error => {
			if (!error) return;
			running.pending.delete(id);
			resolve(failed(`The replay process is gone: ${error.message}`));
		});
	});
};

export const stopReplayChild = async (): Promise<void> => {
	const running = await child;
	child = null;
	if (running) {
		retire(running, 'The replay process was stopped');
		running.process.kill();
	}
};
