import {beforeAll, describe, it} from 'vitest';
import {commonSteps} from './e2e-common-steps.js';
import {
	ARROW_UP,
	commandLineIsIdle,
	commandLineShows,
	ENTER,
	setupTui,
} from './e2e.helper.js';

const testTimeout = 60_000;

type Tui = ReturnType<typeof setupTui>;

const run = async (tui: Tui, cmd: string, echo: string) => {
	tui.input(cmd);
	await tui.waitFor(commandLineShows(echo), 4_000);
	tui.input(ENTER);
	await tui.waitFor(commandLineIsIdle, 5_000);
};

beforeAll(async () => {
	const tui = setupTui();

	try {
		await commonSteps.configureInitialSettings(tui);
	} finally {
		await tui.destroy();
	}
});

describe('TUI transfer e2e', () => {
	it(
		'sends the selected issue to another board',
		async () => {
			const tui = setupTui();

			try {
				await commonSteps.init(tui);

				await run(tui, ':new board QA', 'new board QA');
				await tui.waitFor('QA (0 issues)', 4_000);
				tui.input(ENTER);
				await run(tui, ':new swimlane Todo', 'new swimlane Todo');
				// `q` rather than escape, which merges with the next key.
				tui.input('q');
				await tui.waitFor('QA (0 issues)', 4_000);
				// Up past Closed, to Default.
				tui.input(ARROW_UP);
				tui.input(ARROW_UP);
				tui.input(ENTER);
				await tui.waitFor('Workspace / Default', 4_000);

				tui.input(ENTER);
				await run(tui, ':new issue Traveller', 'new issue Traveller');
				await tui.waitFor('Todo (1)', 4_000);

				await run(tui, ':transfer QA', 'transfer QA');
				await tui.waitFor('Todo (0)', 4_000);

				// Out of the lane, then the board.
				tui.input('q');
				await tui.waitFor('Workspace / Default ▸ Todo', 4_000);
				tui.input('q');
				await tui.waitFor(/QA \(1 issues?\)/, 4_000);
			} finally {
				await tui.destroy();
			}
		},
		testTimeout,
	);
});
