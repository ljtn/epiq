import {ulid} from '../../lib/event/ulid.js';
import {getStateBranchRoot} from '../../git/git-storage.js';
import {nodeIdsWithRef, nodesOf} from '../../lib/state/state.js';
import {createIssueEvents} from '../../lib/board/common-events.js';
import {ulidTimeMs} from '../../lib/event/date-utils.js';
import {bootStateFromEventLog} from '../../lib/board/board-boot.js';
import {loadMergedEventsWithUnreadable} from '../../lib/board/board-log.js';
import {materializeAndPersistAll} from '../../lib/board/board-log.js';
import {
	actorOf,
	AppEvent,
	MovePosition,
} from '../../lib/board/board-events.model.js';
import {CLOSED_SWIMLANE_ID} from '../../lib/board/static-ids.js';
import {
	AnyContext,
	isTicketNode,
	Ticket,
} from '../../lib/model/context.model.js';
import {NavNode} from '../../lib/model/navigation-node.model.js';
import {identityOf} from '../../lib/model/identity.js';
import {
	failed,
	isFail,
	Result,
	succeeded,
} from '../../lib/model/result-types.js';
import {nodeRepo} from '../../lib/repository/node-repo.js';
import {
	resolveAndPersistRankForCreate,
	resolveAndPersistRankForMove,
} from '../../lib/repository/rank.js';
import {describeEvent} from '../../lib/board/format-log-utils.js';
import {
	MAX_ASSIGNEE_NAME_LENGTH,
	MAX_ASSIGNEES_PER_CREATE,
	MAX_DESCRIPTION_LENGTH,
	MAX_TAG_NAME_LENGTH,
	MAX_TAGS_PER_CREATE,
	MAX_TITLE_LENGTH,
	tooLong,
} from '../../lib/utils/text.limits.js';
import {enteredLaneAt, loggedEvents} from '../../lib/board/node-history.js';
import {
	NODE_REF_LENGTH,
	nodeRef,
	nodeRefMatches,
	normalizeRef,
} from '../../lib/utils/node-ref.js';
import {sanitizeInlineText} from '../../lib/utils/string.utils.js';
import {
	ApiBatchOutcome,
	ApiIssue,
	ApiIssueBrief,
	ApiIssueDetail,
	ApiIssueHistoryEntry,
} from '../api-state.model.js';
import {
	ToolInput,
	Actor,
	bootLocal,
	bootedWithActorAndState,
	getActor,
	getStateResult,
	resolveRepoRoot,
} from './boot.js';
import {
	getIssueTags,
	getIssueThread,
	getIssueAssignees,
} from './issue-projection.js';
import {boardsEverOnOf, landingLane} from '../../lib/utils/ticket-boards.js';
import {
	IssueTargets,
	IssueRef,
	targetIds,
	batchResult,
	forEachTarget,
} from './issue-targets.js';
import {
	boardDescriptionOf,
	laneDescriptionOf,
	writeDescription,
} from './descriptions.js';
import {findWritableIssue, findWritableSwimlane} from './node-targets.js';
import {goalFields} from './goals.js';

// A lane, or a board the ticket lands on by `landingLane`.
type MoveIssueInput = ToolInput &
	IssueTargets & {
		parentId?: string;
		boardId?: string;
		position?: MovePosition;
	};

type ListIssuesInput = ToolInput & {
	includeClosed?: boolean;
	boardId?: string;
	swimlaneId?: string;
	tag?: string;
	assignee?: string;
	query?: string;
	brief?: boolean;
};

type CreateIssueInput = ToolInput & {
	title: string;
	parentId: string;
	description?: string;
	tagNames?: string[];
	assigneeNames?: string[];
};

type CloseIssueInput = ToolInput & IssueTargets;

type EditIssueDescriptionInput = ToolInput & {
	issueId: string;
	description: string;
};

type EditIssueTitleInput = ToolInput & {
	issueId: string;
	title: string;
};

type GetIssueInput = ToolInput & {
	idOrRef: string;
	allComments?: boolean;
};

/** One issue, by full id or by its 7-character ref. */
export const getIssue = async (input: GetIssueInput) => {
	const bootResult = await bootLocal(input.repoRoot);
	if (isFail(bootResult)) return bootResult;

	const stateResult = getStateResult();
	if (isFail(stateResult)) return stateResult;

	const query = input.idOrRef.trim();
	if (!query) return failed('Provide an issue id or ref');

	const {nodes} = stateResult.value;
	const isLive = (node: NavNode<AnyContext> | undefined): node is Ticket =>
		!!node && isTicketNode(node) && !node.isDeleted;

	const exact = nodes[query];

	// `nodeRefMatches` is a substring match, so a short query can legitimately
	// hit several tickets. Naming them beats guessing. A whole ref matches by
	// equality, so it is looked up rather than scanned for.
	const normalized = normalizeRef(query);
	const matches = isLive(exact)
		? [exact]
		: normalized.length === NODE_REF_LENGTH
		? nodeIdsWithRef(normalized)
				.map(id => nodes[id])
				.filter(isLive)
		: nodesOf('TICKET').filter(n => isLive(n) && nodeRefMatches(n.id, query));

	if (matches.length === 0) {
		return failed(`No issue matches "${query}"`);
	}

	if (matches.length > 1) {
		return failed(
			`"${query}" matches ${matches.length} issues: ${matches
				.map(n => `${nodeRef(n.id)} (${sanitizeInlineText(n.title)})`)
				.join(', ')}. Use a full ref or id.`,
		);
	}

	const issue = matches[0] as Ticket;

	return succeeded('Found issue', {
		id: issue.id,
		ref: nodeRef(issue.id),
		title: sanitizeInlineText(issue.title),
		description: issue.props.description ?? '',
		createdAt: ulidTimeMs(issue.id),
		enteredLaneAt: enteredLaneAt(issue.history, ulidTimeMs(issue.id)),
		parentNodeId: issue.parentNodeId!,
		isClosed: issue.parentNodeId === CLOSED_SWIMLANE_ID,
		boardIds: boardsEverOnOf(issue),
		readonly: Boolean(issue.readonly),
		tags: getIssueTags(issue),
		assignees: getIssueAssignees(issue),
		...goalFields(issue),
		...getIssueThread(issue.id, input.allComments),
		...laneDescriptionOf(issue.parentNodeId),
	} satisfies ApiIssueDetail & {laneDescription?: string});
};

const sameName = (a: string, b: string) =>
	a.trim().toLowerCase() === b.trim().toLowerCase();

export function listIssues(
	input: ListIssuesInput & {brief: true},
): Promise<Result<ApiIssueBrief[]>>;
export function listIssues(input: ListIssuesInput): Promise<Result<ApiIssue[]>>;
export async function listIssues(
	input: ListIssuesInput,
): Promise<Result<ApiIssue[] | ApiIssueBrief[]>> {
	const bootResult = await bootLocal(input.repoRoot);
	if (isFail(bootResult)) return bootResult;

	const stateResult = getStateResult();
	if (isFail(stateResult)) return stateResult;

	const nodes = stateResult.value.nodes;
	const query = input.query?.trim().toLowerCase();

	const tickets = nodesOf('TICKET')
		.filter(n => !n.isDeleted)
		.filter(n => input.includeClosed || n.parentNodeId !== CLOSED_SWIMLANE_ID)
		.filter(n => {
			if (!input.boardId) return true;
			const swimlane = n.parentNodeId ? nodes[n.parentNodeId] : undefined;
			return swimlane?.parentNodeId === input.boardId;
		})
		.filter(n => !input.swimlaneId || n.parentNodeId === input.swimlaneId)
		.filter(
			n =>
				!input.tag ||
				getIssueTags(n).some(tag => sameName(tag.name, input.tag!)),
		)
		.filter(
			n =>
				!input.assignee ||
				getIssueAssignees(n).some(a => sameName(a.name, input.assignee!)),
		)
		.filter(
			n =>
				!query ||
				n.title.toLowerCase().includes(query) ||
				(n.props.description ?? '').toLowerCase().includes(query),
		);

	const swimlaneTitle = (n: Ticket) =>
		sanitizeInlineText(
			(n.parentNodeId ? nodes[n.parentNodeId]?.title : undefined) ?? '',
		);

	if (input.brief) {
		return succeeded(
			'Listed issues',
			tickets.map(
				n =>
					({
						id: n.id,
						ref: nodeRef(n.id),
						title: sanitizeInlineText(n.title),
						swimlane: swimlaneTitle(n),
						swimlaneId: n.parentNodeId!,
						tags: getIssueTags(n).map(tag => tag.name),
						assignees: getIssueAssignees(n).map(a => a.name),
						...goalFields(n),
					} satisfies ApiIssueBrief),
			),
		);
	}

	return succeeded(
		'Listed issues',
		tickets.map(
			n =>
				({
					id: n.id,
					ref: nodeRef(n.id),
					title: sanitizeInlineText(n.title),
					description: n.props.description ?? '',
					createdAt: ulidTimeMs(n.id),
					enteredLaneAt: enteredLaneAt(n.history, ulidTimeMs(n.id)),
					parentNodeId: n.parentNodeId!,
					isClosed: n.parentNodeId === CLOSED_SWIMLANE_ID,
					boardIds: boardsEverOnOf(n),
					readonly: Boolean(n.readonly),
					tags: getIssueTags(n),
					assignees: getIssueAssignees(n),
					...goalFields(n),
				} satisfies ApiIssue),
		),
	);
}

export const createIssue = async (input: CreateIssueInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	// Sanitized like every title path: a control character would land in the log for good.
	const title = sanitizeInlineText(input.title);

	if (!title) {
		return failed('Issue title cannot be empty');
	}

	const description = input.description ?? '';

	const overLong =
		tooLong('Issue title', title, MAX_TITLE_LENGTH) ??
		tooLong('Issue description', description, MAX_DESCRIPTION_LENGTH);
	if (overLong) return failed(overLong);

	if ((input.tagNames?.length ?? 0) > MAX_TAGS_PER_CREATE) {
		return failed(`Cannot set more than ${MAX_TAGS_PER_CREATE} tags at once`);
	}

	if ((input.assigneeNames?.length ?? 0) > MAX_ASSIGNEES_PER_CREATE) {
		return failed(
			`Cannot set more than ${MAX_ASSIGNEES_PER_CREATE} assignees at once`,
		);
	}

	const laneResult = findWritableSwimlane(input.parentId);
	if (isFail(laneResult)) return laneResult;

	const rankResult = resolveAndPersistRankForCreate(
		input.parentId,
		ready.value.actor,
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(rankResult)) return rankResult;

	const issueEventsResult = createIssueEvents({
		name: title,
		parent: input.parentId,
		user: ready.value.actor,
		rank: rankResult.value,
	});
	if (isFail(issueEventsResult)) return issueEventsResult;

	const events: AppEvent[] = [...issueEventsResult.value];
	const issueId = events.find(e => e.action === 'add.issue')?.payload.id;
	if (!issueId) return failed('Unable to determine created issue id');

	if (description) {
		events.push({
			id: ulid(),
			...actorOf(ready.value.actor),
			action: 'edit.description',
			payload: {id: issueId, md: description},
		} satisfies AppEvent<'edit.description'>);
	}

	const tags: {id: string; name: string}[] = [];
	for (const rawName of input.tagNames ?? []) {
		const tagName = sanitizeInlineText(rawName).trim();
		if (!tagName || tags.some(tag => tag.name === tagName)) continue;

		const overLongTag = tooLong('Tag name', tagName, MAX_TAG_NAME_LENGTH);
		if (overLongTag) return failed(overLongTag);

		const existingTag = nodeRepo.findTagByName(tagName);
		const tagId = existingTag?.id ?? ulid();

		if (!existingTag) {
			events.push({
				id: ulid(),
				...actorOf(ready.value.actor),
				action: 'create.tag',
				payload: {id: tagId, name: tagName},
			} satisfies AppEvent<'create.tag'>);
		}

		events.push({
			id: ulid(),
			...actorOf(ready.value.actor),
			action: 'add.issue.tag',
			payload: {id: issueId, tag: tagId},
		} satisfies AppEvent<'add.issue.tag'>);

		tags.push({id: tagId, name: tagName});
	}

	const assignees: {id: string; name: string}[] = [];
	for (const rawName of input.assigneeNames ?? []) {
		const assigneeName = sanitizeInlineText(rawName).trim();
		if (!assigneeName || assignees.some(a => a.name === assigneeName)) {
			continue;
		}

		const overLongName = tooLong(
			'Assignee name',
			assigneeName,
			MAX_ASSIGNEE_NAME_LENGTH,
		);
		if (overLongName) return failed(overLongName);

		const existingAssignee = Object.values(ready.value.state.contributors).find(
			contributor => contributor.name === assigneeName,
		);
		const assigneeId = existingAssignee?.id ?? ulid();

		if (!existingAssignee) {
			events.push({
				id: ulid(),
				...actorOf(ready.value.actor),
				action: 'create.contributor',
				payload: {id: assigneeId, name: assigneeName},
			} satisfies AppEvent<'create.contributor'>);
		}

		events.push({
			id: ulid(),
			...actorOf(ready.value.actor),
			action: 'add.issue.assignee',
			payload: {id: issueId, assignee: assigneeId},
		} satisfies AppEvent<'add.issue.assignee'>);

		assignees.push({id: assigneeId, name: assigneeName});
	}

	const results = materializeAndPersistAll(
		events,
		ready.value.boot.stateBranchRoot,
	);
	if (isFail(results)) return failed(results.message);

	return succeeded('Created issue', {
		id: issueId,
		ref: nodeRef(issueId),
		title,
		parentId: input.parentId,
		tags,
		assignees,
		...laneDescriptionOf(input.parentId),
		...boardDescriptionOf(
			ready.value.state.nodes[input.parentId]?.parentNodeId,
		),
	});
};

const closeOne = (id: string, actor: Actor, stateBranchRoot: string) => {
	const issueResult = findWritableIssue(id);
	if (isFail(issueResult)) return issueResult;

	const rankResult = resolveAndPersistRankForMove(
		CLOSED_SWIMLANE_ID,
		id,
		{at: 'end'},
		actor,
		stateBranchRoot,
	);
	if (isFail(rankResult)) return rankResult;

	const event = {
		id: ulid(),
		...actorOf(actor),
		action: 'close.issue',
		payload: {
			id,
			parent: CLOSED_SWIMLANE_ID,
			rank: rankResult.value,
		},
	} satisfies AppEvent<'close.issue'>;

	const results = materializeAndPersistAll([event], stateBranchRoot);
	if (isFail(results)) return failed(results.message);

	return succeeded('Closed issue', {id, ref: nodeRef(id)});
};

export function closeIssue(
	input: CloseIssueInput & {issueIds: string[]},
): Promise<Result<ApiBatchOutcome>>;
export function closeIssue(input: CloseIssueInput): Promise<Result<IssueRef>>;
export async function closeIssue(
	input: CloseIssueInput,
): Promise<Result<ApiBatchOutcome | IssueRef>> {
	const bootResult = await bootLocal(input.repoRoot);
	if (isFail(bootResult)) return bootResult;

	const actorResult = getActor();
	if (isFail(actorResult)) return actorResult;

	const idsResult = targetIds(input);
	if (isFail(idsResult)) return idsResult;

	const close = (id: string) =>
		closeOne(id, actorResult.value, bootResult.value.stateBranchRoot);

	if (!input.issueIds) return close(idsResult.value[0]!);

	return batchResult('Closed', forEachTarget(idsResult.value, close));
}

export const reopenIssue = async (input: ToolInput & {issueId: string}) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const issue = ready.value.state.nodes[input.issueId];

	if (!issue || issue.isDeleted) return failed('Issue not found');
	if (!isTicketNode(issue)) return failed('Target must be an issue');

	if (issue.parentNodeId !== CLOSED_SWIMLANE_ID) {
		return failed('Issue is not closed');
	}

	const previousParentId = issue.history?.reopenParent ?? null;

	if (!previousParentId) {
		return failed('Unable to resolve previous parent from issue history');
	}

	if (previousParentId === CLOSED_SWIMLANE_ID) {
		return failed('Previous parent resolves to closed swimlane');
	}

	const previousParentResult = findWritableSwimlane(previousParentId);
	if (isFail(previousParentResult)) return previousParentResult;
	const previousParent = previousParentResult.value;

	const rankResult = resolveAndPersistRankForMove(
		previousParent.id,
		issue.id,
		{at: 'end'},
		ready.value.actor,
		ready.value.boot.stateBranchRoot,
	);

	if (isFail(rankResult)) return rankResult;

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'reopen.issue',
		payload: {
			id: issue.id,
			parent: previousParent.id,
			rank: rankResult.value,
		},
	} satisfies AppEvent<'reopen.issue'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);

	if (isFail(results)) return failed(results.message);

	return succeeded('Reopened issue', {
		id: issue.id,
		ref: nodeRef(issue.id),
		parentId: previousParent.id,
	});
};

const moveOne = (
	id: string,
	input: MoveIssueInput,
	actor: Actor,
	stateBranchRoot: string,
) => {
	const issueResult = findWritableIssue(id);
	if (isFail(issueResult)) return issueResult;

	const laneResult = input.boardId
		? landingLaneFor(issueResult.value, input.boardId)
		: findWritableSwimlane(input.parentId ?? '');
	if (isFail(laneResult)) return laneResult;

	const laneId = laneResult.value.id;
	const position = input.boardId ? {at: 'end' as const} : input.position;

	const rankResult = resolveAndPersistRankForMove(
		laneId,
		id,
		position ?? {at: 'end'},
		actor,
		stateBranchRoot,
	);
	if (isFail(rankResult)) return rankResult;

	const event = {
		id: ulid(),
		...actorOf(actor),
		action: 'move.node',
		payload: {
			id,
			parent: laneId,
			rank: rankResult.value,
		},
	} satisfies AppEvent<'move.node'>;

	const results = materializeAndPersistAll([event], stateBranchRoot);
	if (isFail(results)) return failed(results.message);

	return succeeded('Moved issue', {id, ref: nodeRef(id), parentId: laneId});
};

const landingLaneFor = (ticket: Ticket, boardId: string) => {
	const stateResult = getStateResult();
	if (isFail(stateResult)) return stateResult;

	return landingLane(stateResult.value.nodes, ticket, boardId);
};

export function moveIssue(
	input: MoveIssueInput & {issueIds: string[]},
): Promise<Result<ApiBatchOutcome>>;
export function moveIssue(
	input: MoveIssueInput,
): Promise<Result<IssueRef & {parentId: string}>>;
export async function moveIssue(
	input: MoveIssueInput,
): Promise<Result<ApiBatchOutcome | (IssueRef & {parentId: string})>> {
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

	const idsResult = targetIds(input);
	if (isFail(idsResult)) return idsResult;

	if (!input.parentId === !input.boardId) {
		return failed('Provide parentId (a lane) or boardId, not both');
	}

	// A ticket arriving from another board enters that board's rules too, which
	// the agent last saw on assume, if at all.
	const rulesOf = (() => {
		const stateResult = getStateResult();
		if (isFail(stateResult)) return () => ({});

		const {nodes} = stateResult.value;
		const boardOf = (laneId: string | null | undefined) =>
			laneId ? nodes[laneId]?.parentNodeId : undefined;
		const targetBoard = input.boardId ?? boardOf(input.parentId);
		const crossesBoard = idsResult.value.some(
			id => boardOf(nodes[id]?.parentNodeId) !== targetBoard,
		);

		return () => ({
			...(input.parentId ? laneDescriptionOf(input.parentId) : {}),
			...(crossesBoard ? boardDescriptionOf(targetBoard) : {}),
		});
	})();

	const move = (id: string) =>
		moveOne(id, input, actorResult.value, stateBranchRootResult.value);

	if (!input.issueIds) {
		const moved = move(idsResult.value[0]!);
		if (isFail(moved)) return moved;

		return succeeded(moved.message, {...moved.value, ...rulesOf()});
	}

	const batch = batchResult('Moved', forEachTarget(idsResult.value, move));
	if (isFail(batch)) return batch;

	return succeeded(batch.message, {...batch.value, ...rulesOf()});
}

/** A ticket's own event log, oldest first, from materialized state so it holds mid-scrub. */
export const getIssueHistory = (
	issueId: string,
): Result<ApiIssueHistoryEntry[]> => {
	const stateResult = getStateResult();
	if (isFail(stateResult)) return stateResult;

	const issue = stateResult.value.nodes[issueId];
	if (!issue) return failed('Issue not found');

	return succeeded(
		'Read issue history',
		loggedEvents(issue.history, stateResult.value.eventLog).map(event => ({
			id: event.id,
			t: ulidTimeMs(event.id),
			action: event.action,
			label: describeEvent(event),
			...(event.action === 'move.node'
				? {parentId: (event.payload as {parent?: string}).parent}
				: {}),
			// Named from the registry by id, never the event; never loads the log.
			actor: identityOf(
				event.userId,
				stateResult.value.contributors[event.userId]?.name,
			),
		})),
	);
};

export const editIssueDescription = async (
	input: EditIssueDescriptionInput,
) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const issueResult = findWritableIssue(input.issueId);
	if (isFail(issueResult)) return issueResult;

	return writeDescription({
		node: issueResult.value,
		label: 'Issue description',
		max: MAX_DESCRIPTION_LENGTH,
		description: input.description,
		actor: ready.value.actor,
		stateBranchRoot: ready.value.boot.stateBranchRoot,
	});
};

export const editIssueTitle = async (input: EditIssueTitleInput) => {
	const ready = await bootedWithActorAndState(input.repoRoot);
	if (isFail(ready)) return ready;

	const issueResult = findWritableIssue(input.issueId);
	if (isFail(issueResult)) return issueResult;
	const issue = issueResult.value;

	const title = sanitizeInlineText(input.title);

	if (!title.trim()) {
		return failed('Issue title cannot be empty');
	}

	const overLongTitle = tooLong('Issue title', title, MAX_TITLE_LENGTH);
	if (overLongTitle) return failed(overLongTitle);

	if (issue.title === title) {
		return succeeded('No changes made', {
			id: input.issueId,
			ref: nodeRef(input.issueId),
			title,
		});
	}

	const event = {
		id: ulid(),
		...actorOf(ready.value.actor),
		action: 'edit.title',
		payload: {
			id: input.issueId,
			name: title,
		},
	} satisfies AppEvent<'edit.title'>;

	const results = materializeAndPersistAll(
		[event],
		ready.value.boot.stateBranchRoot,
	);

	if (isFail(results)) return failed(results.message);

	return succeeded('Edited issue title', {
		id: input.issueId,
		ref: nodeRef(input.issueId),
		title,
	});
};
