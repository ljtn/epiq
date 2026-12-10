// The child's side of a ticket replay. Imported statically by the binary's
// entry: a dynamic import of the board modules deadlocks its single bundle.

import type {Reply, Request} from './replay-process.js';
import {replayTickets} from './ticket-replay.js';

/** Answers replays until the parent goes away. */
export const serveReplay = (): Promise<void> =>
	new Promise(resolve => {
		process.on('message', async (request: Request) => {
			const answer = await replayTickets(request.root, request.input);
			process.send?.({id: request.id, answer} satisfies Reply);
		});
		process.on('disconnect', resolve);
	});
