import {ulid} from '../../lib/event/ulid.js';
import {getStateBranchRoot} from '../../git/git-storage.js';
import {bootStateFromEventLog} from '../../lib/board/board-boot.js';
import {loadMergedEventsWithUnreadable} from '../../lib/board/board-log.js';
import {nodesOf} from '../../lib/state/state.js';
import {materializeAndPersistAll} from '../../lib/board/board-log.js';
import {
	actorOf,
	AppEvent,
	MovePosition,
} from '../../lib/board/board-events.model.js';
import {AppState} from '../../lib/model/app-state.model.js';
import {CLOSED_SWIMLANE_ID} from '../../lib/board/static-ids.js';
import {
	isBoardNode,
	isSwimlaneNode,
	isTicketNode,
} from '../../lib/model/context.model.js';
import {
	failed,
	isFail,
	Result,
	succeeded,
} from '../../lib/model/result-types.js';
import {
	resolveAndPersistRankForCreate,
	resolveAndPersistRankForMove,
} from '../../lib/repository/rank.js';
import {MAX_TITLE_LENGTH, tooLong} from '../../lib/utils/text.limits.js';
import {nodeRef} from '../../lib/utils/node-ref.js';
import {sanitizeInlineText} from '../../lib/utils/string.utils.js';
import {getTimeTravelStatus} from '../epiq-time-travel.js';
import {
	ToolInput,
	bootLocal,
	bootedWithActorAndState,
	getActor,
	getStateResult,
	resolveRepoRoot,
} from './boot.js';
import {descriptionOf} from './descriptions.js';
import {rulesOf} from './lane-rules.js';
import {isDoneLane, isNamedDone} from '../../lib/utils/lane-rules.js';
import {apiBoardGoals} from './goals.js';
import {findWritableBoard, findWritableSwimlane} from './node-targets.js';

type CreateBoardInput = ToolInput & {
	title: string;
};

type EditBoardTitleInput = ToolInput & {
	boardId: string;
	title: string;
};

type ListSwimlanesInput = ToolInput & {
	boardId?: string;
};

type CreateSwimlaneInput = ToolInput & {
	title: string;
	boardId: string;
};

type EditSwimlaneTitleInput = ToolInput & {
	swimlaneId: string;
	title: string;
};

type MoveSwimlaneInput = ToolInput & {
	swimlaneId: string;
	boardId: string;
	position?: MovePosition;
};

type DeleteSwimlaneInput = ToolInput & {
	swimlaneId: string;
};

type DeleteBoardInput = ToolInput & {
	boardId: string;
};

export const listBoards = async (input: ToolInput = {}) => {
	const bootResult = await bootLocal(input.repoRoot);
	if (isFail(bootResult)) return bootResult;

	const stateResult = getStateResult();
	if (isFail(stateResult)) return stateResult;

	const boards = nodesOf('BOARD')
		.filter(n => !n.isDeleted)
		.map(n => ({
			id: n.id,
			ref: nodeRef(n.id),
			title: n.title,
			parentId: n.parentNodeId,
			readonly: Boolean(n.readonly),
			...descriptionOf(n.id),
			// Members are epiq_goal_list's and epiq_issue_list's to tell.
			goals: apiBoardGoals(n.id).map(({members: _, ...goal}) => goal),
		}));

	return succeeded('Listed boards', boards);
};

export const createBoard = async (input: CreateBoardInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	// Boards hang off the workspace, and there is exactly one of those: the
	// caller has no parent to pass, and could not be trusted with it anyway.
	const workspace = ready.value.state.nodes[ready.value.state.rootNodeId];
	if (!workspace) return failed('Workspace not found');

	// The workspace carries no readonly of its own, so — as with a swimlane on a
	// board — the scrub guard has to be this function's.
	if (getTimeTravelStatus().mode !== 'live') {
		return failed('Cannot add a board while time travelling');
	}

	const title = sanitizeInlineText(input.title);
	if (!title.trim()) return failed('Board title cannot be empty');

	const overLongTitle = tooLong('Board title', title, MAX_TITLE_LENGTH);
	if (overLongTitle) return failed(overLongTitle);

	const rankResult = resolveAndPersistRankForCreate(
		workspace.id,
		ready.value.actor,
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(rankResult)) return rankResult;

	const boardId = ulid();

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'add.board',
		payload: {
			id: boardId,
			name: title,
			parent: workspace.id,
			rank: rankResult.value,
		},
	} satisfies AppEvent<'add.board'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(results)) return failed(results.message);

	// No swimlanes: the TUI's `:new board` makes a bare one too, and the board
	// shows the add-column ghost from empty.
	return succeeded('Created board', {
		id: boardId,
		ref: nodeRef(boardId),
		title,
	});
};

export const editBoardTitle = async (input: EditBoardTitleInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const board = ready.value.state.nodes[input.boardId];

	// A tombstoned board is one listBoards no longer shows, and one this must
	// not touch either.
	if (!board || board.isDeleted) return failed('Board not found');
	if (!isBoardNode(board)) return failed('Edit target must be a board');
	if (board.readonly) return failed('Cannot edit readonly board');

	// A board is readonly only when it is the Closed one, so the scrub guard
	// is this function's, as it is for creating one.
	if (getTimeTravelStatus().mode !== 'live') {
		return failed('Cannot rename a board while time travelling');
	}

	const title = sanitizeInlineText(input.title);
	if (!title.trim()) return failed('Board title cannot be empty');

	const overLongTitle = tooLong('Board title', title, MAX_TITLE_LENGTH);
	if (overLongTitle) return failed(overLongTitle);

	if (board.title === title) {
		return succeeded('No changes made', {
			id: input.boardId,
			ref: nodeRef(input.boardId),
			title,
		});
	}

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'edit.title',
		payload: {
			id: input.boardId,
			name: title,
		},
	} satisfies AppEvent<'edit.title'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(results)) return failed(results.message);

	return succeeded('Edited board title', {
		id: input.boardId,
		ref: nodeRef(input.boardId),
		title,
	});
};

export const listSwimlanes = async (input: ListSwimlanesInput = {}) => {
	const bootResult = await bootLocal(input.repoRoot);
	if (isFail(bootResult)) return bootResult;

	const stateResult = getStateResult();
	if (isFail(stateResult)) return stateResult;

	const swimlanes = nodesOf('SWIMLANE')
		.filter(n => !n.isDeleted)
		.filter(n => !input.boardId || n.parentNodeId === input.boardId)
		.map(n => ({
			id: n.id,
			title: n.title,
			boardId: n.parentNodeId,
			isClosed: n.id === CLOSED_SWIMLANE_ID,
			readonly: Boolean(n.readonly),
			...descriptionOf(n.id),
			...(isSwimlaneNode(n) ? rulesOf(n) : {}),
			countsDone: isDoneLane(n.id),
			doneByName: isSwimlaneNode(n) && isNamedDone(n),
		}));

	return succeeded('Listed swimlanes', swimlanes);
};

export const createSwimlane = async (input: CreateSwimlaneInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const boardResult = findWritableBoard(input.boardId);
	if (isFail(boardResult)) return boardResult;

	// Boards carry no forced readonly of their own, so unlike the issue and
	// swimlane mutations this one has to check the scrub itself. Without it a
	// write lands on the state branch while the checkout is in the past.
	if (getTimeTravelStatus().mode !== 'live') {
		return failed('Cannot add a swimlane while time travelling');
	}

	const title = sanitizeInlineText(input.title);
	if (!title.trim()) return failed('Swimlane title cannot be empty');

	const overLongTitle = tooLong('Swimlane title', title, MAX_TITLE_LENGTH);
	if (overLongTitle) return failed(overLongTitle);

	const rankResult = resolveAndPersistRankForCreate(
		input.boardId,
		ready.value.actor,
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(rankResult)) return rankResult;

	const swimlaneId = ulid();

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'add.swimlane',
		payload: {
			id: swimlaneId,
			name: title,
			parent: input.boardId,
			rank: rankResult.value,
		},
	} satisfies AppEvent<'add.swimlane'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(results)) return failed(results.message);

	return succeeded('Created swimlane', {
		id: swimlaneId,
		ref: nodeRef(swimlaneId),
		title,
		boardId: input.boardId,
	});
};

export const editSwimlaneTitle = async (input: EditSwimlaneTitleInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const swimlaneResult = findWritableSwimlane(input.swimlaneId);
	if (isFail(swimlaneResult)) return swimlaneResult;
	const swimlane = swimlaneResult.value;

	const title = sanitizeInlineText(input.title);
	if (!title.trim()) return failed('Swimlane title cannot be empty');

	const overLongTitle = tooLong('Swimlane title', title, MAX_TITLE_LENGTH);
	if (overLongTitle) return failed(overLongTitle);

	if (swimlane.title === title) {
		return succeeded('No changes made', {
			id: input.swimlaneId,
			ref: nodeRef(input.swimlaneId),
			title,
		});
	}

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'edit.title',
		payload: {
			id: input.swimlaneId,
			name: title,
		},
	} satisfies AppEvent<'edit.title'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(results)) return failed(results.message);

	return succeeded('Edited swimlane title', {
		id: input.swimlaneId,
		ref: nodeRef(input.swimlaneId),
		title,
	});
};

export const moveSwimlane = async (
	input: MoveSwimlaneInput,
): Promise<Result<{id: string; boardId: string}>> => {
	const repoRootResult = resolveRepoRoot(input.repoRoot);
	if (isFail(repoRootResult)) return repoRootResult;

	const actorResult = getActor();
	if (isFail(actorResult)) return actorResult;

	const stateBranchRootResult = getStateBranchRoot({
		repoRoot: repoRootResult.value,
	});

	if (isFail(stateBranchRootResult)) return stateBranchRootResult;

	const eventsResult = loadMergedEventsWithUnreadable(
		stateBranchRootResult.value,
	);
	if (isFail(eventsResult)) return eventsResult;

	const bootStateResult = bootStateFromEventLog(
		eventsResult.value.events,
		eventsResult.value.unreadable,
	);
	if (isFail(bootStateResult)) return bootStateResult;

	const laneResult = findWritableSwimlane(input.swimlaneId);
	if (isFail(laneResult)) return laneResult;

	const boardResult = findWritableBoard(input.boardId);
	if (isFail(boardResult)) return boardResult;

	const rankResult = resolveAndPersistRankForMove(
		input.boardId,
		input.swimlaneId,
		input.position ?? {at: 'end'},
		actorResult.value,
		stateBranchRootResult.value,
	);

	if (isFail(rankResult)) return rankResult;

	const event = {
		id: ulid(),
		...actorOf(actorResult.value),
		action: 'move.node',
		payload: {
			id: input.swimlaneId,
			parent: input.boardId,
			rank: rankResult.value,
		},
	} satisfies AppEvent<'move.node'>;

	const results = materializeAndPersistAll(
		[event],
		stateBranchRootResult.value,
	);
	if (isFail(results)) return failed(results.message);

	return succeeded('Moved swimlane', {
		id: input.swimlaneId,
		ref: nodeRef(input.swimlaneId),
		boardId: input.boardId,
	});
};

// Live tickets whose current lane is one of laneIds: what a delete.node on
// those lanes (or their board) would take with it.
const openTicketsIn = (
	nodes: AppState['nodes'],
	laneIds: ReadonlySet<string>,
): number =>
	Object.values(nodes).filter(
		n =>
			isTicketNode(n) &&
			!n.isDeleted &&
			n.parentNodeId !== null &&
			laneIds.has(n.parentNodeId),
	).length;

export const deleteSwimlane = async (input: DeleteSwimlaneInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const swimlaneResult = findWritableSwimlane(input.swimlaneId);
	if (isFail(swimlaneResult)) {
		const target = ready.value.state.nodes[input.swimlaneId];
		if (target && !target.isDeleted && isBoardNode(target)) {
			return failed(
				'Target must be a swimlane (for a board use epiq_board_delete)',
			);
		}

		return swimlaneResult;
	}

	// delete.node tombstones every descendant: refuse rather than drop the
	// lane's open tickets with it (closed ones sit in the Closed lane).
	const openTickets = openTicketsIn(
		ready.value.state.nodes,
		new Set([input.swimlaneId]),
	);
	if (openTickets > 0) {
		return failed(
			`Swimlane has ${openTickets} open ticket(s); close or move them first`,
		);
	}

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'delete.node',
		payload: {
			id: input.swimlaneId,
		},
	} satisfies AppEvent<'delete.node'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(results)) return failed(results.message);

	return succeeded('Deleted swimlane', {
		id: input.swimlaneId,
		ref: nodeRef(input.swimlaneId),
	});
};

export const deleteBoard = async (input: DeleteBoardInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const boardResult = findWritableBoard(input.boardId);
	if (isFail(boardResult)) return boardResult;

	// Boards carry no forced readonly, so the scrub guard is this function's.
	if (getTimeTravelStatus().mode !== 'live') {
		return failed('Cannot delete a board while time travelling');
	}

	// delete.node takes descendants with it. Only a ticket's current lane
	// counts: boardIds is history, and closed tickets sit in the Closed lane.
	const {nodes} = ready.value.state;
	const laneIds = new Set(
		Object.values(nodes)
			.filter(
				n =>
					isSwimlaneNode(n) && !n.isDeleted && n.parentNodeId === input.boardId,
			)
			.map(n => n.id),
	);
	const openTickets = openTicketsIn(nodes, laneIds);
	if (openTickets > 0) {
		return failed(
			`Board has ${openTickets} open ticket(s); close or move them first`,
		);
	}

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'delete.node',
		payload: {
			id: input.boardId,
		},
	} satisfies AppEvent<'delete.node'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(results)) return failed(results.message);

	return succeeded('Deleted board', {
		id: input.boardId,
		ref: nodeRef(input.boardId),
	});
};
