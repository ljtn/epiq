import {ulid} from '../../event/ulid.js';
import {materializeAndPersistAll} from '../../board/board-log.js';
import {resolveActorId} from '../../board/board-log.js';
import {isBoardNode, isTicketNode} from '../../model/context.model.js';
import {failed, isFail, Result, succeeded} from '../../model/result-types.js';
import {resolveAndPersistRankForMove} from '../../repository/rank.js';
import {getRenderedChildren, getState} from '../../state/state.js';
import {getPersistRoot} from '../../storage/paths.js';
import {actorOf} from '../../event/event.model.js';
import {getCmdState} from '../../state/cmd.state.js';
import {landingLane} from '../../utils/ticket-boards.js';

const boardNamed = (name: string): Result<string> => {
	const key = name.trim().toLowerCase();
	const matches = Object.values(getState().nodes).filter(
		node =>
			isBoardNode(node) &&
			!node.isDeleted &&
			node.title.trim().toLowerCase() === key,
	);

	if (matches.length === 0) return failed(`No board called "${name.trim()}"`);
	if (matches.length > 1)
		return failed(`Two boards are called "${name.trim()}"`);

	return succeeded('Found board', matches[0]!.id);
};

/** `:transfer <board>` sends the selected issue to another board. */
export const transferTicketCommand = async () => {
	const {modifier, inputString} = getCmdState().commandMeta;
	const name = modifier || inputString;
	if (!name.trim()) return failed('Name the board');

	const userRes = resolveActorId();
	if (isFail(userRes)) return failed('Unable to resolve user ID');

	const {contextNode, selectedIndex, nodes} = getState();
	const target = getRenderedChildren(contextNode.id)[selectedIndex];
	if (!target || !isTicketNode(target)) return failed('Select an issue first');

	const boardResult = boardNamed(name);
	if (isFail(boardResult)) return boardResult;

	const laneResult = landingLane(nodes, target, boardResult.value);
	if (isFail(laneResult)) return laneResult;
	const lane = laneResult.value;

	const persistRootResult = await getPersistRoot();
	if (isFail(persistRootResult)) return persistRootResult;
	const persistRoot = persistRootResult.value;

	const rankResult = resolveAndPersistRankForMove(
		lane.id,
		target.id,
		{at: 'end'},
		userRes.value,
		persistRoot,
	);
	if (isFail(rankResult)) return rankResult;

	const result = materializeAndPersistAll(
		[
			{
				id: ulid(),
				action: 'move.node',
				payload: {id: target.id, parent: lane.id, rank: rankResult.value},
				...actorOf(userRes.value),
			},
		],
		persistRoot,
	);
	if (isFail(result)) return result;

	return succeeded(`Moved to ${lane.title}`, null);
};
