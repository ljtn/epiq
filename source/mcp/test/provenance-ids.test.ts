import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {afterEach, expect, it} from 'vitest';
import {getStateBranchRoot} from '../../git/git-storage.js';
import {createDefaultEvents} from '../../lib/board/board-boot.js';
import {AppEvent} from '../../lib/board/board-events.model.js';
import {materializeAndPersistAll} from '../../lib/board/board-log.js';
import {isFail, Result} from '../../lib/model/result-types.js';
import {
	setReplayChildArgs,
	stopReplayChild,
} from '../../lib/provenance/replay-process.js';
import {setupRepo, useTempHome} from '../../test/helpers/git-repo.js';
import {assumeActor} from '../epiq-api.js';
import {createMcpServer} from '../server.js';

useTempHome();

const value = <T>(result: Result<T>): T => {
	if (isFail(result)) throw new Error(result.message);
	return result.value;
};

afterEach(stopReplayChild);

it('provenance and replay name full ids while the board is loaded', async () => {
	const {repoRoot} = await setupRepo();
	const actor = value(await assumeActor({repoRoot, name: 'claude/peter'}));
	const clone = value(getStateBranchRoot({repoRoot}));
	const defaults = value(createDefaultEvents(actor)) as AppEvent[];
	value(materializeAndPersistAll([...defaults], clone));

	const server = createMcpServer();
	const client = new Client({name: 'provenance-ids-test', version: '0.0.0'});
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	const call = async (name: string, args: object = {}) => {
		const answer = await client.callTool({
			name,
			arguments: {repoRoot, ...args},
		});
		const [content] = answer.content as {text: string}[];
		expect(answer.isError, content?.text).toBe(false);
		return JSON.parse(content!.text).value;
	};

	// An ordinary tool loads the board and answers in refs.
	const [lane] = await call('epiq_swimlane_list');
	expect(lane.id).toHaveLength(7);
	const issue = await call('epiq_issue_create', {
		title: 'Do it',
		parentId: lane.id,
	});
	expect(issue.id).toHaveLength(7);
	await call('epiq_sync');

	const {ref, carries} = await call('epiq_event_provenance', {ref: 'HEAD'});
	expect(carries.length).toBeGreaterThan(defaults.length);
	for (const carry of carries) {
		expect(carry.actor).toBe(actor.userId);
		for (const node of carry.nodes ?? []) expect(node).toHaveLength(26);
	}

	setReplayChildArgs(async () => [
		'--import',
		'tsx',
		path.resolve(import.meta.dirname, '../../test/helpers/replay-child.ts'),
	]);
	const replayed = await call('epiq_ticket_replay', {
		ref,
		ticketIds: [issue.id],
	});
	const [ticket] = replayed.tickets;
	expect(ticket.title).toBe('Do it');
	for (const id of [ticket.id, ticket.lane.id, ticket.board.id]) {
		expect(id).toHaveLength(26);
	}

	await client.close();
	await server.close();
});
