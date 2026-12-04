import {configDefaults, defineConfig} from 'vitest/config';

export default defineConfig({
	test: {
		// One temp dir for the whole run, removed at its end.
		globalSetup: ['source/test/helpers/global-tmpdir.ts'],
		// Fail a test that aims git at the checkout instead of a temp dir, and
		// one that resolves the real Epiq global dir (the live state worktree).
		setupFiles: [
			'source/test/setup/no-git-outside-tmp.ts',
			'source/test/setup/global-dir-in-tmp.ts',
			'source/test/setup/allow-local-repos.ts',
			'source/test/setup/frozen-events.ts',
			'source/test/setup/state-indexes-hold.ts',
		],
		// Worktrees live under `.claude/worktrees`, and a checkout of a code
		// branch there carries its own copy of every test. Without this they run
		// twice, and the e2e ones run on the host rather than in their container.
		exclude: [...configDefaults.exclude, '.claude/**'],
		// Assertions compare rendered strings, so chalk must not decide on its
		// own whether to add escape codes. Terminals that export FORCE_COLOR
		// otherwise fail the suite that a plain shell passes.
		env: {FORCE_COLOR: '0'},
		coverage: {
			provider: 'v8',
			reporter: ['text-summary', 'html', 'lcov'],
			reportsDirectory: './coverage',
		},
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
