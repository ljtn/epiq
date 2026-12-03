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

let child: ChildProcess | null = null;
let nextId = 0;
const pending = new Map<number, (reply: Result<ReplayAnswer>) => void>();

const failAll = (message: string) => {
	for (const settle of pending.values()) settle(failed(message));
	pending.clear();
};

const replayChild = async (): Promise<ChildProcess> => {
	if (child) return child;

	const started = spawn(process.execPath, await (command ?? thisProgram)(), {
		env: {...process.env, [CHILD_FLAG]: '1'},
		stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
	});
	started.on('message', ({id, answer}: Reply) => {
		pending.get(id)?.(answer);
		pending.delete(id);
		if (pending.size === 0) started.channel?.unref();
	});
	started.on('exit', code => {
		if (child === started) child = null;
		failAll(`The replay process exited (${code ?? 'signal'})`);
	});
	started.on('error', error => {
		if (child === started) child = null;
		failAll(`The replay process failed: ${error.message}`);
	});
	// Never what keeps this process alive: only a request in flight does.
	started.unref();
	started.channel?.unref();
	child = started;
	return started;
};

export const replayInChild = async (
	root: string,
	input: ReplayInput,
): Promise<Result<ReplayAnswer>> => {
	const running = await replayChild();
	const id = ++nextId;

	return new Promise(resolve => {
		pending.set(id, resolve);
		running.channel?.ref();
		running.send({id, root, input} satisfies Request);
	});
};

export const stopReplayChild = (): void => {
	child?.kill();
	child = null;
};
