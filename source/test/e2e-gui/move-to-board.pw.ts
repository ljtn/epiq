import type {Page} from '@playwright/test';
import {expect, test} from './fixtures.js';
import {addTicket} from './ticket.js';
import {switchToBoard} from './board-switcher.js';

const card = (page: Page, title: string) =>
	page.locator('[draggable="true"]').filter({hasText: title});

const palette = (page: Page) => page.getByTestId('command-palette');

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
