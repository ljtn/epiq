import {describe, expect, it} from 'vitest';
import {createDefaultEvents} from '../../lib/board/board-boot.js';
import {AppEvent} from '../../lib/board/board-events.model.js';
import {materializeAndPersistAll} from '../../lib/board/board-log.js';
import {getStateBranchRoot} from '../../git/git-storage.js';
import {isFail, Result} from '../../lib/model/result-types.js';
import {
	assumeActor,
	closeIssue,
	createBoard,
	createIssue,
	createSwimlane,
	deleteBoard,
	deleteSwimlane,
	listBoards,
	listIssues,
	listSwimlanes,
	moveIssue,
} from '../epiq-api.js';
import {setupRepo, useTempHome} from '../../test/helpers/git-repo.js';

// A board goes away only once no open ticket would go with it.

useTempHome();

const unwrap = <T>(result: Result<T>): T => {
	if (isFail(result)) throw new Error(result.message);
	return result.value;
};

const seedBoardWithLane = async () => {
	const {repoRoot} = await setupRepo();

	const assumed = unwrap(await assumeActor({repoRoot, name: 'claude/cody'}));
	const branchRoot = unwrap(getStateBranchRoot({repoRoot}));
	const defaults = unwrap(createDefaultEvents(assumed));
	unwrap(materializeAndPersistAll([...defaults] as AppEvent[], branchRoot));

	const board = unwrap(await createBoard({repoRoot, title: 'Scratch'}));
	const lane = unwrap(
		await createSwimlane({repoRoot, title: 'Todo', boardId: board.id}),
	);

	return {repoRoot, board, lane};
};

const boardIds = async (repoRoot: string) =>
	unwrap(await listBoards({repoRoot})).map(b => b.id);

describe('deleteBoard', () => {
	it('deletes an empty board, which listBoards then leaves out', async () => {
		const {repoRoot, board} = await seedBoardWithLane();
		expect(await boardIds(repoRoot)).toContain(board.id);

		const deleted = unwrap(await deleteBoard({repoRoot, boardId: board.id}));

		expect(deleted.id).toBe(board.id);
		expect(await boardIds(repoRoot)).not.toContain(board.id);
	});

	it('refuses a board that holds an open ticket, and the board survives', async () => {
		const {repoRoot, board, lane} = await seedBoardWithLane();
		unwrap(await createIssue({repoRoot, title: 'Open', parentId: lane.id}));

		const result = await deleteBoard({repoRoot, boardId: board.id});

		expect(isFail(result)).toBe(true);
		if (isFail(result)) {
			expect(result.message).toBe(
				'Board has 1 open ticket(s); close or move them first',
			);
		}
		expect(await boardIds(repoRoot)).toContain(board.id);
	});

	it('does not count tickets that were closed or moved to another board', async () => {
		const {repoRoot, board, lane} = await seedBoardWithLane();
		const other = unwrap(await createBoard({repoRoot, title: 'Other'}));
		const otherLane = unwrap(
			await createSwimlane({repoRoot, title: 'Todo', boardId: other.id}),
		);

		const closed = unwrap(
			await createIssue({repoRoot, title: 'Done', parentId: lane.id}),
		);
		unwrap(await closeIssue({repoRoot, issueId: closed.id}));

		// Its boardIds still names the deleted board: that is history, not a
		// reason to refuse.
		const moved = unwrap(
			await createIssue({repoRoot, title: 'Elsewhere', parentId: lane.id}),
		);
		unwrap(
			await moveIssue({repoRoot, issueId: moved.id, parentId: otherLane.id}),
		);

		unwrap(await deleteBoard({repoRoot, boardId: board.id}));

		expect(await boardIds(repoRoot)).toEqual(
			expect.not.arrayContaining([board.id]),
		);
		expect(await boardIds(repoRoot)).toContain(other.id);
	});

	it('refuses a target that is not a board', async () => {
		const {repoRoot, lane} = await seedBoardWithLane();

		const result = await deleteBoard({repoRoot, boardId: lane.id});

		expect(isFail(result)).toBe(true);
		if (isFail(result)) expect(result.message).toBe('Target must be a board');
	});
});

describe('deleteSwimlane', () => {
	const laneIds = async (repoRoot: string, boardId: string) =>
		unwrap(await listSwimlanes({repoRoot, boardId})).map(l => l.id);
	const issueIds = async (repoRoot: string) =>
		unwrap(await listIssues({repoRoot, includeClosed: true})).map(i => i.id);

	it('refuses a lane that holds an open ticket, and the ticket survives', async () => {
		const {repoRoot, board, lane} = await seedBoardWithLane();
		const open = unwrap(
			await createIssue({repoRoot, title: 'Open', parentId: lane.id}),
		);

		const result = await deleteSwimlane({repoRoot, swimlaneId: lane.id});

		expect(isFail(result)).toBe(true);
		if (isFail(result)) {
			expect(result.message).toBe(
				'Swimlane has 1 open ticket(s); close or move them first',
			);
		}
		expect(await laneIds(repoRoot, board.id)).toContain(lane.id);
		expect(await issueIds(repoRoot)).toContain(open.id);
	});

	it('deletes an empty lane, or one whose tickets were closed or moved away', async () => {
		const {repoRoot, board, lane} = await seedBoardWithLane();
		const empty = unwrap(
			await createSwimlane({repoRoot, title: 'Empty', boardId: board.id}),
		);
		const closed = unwrap(
			await createIssue({repoRoot, title: 'Done', parentId: lane.id}),
		);
		unwrap(await closeIssue({repoRoot, issueId: closed.id}));
		const moved = unwrap(
			await createIssue({repoRoot, title: 'Elsewhere', parentId: lane.id}),
		);
		const other = unwrap(
			await createSwimlane({repoRoot, title: 'Other', boardId: board.id}),
		);
		unwrap(await moveIssue({repoRoot, issueId: moved.id, parentId: other.id}));

		unwrap(await deleteSwimlane({repoRoot, swimlaneId: empty.id}));
		unwrap(await deleteSwimlane({repoRoot, swimlaneId: lane.id}));

		const lanes = await laneIds(repoRoot, board.id);
		expect(lanes).not.toContain(empty.id);
		expect(lanes).not.toContain(lane.id);
		expect(await issueIds(repoRoot)).toEqual(
			expect.arrayContaining([closed.id, moved.id]),
		);
	});
});
