import {CmdKeywords} from '../../../../lib/command-line/cmd-keywords.js';
import {CommandContext, GuiCommand} from './command.model';

// The reasons a command cannot run, written once: every command that needs a
// ticket says the same thing about not having one.
const needsTicket = (context: CommandContext): string | null =>
	context.issue ? null : 'Open a ticket first';

const needsWrite = (context: CommandContext): string | null => {
	if (!context.connected) return 'Not connected';
	// The server refuses every mutation from a board checked out in the past, so
	// the palette says so rather than firing into a 409.
	if (context.scrubbing) return 'Read-only while viewing history';

	return null;
};

const needsWritableTicket = (context: CommandContext): string | null =>
	needsWrite(context) ?? needsTicket(context);

// needsWrite already covers a scrubbed timeline; this is the Closed board.
const needsWritableBoard = (context: CommandContext): string | null => {
	const held = needsWrite(context);
	if (held) return held;
	if (!context.board) return 'No board on screen';
	if (context.board.readonly) return 'This board is read-only';

	return null;
};

/**
 * Every command the GUI offers, in the order an empty palette lists them.
 * Named after the TUI's keywords where they mean the same; `gui:` is GUI-only.
 */
export const buildCommandRegistry = (): GuiCommand[] => [
	{
		id: CmdKeywords.NEW,
		title: 'New ticket',
		group: 'Board',
		keywords: ['create', 'add', 'issue'],
		unavailable: needsWrite,
		run: context => context.handlers.createIssue(),
	},
	{
		// Not the TUI's `filter`: this searches every board to open one ticket.
		id: 'gui:search',
		title: 'Search all tickets',
		group: 'Board',
		keywords: ['search', 'find', 'goto', 'jump', 'filter'],
		// Searches what has already arrived, so it works offline and in the past.
		unavailable: context =>
			context.tickets.length ? null : 'No tickets to search',
		// The whole project, matched down by the second step's own query — which
		// is what makes this a search rather than a list.
		getArguments: context =>
			context.tickets.map(ticket => ({
				id: ticket.id,
				title: ticket.title,
				// The ref is what somebody types when they know it, and the board
				// says which one they are about to be taken to.
				keywords: [ticket.ref],
				hint: `${ticket.boardTitle} · ${ticket.ref}`,
			})),
		// The board is read back off the ticket rather than carried on the
		// argument: an argument is a label and an id, and this needs a route.
		run: (context, argument) => {
			const ticket = context.tickets.find(one => one.id === argument?.id);

			if (ticket) context.handlers.openIssue(ticket.id, ticket.boardRef);
		},
	},
	{
		id: 'gui:swimlane',
		title: 'New swimlane',
		group: 'Board',
		keywords: ['column', 'lane', 'create'],
		unavailable: needsWrite,
		run: context => context.handlers.createSwimlane(),
	},
	{
		// The TUI's `:new board`; a palette has no modifiers.
		id: 'gui:board',
		title: 'New board',
		group: 'Board',
		keywords: ['create', 'add', 'project', 'another'],
		unavailable: needsWrite,
		run: context => context.handlers.createBoard(),
	},
	{
		// The TUI renames a board as `:rename` on it from the workspace; the GUI
		// only ever has one on screen, so the command needs no argument.
		id: 'gui:board:rename',
		title: 'Rename board',
		group: 'Board',
		keywords: ['title', 'edit', 'name'],
		unavailable: needsWritableBoard,
		run: context => context.handlers.renameBoard(),
	},
	{
		id: 'gui:board:details',
		title: 'Board details',
		group: 'Board',
		keywords: ['description', 'rules', 'conventions', 'instructions', 'about'],
		unavailable: context => (context.board ? null : 'No board on screen'),
		run: context => context.handlers.openBoardDetails(),
	},
	{
		id: CmdKeywords.COMMENT,
		title: 'Comment on ticket',
		group: 'Ticket',
		unavailable: needsWritableTicket,
		run: context => {
			if (context.issue) context.handlers.commentOnIssue(context.issue.id);
		},
	},
	{
		id: CmdKeywords.TAG,
		title: 'Add a tag',
		group: 'Ticket',
		keywords: ['label'],
		unavailable: needsWritableTicket,
		// Only tags the ticket does not already carry: the second step should
		// offer what it can actually do.
		getArguments: context => {
			const held = new Set(context.issue?.tags.map(tag => tag.id));

			return context.tags
				.filter(tag => !held.has(tag.id))
				.map(tag => ({id: tag.id, title: tag.name, color: tag.color}));
		},
		// The mutation takes a name and creates the tag if it is new, which is
		// what makes `:tag urgent` work on a board that has never had one.
		freeTextArgument: query =>
			query.trim() ? {id: `new:${query.trim()}`, title: query.trim()} : null,
		run: (context, argument) => {
			if (context.issue && argument) {
				context.handlers.addIssueTag(context.issue.id, argument.title);
			}
		},
	},
	{
		id: CmdKeywords.UNTAG,
		title: 'Remove a tag',
		group: 'Ticket',
		keywords: ['label'],
		unavailable: context =>
			needsWritableTicket(context) ??
			(context.issue?.tags.length ? null : 'This ticket has no tags'),
		getArguments: context =>
			(context.issue?.tags ?? []).map(tag => ({
				id: tag.id,
				title: tag.name,
				color: tag.color,
			})),
		run: (context, argument) => {
			if (context.issue && argument) {
				context.handlers.removeIssueTag(context.issue.id, argument.id);
			}
		},
	},
	{
		id: CmdKeywords.TRANSFER,
		title: 'Move to board',
		group: 'Ticket',
		keywords: ['transfer', 'board'],
		unavailable: context =>
			needsWritableTicket(context) ??
			(context.issue?.isClosed ? 'Reopen it first' : null),
		getArguments: context =>
			context.boards
				.filter(
					board =>
						!board.readonly &&
						board.lanes.length > 0 &&
						board.id !== context.board?.id,
				)
				.map(board => ({id: board.id, title: board.title})),
		getNextArguments: (context, picked) => {
			const lanes =
				context.boards.find(board => board.id === picked.id)?.lanes ?? [];
			const namesake = context.issueLaneTitle?.trim().toLowerCase();
			const same = lanes.find(
				lane => lane.title.trim().toLowerCase() === namesake,
			);

			// The same-named lane first, where the MCP lands a ticket too.
			return same
				? [{...same, hint: 'Same lane'}, ...lanes.filter(lane => lane !== same)]
				: lanes;
		},
		run: (context, argument) => {
			if (argument) context.handlers.moveToLane(argument.id);
		},
	},
	{
		id: CmdKeywords.GOAL,
		title: 'Put in a goal',
		group: 'Ticket',
		keywords: ['outcome', 'epic', 'milestone', 'group'],
		unavailable: needsWritableTicket,
		getArguments: context =>
			context.goals
				.filter(goal => goal.id !== context.issue?.goal?.id)
				.map(goal => ({
					id: goal.id,
					title: goal.name,
					color: goal.color,
					hint: goal.closed
						? `Closed ${goal.done}/${goal.total}`
						: `${goal.done}/${goal.total}`,
				})),
		// Sent as a name, which the server finds or makes a goal of, as `:goal`
		// does in the terminal.
		freeTextArgument: query =>
			query.trim() ? {id: `new:${query.trim()}`, title: query.trim()} : null,
		run: (context, argument) => {
			if (!context.issue || !argument) return;
			context.handlers.setIssueGoal(
				context.issue.id,
				argument.id.startsWith('new:') ? argument.title : argument.id,
			);
		},
	},
	{
		id: CmdKeywords.UNGOAL,
		title: 'Take out of its goal',
		group: 'Ticket',
		keywords: ['outcome', 'epic', 'milestone'],
		unavailable: context =>
			needsWritableTicket(context) ??
			(context.issue?.goal ? null : 'This ticket is in no goal'),
		run: context => {
			if (context.issue) context.handlers.setIssueGoal(context.issue.id, null);
		},
	},
	{
		id: 'gui:goals',
		title: 'Manage goals',
		group: 'Board',
		keywords: ['goal', 'rename', 'remove', 'add', 'outcome', 'epic'],
		unavailable: needsWrite,
		run: context => context.handlers.manageGoals(),
	},
	{
		id: CmdKeywords.ASSIGN,
		title: 'Assign someone',
		group: 'Ticket',
		keywords: ['owner', 'who'],
		unavailable: needsWritableTicket,
		getArguments: context => {
			const assigned = new Set(context.issue?.assignees.map(user => user.id));

			return context.contributors
				.filter(person => !person.isRemoved && !assigned.has(person.id))
				.map(person => ({
					id: person.id,
					title: person.name,
					color: person.color,
					hint: person.isSelf ? 'You' : undefined,
				}));
		},
		run: (context, argument) => {
			if (context.issue && argument) {
				context.handlers.addIssueAssignee(context.issue.id, argument.id);
			}
		},
	},
	{
		id: CmdKeywords.UNASSIGN,
		title: 'Unassign someone',
		group: 'Ticket',
		unavailable: context =>
			needsWritableTicket(context) ??
			(context.issue?.assignees.length ? null : 'Nobody is assigned'),
		getArguments: context =>
			(context.issue?.assignees ?? []).map(user => ({
				id: user.id,
				title: user.name,
				color: user.color,
			})),
		run: (context, argument) => {
			if (context.issue && argument) {
				context.handlers.removeIssueAssignee(context.issue.id, argument.id);
			}
		},
	},
	{
		id: CmdKeywords.CLOSE_ISSUE,
		title: 'Close ticket',
		group: 'Ticket',
		keywords: ['done', 'resolve'],
		unavailable: context =>
			needsWritableTicket(context) ??
			(context.issue?.isClosed ? 'Already closed' : null),
		run: context => {
			if (context.issue) context.handlers.closeIssue(context.issue.id);
		},
	},
	{
		id: CmdKeywords.RE_OPEN_ISSUE,
		title: 'Reopen ticket',
		group: 'Ticket',
		unavailable: context =>
			needsWritableTicket(context) ??
			(context.issue?.isClosed ? null : 'This ticket is open'),
		run: context => {
			if (context.issue) context.handlers.reopenIssue(context.issue.id);
		},
	},
	{
		// The TUI yanks a node's reference to the clipboard; the GUI's equivalent
		// of "the thing you would paste" is the ticket ref.
		id: CmdKeywords.YANK,
		title: 'Copy ticket reference',
		group: 'Ticket',
		keywords: ['yank', 'clipboard', 'ref'],
		unavailable: needsTicket,
		run: context => {
			if (context.issue) context.handlers.copyRef(context.issue.ref);
		},
	},
	{
		id: CmdKeywords.SYNC,
		title: 'Sync with the remote',
		group: 'Board',
		keywords: ['push', 'pull', 'git'],
		unavailable: context => (context.connected ? null : 'Not connected'),
		run: context => context.handlers.sync(),
	},
	{
		// The TUI's `:config repoConnect` and `:config repoDisconnect`. Stays open
		// while history is scrubbed.
		id: 'gui:repos',
		title: 'Connect repo',
		group: 'Board',
		keywords: [
			'repository',
			'repositories',
			'repos',
			'connected',
			'link',
			'git',
			'commits',
			'remote',
		],
		unavailable: context => (context.connected ? null : 'Not connected'),
		run: context => context.handlers.openRepos(),
	},
	{
		// The same panel at its top: who the viewer is, and what this machine
		// does on its own.
		id: 'gui:settings',
		title: 'Settings',
		group: 'Board',
		keywords: [
			'identity',
			'sync',
			'autosync',
			'git addresses',
			'claim',
			'profile',
			'preferences',
		],
		unavailable: context => (context.connected ? null : 'Not connected'),
		run: context => context.handlers.openSettings(),
	},
	{
		// The TUI replays the log into the terminal; here it is the player that
		// already exists, over the window the scrubber is showing.
		id: CmdKeywords.REPLAY,
		title: 'Play the board back',
		group: 'History',
		keywords: ['replay', 'theatre', 'movie'],
		unavailable: context => (context.connected ? null : 'Not connected'),
		run: context => context.handlers.startTheatre(),
	},
	{
		id: 'gui:live',
		title: 'Return to live',
		group: 'History',
		keywords: ['now', 'present', 'exit history'],
		unavailable: context =>
			context.scrubbing ? null : 'The board is already live',
		run: context => context.handlers.returnToLive(),
	},
	{
		id: 'gui:log',
		title: 'Toggle the event log',
		group: 'View',
		keywords: ['history', 'panel'],
		unavailable: () => null,
		run: context => context.handlers.toggleLog(),
	},
	{
		id: 'gui:density',
		title: 'Dense cards',
		group: 'View',
		keywords: ['density', 'wide', 'compact', 'rows'],
		unavailable: () => null,
		run: context => context.handlers.toggleCardDensity(),
	},
	{
		id: 'gui:density:lines',
		title: 'Dense cards: one or two title lines',
		group: 'View',
		keywords: ['density', 'clamp', 'title'],
		unavailable: () => null,
		run: context => context.handlers.toggleDenseTitleLines(),
	},
];

// Unavailable last, available first — the TUI palette's rule, kept because
// hiding a command teaches nobody that it exists.
export const commandRank =
	(context: CommandContext) =>
	(command: GuiCommand): number =>
		command.unavailable(context) === null ? 0 : 1;
