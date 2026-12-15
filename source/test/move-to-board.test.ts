import {describe, expect, it} from 'vitest';
import {createDefaultEvents} from '../lib/board/board-boot.js';
import {AppEvent} from '../lib/board/board-events.model.js';
import {
	loadMergedEventsWithUnreadable,
	materializeAndPersistAll,
} from '../lib/board/board-log.js';
import {CLOSED_BOARD_ID} from '../lib/board/static-ids.js';
import {ticketHistory} from '../lib/virtual-nodes/virtual-nodes.js';
import {getStateBranchRoot} from '../git/git-storage.js';
import {isFail, Result} from '../lib/model/result-types.js';
import {
	assumeActor,
	closeIssue,
	createBoard,
	createIssue,
	createSwimlane,
	listBoards,
	listSwimlanes,
	moveIssue,
} from '../mcp/epiq-api.js';
import {nodeRepo} from '../lib/repository/node-repo.js';
import {transferBoardNames} from '../lib/command-line/command-modifiers.js';
import {patchState} from '../lib/state/state.js';
import {buildTimelineEntries} from '../mcp/timeline-index.js';
import {setupRepo, useTempHome} from './helpers/git-repo.js';

useTempHome();

const unwrap = <T>(result: Result<T>): T => {
	if (isFail(result)) throw new Error(result.message);
	return result.value;
};

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const seed = async () => {
	const {repoRoot} = await setupRepo();
	const assumed = unwrap(await assumeActor({repoRoot, name: 'claude/peter'}));
	const branchRoot = unwrap(getStateBranchRoot({repoRoot}));
	unwrap(
		materializeAndPersistAll(
			[...unwrap(createDefaultEvents(assumed))] as AppEvent[],
			branchRoot,
		),
	);

	const home = unwrap(await listBoards({repoRoot})).find(b => !b.readonly)!;
	const lanes = unwrap(await listSwimlanes({repoRoot, boardId: home.id}));
	const other = unwrap(await createBoard({repoRoot, title: 'Product'}));
	const file = async (title: string, laneIndex = 0) =>
		unwrap(
			await createIssue({repoRoot, title, parentId: lanes[laneIndex]!.id}),
		);
	const lane = async (title: string) =>
		unwrap(await createSwimlane({repoRoot, title, boardId: other.id}));

	return {repoRoot, branchRoot, home, lanes, other, file, lane};
};

describe('moving a ticket to a board', () => {
	it('lands in the lane named like its own, at the end', async () => {
		const {repoRoot, lanes, other, file, lane} = await seed();
		await lane('Inbox');
		const same = await lane(lanes[1]!.title.toUpperCase());
		const ticket = await file('carried over', 1);

		const moved = unwrap(
			await moveIssue({repoRoot, issueId: ticket.id, boardId: other.id}),
		);

		expect(moved.parentId).toBe(same.id);
	});

	it("else lands in the board's first lane", async () => {
		const {repoRoot, other, file, lane} = await seed();
		const first = await lane('Inbox');
		await lane('Later');
		const ticket = await file('carried over');

		const moved = unwrap(
			await moveIssue({repoRoot, issueId: ticket.id, boardId: other.id}),
		);

		expect(moved.parentId).toBe(first.id);
	});

	it('refuses a board with no lanes, its own board, Closed, and a closed ticket', async () => {
		const {repoRoot, home, other, file, lane} = await seed();
		const ticket = await file('stays');
		const move = (boardId: string, issueId = ticket.id) =>
			moveIssue({repoRoot, issueId, boardId});

		expect((await move(other.id)).message).toBe('Board has no lanes');
		expect((await move(home.id)).message).toBe(
			'Ticket is already on that board',
		);
		expect((await move(CLOSED_BOARD_ID)).message).toBe('Board is readonly');

		await lane('Inbox');
		const closed = await file('done');
		unwrap(await closeIssue({repoRoot, issueId: closed.id}));
		expect((await move(other.id, closed.id)).message).toBe(
			'Ticket is closed: reopen it first',
		);
	});

	it('takes a lane or a board, not both and not neither', async () => {
		const {repoRoot, lanes, other, file} = await seed();
		const ticket = await file('either');
		const both = await moveIssue({
			repoRoot,
			issueId: ticket.id,
			parentId: lanes[0]!.id,
			boardId: other.id,
		});
		const neither = await moveIssue({repoRoot, issueId: ticket.id});

		expect(isFail(both)).toBe(true);
		expect(isFail(neither)).toBe(true);
	});

	it("moves a batch, each ticket to its own lane's namesake", async () => {
		const {repoRoot, lanes, other, file, lane} = await seed();
		const inbox = await lane('Inbox');
		const same = await lane(lanes[1]!.title);
		const a = await file('a', 0);
		const b = await file('b', 1);

		const outcome = unwrap(
			await moveIssue({repoRoot, issueIds: [a.id, b.id], boardId: other.id}),
		);
		const laneOf = (id: string) => nodeRepo.getNode(id)?.parentNodeId;

		expect(outcome.done).toHaveLength(2);
		expect(laneOf(a.id)).toBe(inbox.id);
		expect(laneOf(b.id)).toBe(same.id);
	});
});

describe('a move across boards in the logs', () => {
	it('names the board it arrived on, and only when it crossed', async () => {
		const {repoRoot, branchRoot, lanes, other, file, lane} = await seed();
		await lane('Inbox');
		const ticket = await file('travels');
		unwrap(
			await moveIssue({repoRoot, issueId: ticket.id, parentId: lanes[1]!.id}),
		);
		unwrap(await moveIssue({repoRoot, issueId: ticket.id, boardId: other.id}));

		const {events} = unwrap(loadMergedEventsWithUnreadable(branchRoot));
		const labels = buildTimelineEntries(events)
			.filter(
				entry => entry.issue === ticket.id && entry.action === 'move.node',
			)
			.map(entry => entry.label);

		expect(labels).toEqual([
			`${ticket.ref} moved to ${lanes[1]!.title}`,
			`${ticket.ref} moved to Inbox on Product`,
		]);

		const history = plain(
			ticketHistory(
				events.filter(
					event => (event.payload as {id?: string}).id === ticket.id,
				),
			),
		);
		expect(history).toContain('Moved issue to  Inbox  on  Product ');
		expect(history).not.toContain(`${lanes[1]!.title}  on `);
	});
});

describe(':transfer', () => {
	it('offers only other writable boards with a lane', async () => {
		const {repoRoot, home, lane} = await seed();
		unwrap(await createBoard({repoRoot, title: 'Bare'}));
		await lane('Inbox');

		patchState({contextNodeId: home.id});

		expect(transferBoardNames()).toEqual(['Product']);
	});
});
