// Tickets' state at a commit, from every committed event or a chosen subset.
// Writes the state store: runs only in the replay child, never the server.

import {createHash} from 'node:crypto';
import {
	decodeReconstructedEvents,
	materializeAll,
	partitionMaterializeResults,
} from '../board/board-log.js';
import {CLOSED_SWIMLANE_ID} from '../board/static-ids.js';
import type {AppEvent} from '../board/board-events.model.js';
import {sortEventsIndexed, variantKey} from '../event/event-order.js';
import {ENVELOPE_KEYS, type ReconstructedEvent} from '../event/event-parse.js';
import {failed, isFail, Result, succeeded} from '../model/result-types.js';
import {nodeRepo} from '../repository/node-repo.js';
import {getState} from '../state/state.js';
import {readCommittedEntries, variantIdOf} from './committed-log.js';

const GENESIS = 'init.workspace';

export type ReplayInput = {
	// A full commit sha: a branch could move between provenance and replay.
	ref: string;
	tickets: string[];
	actors?: string[];
	include?: string[];
	exclude?: string[];
};

export type ReplayedTicket = {
	id: string;
	// Not on the replayed board, as when its creation is left out.
	missing?: boolean;
	deleted?: boolean;
	closed?: boolean;
	title?: string;
	description?: string;
	tags?: string[];
	lane?: {id: string; title: string};
	board?: {id: string; title: string};
	// The last applied event that changed its lane, as `id@variant`.
	placedBy?: string | null;
};

export type ReplayAnswer = {
	ref: string;
	// What `actors`, `include` and `exclude` chose; absent for a full replay.
	selected?: {count: number; digest: string};
	tickets: ReplayedTicket[];
};

export const FULL_SHA = /^[0-9a-f]{40}$/;

type OrderedLog = {
	sha: string;
	sorted: ReconstructedEvent[];
	// Every copy of each id whose copies differ, the placed one first.
	variants: Map<string, ReconstructedEvent[]>;
	// `id@variant` per entry of `sorted`, computed on first need.
	variantIds: string[] | null;
};

// One commit's ordered log, and a few recent answers.
let held: OrderedLog | null = null;
const ANSWERS_KEPT = 8;
const answers = new Map<string, ReplayAnswer>();

const orderedLog = async (
	root: string,
	sha: string,
): Promise<Result<OrderedLog>> => {
	if (held?.sha === sha) return succeeded('Held ordered log', held);

	const entries = await readCommittedEntries(root, sha);
	if (isFail(entries)) return entries;

	const {sorted, conflicts} = sortEventsIndexed(entries.value, GENESIS);
	const conflicting = new Set(conflicts);
	const variants = new Map<string, ReconstructedEvent[]>();
	for (const entry of sorted) {
		if (conflicting.has(entry.id[0])) variants.set(entry.id[0], [entry]);
	}
	for (const entry of entries.value) {
		const copies = variants.get(entry.id[0]);
		if (!copies) continue;
		const key = variantKey(entry);
		if (!copies.some(copy => variantKey(copy) === key)) copies.push(entry);
	}

	held = {sha, sorted, variants, variantIds: null};
	return succeeded('Ordered committed log', held);
};

const variantIdsOf = (log: OrderedLog): string[] =>
	(log.variantIds ??= log.sorted.map(variantIdOf));

const actionOf = (entry: ReconstructedEvent): string | undefined => {
	const keys = Object.keys(entry).filter(key => !ENVELOPE_KEYS.has(key));
	return keys.length === 1 ? keys[0] : undefined;
};

// Ids named bare, and variants named `id@hash`, of a caller's list.
const namedIn = (names: string[] = []) => {
	const ids = new Set<string>();
	const variants = new Set<string>();
	for (const name of names) {
		if (name.includes('@')) variants.add(name);
		else ids.add(name);
	}
	return (id: string, variantId: () => string) =>
		ids.has(id) || (variants.size > 0 && variants.has(variantId()));
};

type Selection = {
	entries: ReconstructedEvent[];
	variantIds: Map<string, string>;
	selected?: {count: number; digest: string};
};

// In the full order, never re-sorted: a subset's parents are often left out.
const select = (log: OrderedLog, input: ReplayInput): Selection => {
	if (!input.actors && !input.include && !input.exclude) {
		return {entries: log.sorted, variantIds: new Map()};
	}
	const ids = variantIdsOf(log);

	const actors = new Set(input.actors ?? []);
	const included = namedIn(input.include);
	const excluded = namedIn(input.exclude);
	const chosen = (entry: ReconstructedEvent, variantId: () => string) =>
		(actors.has(entry.userId) || included(entry.id[0], variantId)) &&
		!excluded(entry.id[0], variantId);

	const entries: ReconstructedEvent[] = [];
	const variantIds = new Map<string, string>();
	const digestKeys: string[] = [];

	log.sorted.forEach((entry, index) => {
		const id = entry.id[0];
		const copies = log.variants.get(id);
		// The placed copy first, then the others: one of them may be the trusted.
		const candidates = copies
			? copies.map(copy => ({copy, variantId: () => variantIdOf(copy)}))
			: [{copy: entry, variantId: () => ids[index]!}];
		const pick = candidates.find(({copy, variantId}) =>
			chosen(copy, variantId),
		);

		if (pick) {
			const variantId = pick.variantId();
			entries.push(pick.copy);
			variantIds.set(id, variantId);
			digestKeys.push(variantId);
		} else if (actionOf(entry) === GENESIS) {
			// No state exists without it.
			entries.push(entry);
		}
	});

	digestKeys.sort();
	return {
		entries,
		variantIds,
		selected: {
			count: digestKeys.length,
			digest: createHash('sha1').update(digestKeys.join('\n')).digest('hex'),
		},
	};
};

const LANE_ACTIONS = new Set([
	'add.issue',
	'move.node',
	'close.issue',
	'reopen.issue',
]);

// The last applied event naming this ticket that changed its lane. Read from
// the replayed log, so a replay started from a snapshot would need it kept.
const placingEvent = (ticketId: string): string | null => {
	const {nodes, eventLog} = getState();
	let lane: string | null = null;
	let placing: string | null = null;

	for (const position of nodes[ticketId]?.history?.logged ?? []) {
		const event = eventLog[position] as AppEvent | undefined;
		if (!event || !LANE_ACTIONS.has(event.action)) continue;
		const {id, parent} = event.payload as {id?: string; parent?: string};
		if (id !== ticketId || !parent || parent === lane) continue;
		lane = parent;
		placing = event.id;
	}
	return placing;
};

const project = (ticketId: string): ReplayedTicket => {
	const {nodes} = getState();
	const ticket = nodes[ticketId];
	if (!ticket || ticket.context !== 'TICKET') {
		return {id: ticketId, missing: true};
	}

	const lane = ticket.parentNodeId ? nodes[ticket.parentNodeId] : undefined;
	const board = lane?.parentNodeId ? nodes[lane.parentNodeId] : undefined;
	const props = ticket.props as {description?: string; tags?: string[]};
	const placing = placingEvent(ticketId);

	return {
		id: ticketId,
		...(ticket.isDeleted ? {deleted: true} : {}),
		...(lane?.id === CLOSED_SWIMLANE_ID ? {closed: true} : {}),
		title: ticket.title,
		description: props.description ?? '',
		tags: (props.tags ?? [])
			.map(tag => nodeRepo.getTag(tag)?.name)
			.filter((name): name is string => Boolean(name))
			.sort(),
		...(lane ? {lane: {id: lane.id, title: lane.title}} : {}),
		...(board ? {board: {id: board.id, title: board.title}} : {}),
		placedBy: placing,
	};
};

// Placing events named as `id@variant`: the subset's copy, else the placed one.
const nameVariants = (
	tickets: ReplayedTicket[],
	log: OrderedLog,
	variantIds: Map<string, string>,
): void => {
	const wanted = new Set(
		tickets.flatMap(({placedBy}) =>
			placedBy && !variantIds.has(placedBy) ? [placedBy] : [],
		),
	);
	if (wanted.size > 0) {
		for (const entry of log.sorted) {
			if (wanted.has(entry.id[0])) {
				variantIds.set(entry.id[0], variantIdOf(entry));
			}
		}
	}
	for (const ticket of tickets) {
		if (ticket.placedBy) ticket.placedBy = variantIds.get(ticket.placedBy);
	}
};

export const replayTickets = async (
	root: string,
	input: ReplayInput,
): Promise<Result<ReplayAnswer>> => {
	if (!FULL_SHA.test(input.ref)) {
		return failed('ref must be a full commit sha, as provenance returns it');
	}

	const key = JSON.stringify(input);
	const known = answers.get(key);
	if (known) return succeeded('Replayed tickets, unchanged', known);

	const log = await orderedLog(root, input.ref);
	if (isFail(log)) return log;

	const selection = select(log.value, input);
	const decoded = decodeReconstructedEvents(selection.entries);
	if (isFail(decoded)) return decoded;

	const {fatal} = partitionMaterializeResults(materializeAll(decoded.value));
	if (fatal.length > 0) {
		return failed(fatal.map(({message}) => message).join(', '));
	}

	const tickets = input.tickets.map(project);
	nameVariants(tickets, log.value, selection.variantIds);

	const answer: ReplayAnswer = {
		ref: input.ref,
		...(selection.selected ? {selected: selection.selected} : {}),
		tickets,
	};

	answers.set(key, answer);
	if (answers.size > ANSWERS_KEPT) {
		answers.delete(answers.keys().next().value!);
	}
	return succeeded('Replayed tickets', answer);
};
