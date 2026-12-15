import {MIN_AUTO_SYNC_INTERVAL_MS} from '../config/auto-sync-interval.js';
import {listRecentProjects} from '../config/recent-projects.js';
import {isFail} from '../model/result-types.js';
import {
	getUserSetupStatus,
	isRepositoryInitialized,
} from '../config/setup-utils.js';
import {AppState} from '../model/app-state.model.js';
import {
	AnyContext,
	isBoardNode,
	isSwimlaneNode,
	isTicketNode,
	NavNodeCtx,
	Swimlane,
	Ticket,
} from '../model/context.model.js';
import {nodeRepo} from '../repository/node-repo.js';
import {getState} from '../state/state.js';
import {TAGS_DEFAULT} from '../static/default-tags.js';
import {
	getTicketAssignees,
	getTicketTags,
	ticketAssigneesFromBreadCrumb,
	ticketTagsFromBreadCrumb,
} from '../utils/ticket.utils.js';
import {CmdKeyword, CmdKeywords} from './cmd-keywords.js';
import {
	boardGoals,
	getTicketGoal,
	goalsOpenFirst,
	isTicketClosed,
} from '../utils/goal.utils.js';
import {generatePeekOffsetHints} from './validate-date.js';
import {laneRules, rulesLacking} from '../utils/lane-rules.js';

const EDITABLE_NODES: AnyContext[] = ['BOARD', 'TICKET', 'SWIMLANE', 'COMMENT'];

export const ConfigModifiers = {
	EDITOR: 'editor',
	VIEW: 'view',
	USERNAME: 'username',
	EMAILS: 'emails',
	EMAILS_UNCLAIM: 'emails-unclaim',
	AUTOSYNC: 'autoSync',
	SYNC_DEBOUNCE_MS: 'syncDebounceMs',
	ATTACHMENT_MAX_KB: 'attachmentMaxKb',
	REPO_CLONE_MAX_MB: 'repoCloneMaxMb',
	LOG_LEVEL: 'logLevel',
	REPO_CONNECT: 'repoConnect',
	REPO_DISCONNECT: 'repoDisconnect',
} as const;

export type ConfigModifier =
	(typeof ConfigModifiers)[keyof typeof ConfigModifiers];

export const EditModifiers = {
	TITLE: 'title',
	DESCRIPTION: 'description',
	COMMENT: 'comment',
} as const;

export type EditModifier = (typeof EditModifiers)[keyof typeof EditModifiers];

export const YankModifiers = {
	REF: 'ref',
	TITLE: 'title',
	DESCRIPTION: 'description',
	TAGS: 'tags',
	ASSIGNEES: 'assignees',
} as const;

export type YankModifier = (typeof YankModifiers)[keyof typeof YankModifiers];

export const CONFIG_MODIFIERS = [
	ConfigModifiers.EDITOR,
	ConfigModifiers.VIEW,
	ConfigModifiers.USERNAME,
	ConfigModifiers.EMAILS,
	ConfigModifiers.EMAILS_UNCLAIM,
	ConfigModifiers.AUTOSYNC,
	ConfigModifiers.SYNC_DEBOUNCE_MS,
	ConfigModifiers.ATTACHMENT_MAX_KB,
	ConfigModifiers.LOG_LEVEL,
	ConfigModifiers.REPO_CONNECT,
	ConfigModifiers.REPO_DISCONNECT,
	ConfigModifiers.REPO_CLONE_MAX_MB,
];

// Which edit modifiers are valid depends on what is selected.
export const getEditModifiers = (
	selectedContext: AnyContext | undefined = getState().selectedNode?.context,
): EditModifier[] => {
	switch (selectedContext) {
		case 'TICKET':
		case 'BOARD':
		case 'SWIMLANE':
			return [EditModifiers.TITLE, EditModifiers.DESCRIPTION];
		case 'COMMENT':
			return [EditModifiers.COMMENT];
		default:
			return [];
	}
};

export const AUTOSYNC_DEBOUNCE_HINTS = [
	String(MIN_AUTO_SYNC_INTERVAL_MS),
	'5000',
	'15000',
	'30000',
	'60000',
];

export const ATTACHMENT_MAX_KB_HINTS = ['250', '500', '1000'];

export const REPO_CLONE_MAX_MB_HINTS = ['512', '2048', '8192'];

// Suggested playback windows for `:replay <when> <duration>`. Ordered shortest
// first so the inline completion lands on the most likely choice.
export const REPLAY_DURATION_HINTS = ['10s', '20s', '30s', '45s'];

export type CommandMap = {
	[K in keyof typeof NavNodeCtx]: (typeof CmdKeywords)[keyof typeof CmdKeywords][];
};

const GLOBAL_COMMANDS = [
	CmdKeywords.EXIT,
	CmdKeywords.SYNC,
	CmdKeywords.HELP,
	CmdKeywords.EXPORT,
	CmdKeywords.CONFIG,
	CmdKeywords.SETUP,
	CmdKeywords.YANK,
];

const EDIT_COMMANDS = [
	CmdKeywords.NEW,
	CmdKeywords.EDIT,
	CmdKeywords.DELETE,
	CmdKeywords.MOVE,
];

const TICKET_COMMANDS = [
	CmdKeywords.TAG,
	CmdKeywords.UNTAG,
	CmdKeywords.GOAL,
	CmdKeywords.UNGOAL,
	CmdKeywords.TRANSFER,
	CmdKeywords.ASSIGN,
	CmdKeywords.UNASSIGN,
	CmdKeywords.CLOSE_ISSUE,
	CmdKeywords.RE_OPEN_ISSUE,
	CmdKeywords.EDIT,
	CmdKeywords.COMMENT,
];

const LANE_COMMANDS = [CmdKeywords.RULE, CmdKeywords.UNRULE];

const PRESENTATION_COMMANDS = [
	CmdKeywords.FILTER,
	CmdKeywords.PEEK,
	CmdKeywords.REPLAY,
];

const COMMANDS_BY_CONTEXT: CommandMap = {
	WORKSPACE: [...GLOBAL_COMMANDS, ...EDIT_COMMANDS],
	BOARD: [
		...PRESENTATION_COMMANDS,
		...GLOBAL_COMMANDS,
		...EDIT_COMMANDS,
		...LANE_COMMANDS,
	],
	SWIMLANE: [
		...PRESENTATION_COMMANDS,
		...GLOBAL_COMMANDS,
		...EDIT_COMMANDS,
		...LANE_COMMANDS,
	],
	TICKET: [...GLOBAL_COMMANDS, ...EDIT_COMMANDS, ...TICKET_COMMANDS],
	FIELD: [...GLOBAL_COMMANDS, ...TICKET_COMMANDS],
	FIELD_LIST: [...GLOBAL_COMMANDS, ...TICKET_COMMANDS],
	TEXT: [...GLOBAL_COMMANDS],
	COMMENT: [CmdKeywords.EDIT, CmdKeywords.DELETE, CmdKeywords.YANK],
};

const getNewModifiers = (context: AnyContext): string[] => {
	if (context === 'WORKSPACE') return ['board'];

	return ['issue', 'swimlane', 'board'];
};

// The ticket in scope: selected, or anywhere up the breadcrumb.
export const ticketInScope = ({
	breadCrumb,
	selectedNode,
}: Pick<AppState, 'breadCrumb' | 'selectedNode'>): Ticket | undefined =>
	[...breadCrumb, selectedNode].find(
		(node): node is Ticket => node != null && isTicketNode(node),
	);

/** The lane selected, or the one the selection stands in. */
export const laneInScope = (): Swimlane | undefined => {
	const {breadCrumb = [], selectedNode} = getState();
	return [selectedNode, ...[...breadCrumb].reverse()].find(
		(node): node is Swimlane => node != null && isSwimlaneNode(node),
	);
};

/** The project's goals by name, the board in scope's first. */
export const goalNamesInScope = (): string[] => {
	const {breadCrumb = [], selectedNode} = getState();
	const board = [...breadCrumb, selectedNode].find(
		node => node?.context === 'BOARD',
	);
	const shown = board ? boardGoals(board.id) : [];
	return [
		...shown,
		...goalsOpenFirst().filter(goal => !shown.includes(goal)),
	].map(goal => goal.name);
};

// Boards a ticket can be sent to: writable, with a lane to land in, and not the
// one on screen.
export const transferBoardNames = (): string[] => {
	const {breadCrumb = [], selectedNode, nodes} = getState();
	const all = Object.values(nodes ?? {});
	const here = [...breadCrumb, selectedNode].find(
		node => node?.context === 'BOARD',
	);
	const withLanes = new Set(
		all
			.filter(node => isSwimlaneNode(node) && !node.isDeleted && !node.readonly)
			.map(lane => lane.parentNodeId),
	);

	return all
		.filter(
			node =>
				isBoardNode(node) &&
				!node.isDeleted &&
				!node.readonly &&
				withLanes.has(node.id) &&
				node.id !== here?.id,
		)
		.map(board => board.title);
};

// `description` is offered whenever a ticket is in scope, even from a descendant node.
const getEditModifiersInScope = ({
	selectedNode,
	breadCrumb,
}: Pick<AppState, 'selectedNode' | 'breadCrumb'>): EditModifier[] => {
	const modifiers = getEditModifiers(selectedNode?.context);

	if (!ticketInScope({breadCrumb, selectedNode})) return modifiers;

	return modifiers.includes(EditModifiers.DESCRIPTION)
		? modifiers
		: [...modifiers, EditModifiers.DESCRIPTION];
};

// `yank` copies from the ticket in scope, else the selected node; fields only when present.
const getYankModifiers = ({
	selectedNode,
	breadCrumb,
}: Pick<AppState, 'selectedNode' | 'breadCrumb'>): YankModifier[] => {
	const ticket = ticketInScope({breadCrumb, selectedNode});

	if (!ticket) {
		return selectedNode ? [YankModifiers.REF, YankModifiers.TITLE] : [];
	}

	return [
		YankModifiers.REF,
		YankModifiers.TITLE,
		...(ticket.props?.description?.trim() ? [YankModifiers.DESCRIPTION] : []),
		...(getTicketTags(ticket).length > 0 ? [YankModifiers.TAGS] : []),
		...(getTicketAssignees(ticket).length > 0 ? [YankModifiers.ASSIGNEES] : []),
	];
};

// Numbers first: they are what the init screen tells the user to type.
export const getOpenProjectModifiers = (): string[] => {
	const recentResult = listRecentProjects({exclude: process.cwd()});
	if (isFail(recentResult)) return [];

	return [
		...recentResult.value.map((_, index) => String(index + 1)),
		...recentResult.value.map(entry => entry.root),
	];
};

const getAvailableBaseCommands = ({
	selectedNode,
	readOnly,
	breadCrumb,
}: Pick<
	AppState,
	'selectedNode' | 'readOnly' | 'breadCrumb'
>): CmdKeyword[] => {
	const {isSetupDone} = getUserSetupStatus();
	if (!isSetupDone) {
		return [CmdKeywords.HELP, CmdKeywords.CONFIG];
	}

	if (!isRepositoryInitialized()) {
		return [
			CmdKeywords.HELP,
			CmdKeywords.INIT,
			CmdKeywords.OPEN,
			CmdKeywords.SETUP,
			CmdKeywords.EXIT,
		];
	}

	if (readOnly) {
		return [
			CmdKeywords.HELP,
			CmdKeywords.PEEK,
			CmdKeywords.REPLAY,
			CmdKeywords.EXPORT,
			CmdKeywords.CONFIG,
			CmdKeywords.YANK,
			CmdKeywords.EXIT,
		];
	}

	const selectedContext = selectedNode?.context;
	const selectedIsEditable =
		selectedContext && EDITABLE_NODES.includes(selectedContext);

	const commandsInBreadcrumbContext = [
		...new Set(
			[...breadCrumb, selectedNode]
				.map(c => c?.context)
				.flatMap(c => (c ? COMMANDS_BY_CONTEXT[c] : [])),
		),
	];

	const ticket = ticketInScope({breadCrumb, selectedNode});

	return commandsInBreadcrumbContext.filter(command => {
		if (command === CmdKeywords.MOVE) {
			return false;
		}

		// Nothing to copy from without a scoped ticket or a selection.
		if (command === CmdKeywords.YANK) {
			return Boolean(ticket ?? selectedNode);
		}

		// `edit` can target the ticket in scope (e.g. `edit description`) even
		// when the selected descendant node is not itself directly editable.
		if (command === CmdKeywords.EDIT) {
			return selectedIsEditable || Boolean(ticket);
		}

		if (command === CmdKeywords.DELETE) {
			return selectedIsEditable;
		}

		// Hide the inverse commands when there is nothing to undo.
		if (command === CmdKeywords.UNTAG) {
			return Boolean(ticket && getTicketTags(ticket).length > 0);
		}

		if (command === CmdKeywords.UNGOAL) {
			return Boolean(ticket && getTicketGoal(ticket));
		}

		// On a card in a lane: from inside the ticket it would leave the view behind.
		if (command === CmdKeywords.TRANSFER) {
			return (
				Boolean(selectedNode && isTicketNode(selectedNode)) &&
				transferBoardNames().length > 0
			);
		}

		if (command === CmdKeywords.RULE) {
			const lane = laneInScope();
			return Boolean(lane && !lane.readonly);
		}

		if (command === CmdKeywords.UNRULE) {
			const lane = laneInScope();
			return Boolean(lane && !lane.readonly && laneRules(lane).length > 0);
		}

		if (command === CmdKeywords.UNASSIGN) {
			return Boolean(ticket && getTicketAssignees(ticket).length > 0);
		}

		if (command === CmdKeywords.RE_OPEN_ISSUE) {
			return Boolean(ticket && isTicketClosed(ticket));
		}

		if (command === CmdKeywords.CLOSE_ISSUE) {
			return Boolean(ticket && !isTicketClosed(ticket));
		}

		return true;
	});
};

export const getCmdModifiers = (
	keyword: CmdKeyword,
	{
		contextNode,
		selectedNode,
		readOnly,
		breadCrumb,
	}: Pick<
		AppState,
		'selectedNode' | 'readOnly' | 'breadCrumb' | 'contextNode'
	> = getState(),
): string[] => {
	const currentContext = contextNode.context ?? 'WORKSPACE';

	const modifiers: Partial<Record<CmdKeyword, string[]>> = {
		[CmdKeywords.NONE]: getAvailableBaseCommands({
			breadCrumb,
			readOnly,
			selectedNode,
		}),

		[CmdKeywords.EXIT]: ['confirm'],
		[CmdKeywords.EXPORT]: [],
		[CmdKeywords.SYNC]: [],
		[CmdKeywords.INIT]: [],
		[CmdKeywords.SETUP]: [],
		// Reads the registry, so only when this is the command being completed.
		[CmdKeywords.OPEN]:
			keyword === CmdKeywords.OPEN ? getOpenProjectModifiers() : [],
		[CmdKeywords.HELP]: [],

		[CmdKeywords.PEEK]: [...generatePeekOffsetHints(), 'now', 'prev', 'next'],

		// Replay only takes a historical start point (date/offset); `now`/`prev`/
		// `next` are momentary peeks with nothing to play forward.
		[CmdKeywords.REPLAY]: [...generatePeekOffsetHints()],

		[CmdKeywords.EDIT]: getEditModifiersInScope({selectedNode, breadCrumb}),

		[CmdKeywords.YANK]: getYankModifiers({selectedNode, breadCrumb}),

		[CmdKeywords.COMMENT]: [],

		[CmdKeywords.DELETE]: ['confirm'],
		[CmdKeywords.RE_OPEN_ISSUE]: ['confirm'],
		[CmdKeywords.CLOSE_ISSUE]: ['confirm'],

		[CmdKeywords.MOVE]: [
			'start',
			'confirm',
			'next',
			'previous',
			'jump-next',
			'jump-previous',
			'to-next',
			'to-previous',
			'cancel',
		],

		[CmdKeywords.FILTER]: [
			'tag',
			'goal',
			'assignee',
			'actor',
			'description',
			'title',
			'ref',
			'clear',
		],

		[CmdKeywords.TAG]: [
			...new Set([...Object.keys(TAGS_DEFAULT), ...nodeRepo.getExistingTags()]),
		],

		[CmdKeywords.UNTAG]: [
			...(ticketTagsFromBreadCrumb()?.value?.map(({name}) => name) ?? []),
		],

		[CmdKeywords.GOAL]: goalNamesInScope(),

		[CmdKeywords.TRANSFER]: transferBoardNames(),

		[CmdKeywords.RULE]: (() => {
			const lane = laneInScope();
			return lane ? rulesLacking(lane) : [];
		})(),

		[CmdKeywords.UNRULE]: (() => {
			const lane = laneInScope();
			return lane ? laneRules(lane) : [];
		})(),

		[CmdKeywords.UNASSIGN]: [
			...(ticketAssigneesFromBreadCrumb()?.value?.map(({name}) => name) ?? []),
		],

		[CmdKeywords.ASSIGN]: nodeRepo.getExistingAssignees(),

		[CmdKeywords.NEW]: getNewModifiers(currentContext),

		[CmdKeywords.CONFIG]: [...CONFIG_MODIFIERS],
	};

	return modifiers[keyword] ?? [];
};
