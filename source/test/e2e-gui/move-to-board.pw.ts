import type {Page} from '@playwright/test';
import {expect, test} from './fixtures.js';
import {addTicket} from './ticket.js';
import {switchToBoard} from './board-switcher.js';

const card = (page: Page, title: string) =>
	page.locator('[draggable="true"]').filter({hasText: title});

const palette = (page: Page) => page.getByTestId('command-palette');

const laneOnQa = async (page: Page, title: string) => {
	await switchToBoard(page, 'QA');
	await page.getByTestId('add-swimlane').click();
	await page.getByPlaceholder('swimlane name').fill(title);
	await page.getByPlaceholder('swimlane name').press('Enter');
	await expect(page.getByText(title)).toBeVisible();
	await switchToBoard(page, 'Default');
};

// Board, then lane, from a palette a button opened.
const pickQaLane = async (page: Page, lane: string) => {
	await expect(palette(page)).toContainText('Move to board');
	await page.keyboard.type('QA');
	await page.keyboard.press('Enter');
	await page.keyboard.type(lane);
	await page.keyboard.press('Enter');
	await expect(palette(page)).toBeHidden();
};

const pick = (title: string) => `
(() => {
	const card = [...document.querySelectorAll('div[draggable="true"]')]
		.find(c => c.textContent.includes(${JSON.stringify(title)}));
	card.dispatchEvent(new MouseEvent('click', {bubbles: true, metaKey: true}));
	return true;
})()
`;

test('the palette moves the open ticket to a lane on another board', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');

	// A board made by `:new board` has no lanes, and a ticket needs one to land in.
	const stamp = Date.now();
	await switchToBoard(page, 'QA');
	for (const lane of [`Arrivals ${stamp}`, `Parked ${stamp}`]) {
		await page.getByTestId('add-swimlane').click();
		await page.getByPlaceholder('swimlane name').fill(lane);
		await page.getByPlaceholder('swimlane name').press('Enter');
		await expect(page.getByText(lane)).toBeVisible();
	}
	await switchToBoard(page, 'Default');

	const title = `Travels ${stamp}`;
	await addTicket(page, title);

	await page.keyboard.press('Control+k');
	await page.keyboard.type('move to board');
	await expect(palette(page).getByRole('option').first()).toContainText(
		'Move to board',
	);
	await page.keyboard.press('Enter');

	// Only other writable boards: not this one, not Closed.
	const boards = palette(page).getByRole('option');
	await expect(boards.filter({hasText: 'QA'})).toHaveCount(1);
	await expect(boards.filter({hasText: 'Default'})).toHaveCount(0);
	await expect(boards.filter({hasText: 'Closed'})).toHaveCount(0);
	await page.keyboard.type('QA');
	await page.keyboard.press('Enter');

	// Then the lane, from that board's own.
	await expect(palette(page)).toContainText('Move to board › QA');
	await expect(
		palette(page)
			.getByRole('option')
			.filter({hasText: `Parked ${stamp}`}),
	).toHaveCount(1);
	await page.keyboard.type(`Parked ${stamp}`);
	await page.keyboard.press('Enter');

	await expect(palette(page)).toBeHidden();
	await expect(card(page, title)).toHaveCount(0);

	await switchToBoard(page, 'QA');
	await expect(card(page, title)).toBeVisible();
	await expect(
		page.getByTestId('swimlane-handle').filter({hasText: `Parked ${stamp}`}),
	).toContainText('(1)');
	await expect(
		page.getByTestId('swimlane-handle').filter({hasText: `Arrivals ${stamp}`}),
	).toContainText('(0)');

	expect(pageErrors).toEqual([]);
});

test('the ticket panel opens the palette at its boards', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');

	const stamp = Date.now();
	await laneOnQa(page, `Landing ${stamp}`);

	const title = `Buttoned ${stamp}`;
	await addTicket(page, title);

	// Escape leaves the palette, rather than falling back to its command list.
	await page.getByTestId('move-to-board').click();
	await expect(palette(page)).toContainText('Move to board');
	await page.keyboard.press('Escape');
	await expect(palette(page)).toBeHidden();

	await page.getByTestId('move-to-board').click();
	await pickQaLane(page, `Landing ${stamp}`);
	await expect(card(page, title)).toHaveCount(0);

	await switchToBoard(page, 'QA');
	await expect(card(page, title)).toBeVisible();

	expect(pageErrors).toEqual([]);
});

test('the selection panel moves every picked ticket', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
	const boardUrl = page.url();

	const stamp = Date.now();
	await laneOnQa(page, `Batch ${stamp}`);

	const titles = [`Pair ${stamp} one`, `Pair ${stamp} two`];
	for (const title of titles) {
		await addTicket(page, title);
		await page.goto(boardUrl);
		await expect(card(page, title)).toBeVisible();
	}

	for (const title of titles) await page.evaluate(pick(title));
	await expect(page.locator('aside')).toContainText('2 tickets selected');

	await page.getByTestId('bulk-move-to-board').click();
	await pickQaLane(page, `Batch ${stamp}`);
	for (const title of titles) await expect(card(page, title)).toHaveCount(0);

	await switchToBoard(page, 'QA');
	await expect(
		page.getByTestId('swimlane-handle').filter({hasText: `Batch ${stamp}`}),
	).toContainText('(2)');

	expect(pageErrors).toEqual([]);
});
