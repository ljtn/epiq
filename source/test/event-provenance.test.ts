import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {MAX_BLOB_BYTES} from '../git/git-utils.js';
import {isFail, type Result} from '../lib/model/result-types.js';
import {variantIdOf} from '../lib/provenance/committed-log.js';
import {
	eventProvenance,
	SHALLOW_HISTORY,
	SINCE_NOT_ANCESTOR,
	type EventCarry,
} from '../lib/provenance/event-provenance.js';
import {
	replayChildSpawns,
	replayInChild,
	setReplayChildArgs,
	stopReplayChild,
} from '../lib/provenance/replay-process.js';
import {replayTickets} from '../lib/provenance/ticket-replay.js';
import {stateGeneration} from '../lib/state/state.js';
import type {ReconstructedEvent} from '../lib/event/event-parse.js';

const HUMAN = '01JZAAAAAAAAAAAAAAAAAAAAA1';
const AGENT = '01JZAAAAAAAAAAAAAAAAAAAAA2';

const id = (n: number) => `01JZ${String(n).padStart(22, '0')}`;
const WORKSPACE = id(901);
const BOARD = id(902);
const TODO = id(903);
const READY = id(904);
const TICKET = id(905);

type Line = {
	id: string;
	parent: string | null;
	action: string;
	payload: object;
};

const text = ({id: eventId, parent, action, payload}: Line) =>
	JSON.stringify({v: 1, id: [eventId, parent], [action]: payload});

let root: string;

const git = (...args: string[]) =>
	execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();

const logOf = (actor: string) =>
	path.join(root, '.epiq', 'events', `${actor.toLowerCase()}.jsonl`);

const append = (actor: string, ...lines: Line[]) => {
	fs.mkdirSync(path.dirname(logOf(actor)), {recursive: true});
	fs.appendFileSync(
		logOf(actor),
		lines.map(line => text(line) + '\n').join(''),
	);
};

const commit = (message: string): string => {
	git('add', '-A');
	git('commit', '-q', '--allow-empty', '-m', message);
	return git('rev-parse', 'HEAD');
};

const value = <T>(result: Result<T>): T => {
	if (isFail(result)) throw new Error(result.message);
	return result.value;
};

const variantOf = (actor: string, line: Line) =>
	variantIdOf({
		...(JSON.parse(text(line)) as object),
		userId: actor,
		userName: 'unknown',
	} as ReconstructedEvent);

const carriesOf = (carries: EventCarry[], line: Line) =>
	carries.filter(carry => carry.event.startsWith(`${line.id}@`));

// A board with two lanes, a ticket an agent created, and a human's move.
const genesis: Line = {
	id: id(1),
	parent: null,
	action: 'init.workspace',
	payload: {id: WORKSPACE, name: 'W', rank: 'a0'},
};
const board: Line = {
	id: id(2),
	parent: id(1),
	action: 'add.board',
	payload: {id: BOARD, name: 'B', parent: WORKSPACE, rank: 'a0'},
};
const todo: Line = {
	id: id(3),
	parent: id(2),
	action: 'add.swimlane',
	payload: {id: TODO, name: 'Todo', parent: BOARD, rank: 'a0'},
};
const ready: Line = {
	id: id(4),
	parent: id(3),
	action: 'add.swimlane',
	payload: {id: READY, name: 'Ready', parent: BOARD, rank: 'a1'},
};
const created: Line = {
	id: id(5),
	parent: id(4),
	action: 'add.issue',
	payload: {id: TICKET, name: 'Do it', parent: TODO, rank: 'a0'},
};
const moved: Line = {
	id: id(6),
	parent: id(5),
	action: 'move.node',
	payload: {id: TICKET, parent: READY, rank: 'a0'},
};

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'epiq-provenance-'));
	git('init', '-q', '-b', 'main');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'Test');
	git('config', 'commit.gpgsign', 'false');
});

afterEach(() => {
	fs.rmSync(root, {recursive: true, force: true});
});

describe('event provenance', () => {
	it('names the commit that first carried each line, and its actor', async () => {
		append(HUMAN, genesis, board, todo, ready);
		const first = commit('structure');
		append(AGENT, created);
		const second = commit('agent');

		const {carries, ref} = value(await eventProvenance(root, {ref: 'main'}));

		expect(ref).toBe(second);
		expect(carriesOf(carries, board)).toEqual([
			{
				event: variantOf(HUMAN, board),
				actor: HUMAN,
				action: 'add.board',
				nodes: [BOARD, WORKSPACE],
				commits: [first],
			},
		]);
		expect(carriesOf(carries, created)[0]).toMatchObject({
			actor: AGENT,
			commits: [second],
		});
	});

	it('walks only the commits after since, and refuses one off the path', async () => {
		append(HUMAN, genesis);
		const first = commit('genesis');
		append(HUMAN, board);
		commit('board');

		const {carries} = value(
			await eventProvenance(root, {ref: 'main', since: first}),
		);
		expect(carries.map(({event}) => event)).toEqual([variantOf(HUMAN, board)]);

		git('checkout', '-q', '-b', 'side', first);
		append(HUMAN, todo);
		const side = commit('side');
		git('checkout', '-q', 'main');

		const refused = await eventProvenance(root, {ref: 'main', since: side});
		expect(isFail(refused) && refused.message).toBe(SINCE_NOT_ANCESTOR);
	});

	it('does not count a reordered line or a union merge as a carrier', async () => {
		append(HUMAN, genesis, board);
		const base = commit('base');

		// A reorder: the same lines, the other way round.
		fs.writeFileSync(
			logOf(HUMAN),
			[board, genesis].map(text).join('\n') + '\n',
		);
		commit('reorder');

		git('checkout', '-q', '-b', 'side', base);
		append(AGENT, created);
		const side = commit('side');
		git('checkout', '-q', 'main');
		git('merge', '-q', '--no-ff', '-m', 'merge', 'side');

		const {carries} = value(await eventProvenance(root, {ref: 'main'}));
		expect(carriesOf(carries, genesis)[0]!.commits).toEqual([base]);
		expect(carriesOf(carries, created)[0]!.commits).toEqual([side]);
	});

	it('refuses a shallow clone, whose cut-off commit would carry every line', async () => {
		append(HUMAN, genesis);
		commit('genesis');
		append(HUMAN, board);
		commit('board');
		const shallow = fs.mkdtempSync(path.join(os.tmpdir(), 'epiq-shallow-'));
		try {
			execFileSync('git', [
				'clone',
				'-q',
				'--depth',
				'1',
				`file://${root}`,
				shallow,
			]);
			const refused = await eventProvenance(shallow, {ref: 'HEAD'});
			expect(isFail(refused) && refused.message).toBe(SHALLOW_HISTORY);
		} finally {
			fs.rmSync(shallow, {recursive: true, force: true});
		}
	});

	it('lists every first carrier of a line dropped and restored', async () => {
		append(HUMAN, genesis, board);
		const first = commit('both');
		fs.writeFileSync(logOf(HUMAN), text(genesis) + '\n');
		commit('dropped');
		append(HUMAN, board);
		const restored = commit('restored');

		const {carries} = value(await eventProvenance(root, {ref: 'main'}));
		expect(carriesOf(carries, board)[0]!.commits).toEqual([first, restored]);
	});

	it('does not count a second copy of a line from before since as a carrier', async () => {
		append(HUMAN, genesis, board);
		const base = commit('base');
		append(HUMAN, todo, board);
		const copied = commit('copied');

		const {carries} = value(
			await eventProvenance(root, {ref: 'main', since: base}),
		);
		expect(carries.map(({event, commits}) => [event, commits])).toEqual([
			[variantOf(HUMAN, todo), [copied]],
		]);
	});

	it('does not count a union merge that doubles a line as its carrier', async () => {
		fs.writeFileSync(
			path.join(root, '.gitattributes'),
			'*.jsonl merge=union\n',
		);
		append(HUMAN, genesis);
		const base = commit('base');
		git('checkout', '-q', '-b', 'side');
		append(HUMAN, board, todo);
		const side = commit('side');
		git('checkout', '-q', 'main');
		append(HUMAN, ready, board, created);
		const mainline = commit('mainline');
		git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
		const copies = fs
			.readFileSync(logOf(HUMAN), 'utf8')
			.split('\n')
			.filter(line => line === text(board));
		expect(copies).toHaveLength(2);

		for (const since of [undefined, base]) {
			const {carries} = value(
				await eventProvenance(root, {ref: 'main', since}),
			);
			expect(carriesOf(carries, board)[0]!.commits.sort()).toEqual(
				[mainline, side].sort(),
			);
		}
	});

	it.each([
		['a NUL byte', () => fs.appendFileSync(logOf(HUMAN), '\0\n')],
		[
			'a -diff attribute',
			() =>
				fs.writeFileSync(path.join(root, '.gitattributes'), '*.jsonl -diff\n'),
		],
	])('still sees lines in a log git calls binary by %s', async (_, hide) => {
		append(HUMAN, genesis);
		commit('genesis');
		hide();
		append(HUMAN, board);
		const hidden = commit('hidden');

		const {carries} = value(await eventProvenance(root, {ref: 'main'}));
		expect(carriesOf(carries, board)[0]?.commits).toEqual([hidden]);
	});

	it('keeps a forged copy under a trusted id apart from the real one', async () => {
		append(HUMAN, genesis, board, todo, ready, moved);
		const real = commit('real');
		const forged = {...moved, payload: {...moved.payload, parent: TODO}};
		append(HUMAN, forged);
		const forger = commit('forger');

		const {carries} = value(await eventProvenance(root, {ref: 'main'}));
		expect(carriesOf(carries, moved)).toEqual([
			expect.objectContaining({
				event: variantOf(HUMAN, moved),
				commits: [real],
			}),
			expect.objectContaining({
				event: variantOf(HUMAN, forged),
				commits: [forger],
			}),
		]);
	});
});

describe('ticket replay', () => {
	const replay = async (
		input: Partial<Parameters<typeof replayTickets>[1]> = {},
	) =>
		value(
			await replayTickets(root, {
				ref: git('rev-parse', 'HEAD'),
				tickets: [TICKET],
				...input,
			}),
		).tickets[0]!;

	beforeEach(() => {
		append(HUMAN, genesis, board, todo, ready);
		append(AGENT, created);
		append(HUMAN, moved);
		commit('board');
	});

	it('replays every committed event without a subset', async () => {
		expect(await replay()).toMatchObject({
			title: 'Do it',
			lane: {id: READY, title: 'Ready'},
			board: {id: BOARD, title: 'B'},
			placedBy: variantOf(HUMAN, moved),
		});
	});

	it('applies only the chosen events, in the full order', async () => {
		expect((await replay({actors: [HUMAN]})).missing).toBe(true);

		const trusted = await replay({
			actors: [HUMAN],
			include: [variantOf(AGENT, created)],
		});
		expect(trusted).toMatchObject({
			lane: {id: READY},
			placedBy: variantOf(HUMAN, moved),
		});
	});

	it('shows an untrusted move as a different placing event', async () => {
		const back: Line = {
			id: id(7),
			parent: id(6),
			action: 'move.node',
			payload: {id: TICKET, parent: TODO, rank: 'a0'},
		};
		append(AGENT, back);
		commit('agent moves it back');

		expect((await replay()).placedBy).toBe(variantOf(AGENT, back));
		expect(
			(await replay({actors: [HUMAN], include: [created.id]})).placedBy,
		).toBe(variantOf(HUMAN, moved));
	});

	it('does not count a reorder within the lane as placing it', async () => {
		append(HUMAN, {
			id: id(7),
			parent: id(6),
			action: 'move.node',
			payload: {id: TICKET, parent: READY, rank: 'a5'},
		});
		commit('reorder');

		expect((await replay()).placedBy).toBe(variantOf(HUMAN, moved));
	});

	it('puts the real copy back once a forged one is excluded', async () => {
		// Appended to the human's log by someone else, aimed back at Todo.
		const forged = {...moved, payload: {...moved.payload, parent: TODO}};
		append(HUMAN, forged);
		commit('forged');

		const trusted = await replay({
			actors: [HUMAN],
			include: [created.id],
			exclude: [variantOf(HUMAN, forged)],
		});
		expect(trusted).toMatchObject({
			lane: {id: READY},
			placedBy: variantOf(HUMAN, moved),
		});

		const appended: Line = {
			id: id(8),
			parent: id(6),
			action: 'move.node',
			payload: {id: TICKET, parent: TODO, rank: 'a0'},
		};
		append(HUMAN, appended);
		commit('appended');
		const excluded = await replay({
			actors: [HUMAN],
			include: [created.id],
			exclude: [variantOf(HUMAN, forged), appended.id],
		});
		expect(excluded.lane).toEqual({id: READY, title: 'Ready'});
	});

	it('reports what it selected, so a gap in the subset shows', async () => {
		const answer = value(
			await replayTickets(root, {
				ref: git('rev-parse', 'HEAD'),
				tickets: [TICKET],
				actors: [HUMAN],
			}),
		);
		expect(answer.selected?.count).toBe(5);
		expect(answer.selected?.digest).toMatch(/^[0-9a-f]{40}$/);
	});

	it('replays a log past the size a file diff is drawn from', async () => {
		fs.appendFileSync(logOf(HUMAN), ' '.repeat(MAX_BLOB_BYTES) + '\n');
		commit('large');

		expect((await replay()).placedBy).toBe(variantOf(HUMAN, moved));
	});

	it('refuses a ref that is not a full commit sha', async () => {
		const refused = await replayTickets(root, {ref: 'main', tickets: [TICKET]});
		expect(isFail(refused)).toBe(true);
	});
});

describe('replay process', () => {
	afterEach(() => stopReplayChild());

	it('starts one child for two first calls at once', async () => {
		append(HUMAN, genesis, board, todo, ready);
		const ref = commit('board');
		setReplayChildArgs(async () => [
			'--import',
			'tsx',
			path.join(import.meta.dirname, 'helpers', 'replay-child.ts'),
		]);

		const before = replayChildSpawns();
		const answers = await Promise.all([
			replayInChild(root, {ref, tickets: [TICKET]}),
			replayInChild(root, {ref, tickets: [TICKET], actors: [HUMAN]}),
		]);

		expect(answers.map(answer => isFail(answer))).toEqual([false, false]);
		expect(replayChildSpawns() - before).toBe(1);
	});

	it('answers from a child process, leaving this process state alone', async () => {
		append(HUMAN, genesis, board, todo, ready);
		append(AGENT, created);
		commit('board');
		setReplayChildArgs(async () => [
			'--import',
			'tsx',
			path.join(import.meta.dirname, 'helpers', 'replay-child.ts'),
		]);

		const generation = stateGeneration();
		const answer = value(
			await replayInChild(root, {
				ref: git('rev-parse', 'HEAD'),
				tickets: [TICKET],
			}),
		);

		expect(answer.tickets[0]).toMatchObject({lane: {id: TODO}});
		expect(stateGeneration()).toBe(generation);
	});
});
