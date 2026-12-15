// Which boards a ticket has stood on, from its own history and its lanes'.

import {parentsEver} from '../board/node-history.js';
import {CLOSED_SWIMLANE_ID} from '../board/static-ids.js';
import {
	AnyContext,
	isBoardNode,
	isSwimlaneNode,
	Swimlane,
	Ticket,
} from '../model/context.model.js';
import {NavNode} from '../model/navigation-node.model.js';
import {failed, Result, succeeded} from '../model/result-types.js';
import {orderChildrenOf} from '../repository/children.js';
import {nodeRepo} from '../repository/node-repo.js';

// Every board a lane has hung off, since lanes move between boards too.
const boardsEverUnder = (laneId: string): string[] => {
	const lane = nodeRepo.getNode(laneId);
	return lane ? parentsEver(lane.history, lane.parentNodeId) : [];
};

/**
 * Every board the ticket has lived on: a flat set with no time, unlike `boardsForEvents`,
 * as a commit has only a ref, so a moved ticket's commits count on both boards.
 * Deleted lanes included.
 */
export const boardsEverOnOf = (ticket: Ticket): string[] => {
	const boards = new Set<string>();

	for (const laneId of parentsEver(ticket.history, ticket.parentNodeId)) {
		for (const board of boardsEverUnder(laneId)) boards.add(board);
	}

	return [...boards];
};

const laneKey = (title: string) => title.trim().toLowerCase();

/**
 * Where a ticket sent to another board lands: the lane named like its own,
 * else the board's first writable lane.
 */
export const landingLane = (
	nodes: Record<string, NavNode<AnyContext>>,
	ticket: Ticket,
	boardId: string,
): Result<Swimlane> => {
	const board = nodes[boardId];
	if (!board || board.isDeleted || !isBoardNode(board)) {
		return failed('Board not found');
	}
	if (board.readonly) return failed('Board is readonly');

	if (ticket.parentNodeId === CLOSED_SWIMLANE_ID) {
		return failed('Ticket is closed: reopen it first');
	}

	const current = ticket.parentNodeId ? nodes[ticket.parentNodeId] : undefined;
	if (current?.parentNodeId === boardId) {
		return failed('Ticket is already on that board');
	}

	const lanes = orderChildrenOf(nodes, boardId).filter(
		(node): node is Swimlane => isSwimlaneNode(node) && !node.readonly,
	);
	const named = current
		? lanes.find(lane => laneKey(lane.title) === laneKey(current.title))
		: undefined;
	const lane = named ?? lanes[0];

	return lane
		? succeeded('Found landing lane', lane)
		: failed('Board has no lanes');
};
