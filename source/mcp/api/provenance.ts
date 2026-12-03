// Read-only answers for a consumer that trusts only some changes: which
// commits carried each event, and what tickets look like from a chosen set.
// epiq holds no trust policy: the consumer verifies commits and chooses.

import {getStateBranchRoot} from '../../git/git-storage.js';
import {
	failed,
	isFail,
	Result,
	succeeded,
} from '../../lib/model/result-types.js';
import {
	eventProvenance,
	type EventProvenance,
} from '../../lib/provenance/event-provenance.js';
import {replayInChild} from '../../lib/provenance/replay-process.js';
import {
	FULL_SHA,
	type ReplayAnswer,
} from '../../lib/provenance/ticket-replay.js';
import {resolveRepoRoot} from './boot.js';

type RepoRootInput = {repoRoot?: string};

const stateRootOf = (repoRoot?: string): Result<string> => {
	const root = resolveRepoRoot(repoRoot);
	return isFail(root) ? root : getStateBranchRoot({repoRoot: root.value});
};

export const traceEventProvenance = async (
	input: RepoRootInput & {ref: string; since?: string},
): Promise<Result<EventProvenance & {clone: string}>> => {
	const root = stateRootOf(input.repoRoot);
	if (isFail(root)) return failed(root.message);

	const traced = await eventProvenance(root.value, input);
	if (isFail(traced)) return traced;

	return succeeded(traced.message, {...traced.value, clone: root.value});
};

export const replayTicketState = async (
	input: RepoRootInput & {
		ref: string;
		ticketIds: string[];
		actorIds?: string[];
		include?: string[];
		exclude?: string[];
	},
): Promise<Result<ReplayAnswer>> => {
	if (!FULL_SHA.test(input.ref)) {
		return failed('ref must be a full commit sha, as provenance returns it');
	}

	const root = stateRootOf(input.repoRoot);
	if (isFail(root)) return failed(root.message);

	return replayInChild(root.value, {
		ref: input.ref,
		tickets: input.ticketIds,
		...(input.actorIds ? {actors: input.actorIds} : {}),
		...(input.include ? {include: input.include} : {}),
		...(input.exclude ? {exclude: input.exclude} : {}),
	});
};
