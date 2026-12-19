import type {Page} from '@playwright/test';
import {expect, test} from './fixtures.js';
import {addTicketForRef} from './ticket.js';
import {switchToBoard} from './board-switcher.js';

const card = (page: Page, title: string) =>
	page.locator('div[draggable="true"]').filter({hasText: title});

const lane = (page: Page, title: string) =>
	page.getByTestId('swimlane-handle').filter({hasText: title});

const addLane = async (page: Page, title: string) => {
	await page.getByTestId('add-swimlane').click();
	await page.getByPlaceholder('swimlane name').fill(title);
	await page.getByPlaceholder('swimlane name').press('Enter');
	await expect(lane(page, title)).toBeVisible();
};

const describe = async (page: Page, text: string) => {
	await page.getByRole('button', {name: 'edit'}).first().click();
	const box = page.getByRole('textbox').last();
	await box.fill(text);
	await box.press('ControlOrMeta+Enter');
	await expect(page.getByTestId('description-box')).toContainText(text);
};

const refLink = (page: Page, scope: string, ref: string) =>
	page.getByTestId(scope).getByRole('button', {name: `Open ${ref}`});

// Native drag cannot be driven by synthetic mouse input; one DataTransfer
// carries the id from dragstart to the drop, as a real drag does.
const drag = (title: string, laneTitle: string) => `
(() => {
	const src = [...document.querySelectorAll('div[draggable="true"]')]
		.find(c => c.textContent.includes(${JSON.stringify(title)}));
	const target = [...document.querySelectorAll('[data-testid="swimlane-handle"]')]
		.find(h => h.textContent.includes(${JSON.stringify(laneTitle)})).parentElement;
	const dt = new DataTransfer();
	const fire = (el, type) => el.dispatchEvent(new DragEvent(type, {
		bubbles: true, cancelable: true, composed: true, dataTransfer: dt,
		clientX: el.getBoundingClientRect().left + 20,
		clientY: el.getBoundingClientRect().top + 10,
	}));
	fire(src, 'dragstart');
	fire(target, 'dragenter');
	fire(target, 'dragover');
	fire(target, 'drop');
	fire(src, 'dragend');
	return true;
})()
`;

const metaClick = (title: string) => `
(() => {
	[...document.querySelectorAll('div[draggable="true"]')]
		.find(c => c.textContent.includes(${JSON.stringify(title)}))
		.dispatchEvent(new MouseEvent('click', {bubbles: true, metaKey: true}));
	return true;
})()
`;

test.setTimeout(120_000);

test('a ref to a ticket on another board opens it on that board, picked', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	const stamp = Date.now();
	const inbox = `Inbox ${stamp}`;
	const moved = `Moved ${stamp}`;
	const targetTitle = `Elsewhere ${stamp}`;
	const neighbourTitle = `Neighbour ${stamp}`;

	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');

	await switchToBoard(page, 'QA');
	await addLane(page, inbox);
	await addLane(page, moved);
	const targetRef = await addTicketForRef(page, targetTitle);
	await addTicketForRef(page, neighbourTitle);

	await switchToBoard(page, 'Default');
	const sourceTitle = `Points away ${stamp}`;
	const sourceRef = await addTicketForRef(page, sourceTitle);
	await describe(page, `Blocked on ${targetRef}.`);

	await refLink(page, 'description-box', targetRef).click();

	// The board that holds it, not the one the link was read on.
	await expect(page.getByTestId('board-switcher')).toContainText('QA');
	await expect(page).toHaveURL(new RegExp(`/issue/${targetRef}`));
	await expect(page.locator('aside')).toContainText(targetTitle);
	await expect(card(page, targetTitle)).toBeInViewport();

	// Picked across the switch, so a modifier-click extends from it.
	await page.evaluate(metaClick(neighbourTitle));
	await expect(page.locator('aside')).toContainText('2 tickets selected');

	// Back where the link was, then through it again to move its lane there.
	await page.goBack();
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
	await refLink(page, 'description-box', targetRef).click();
	await expect(page.getByTestId('board-switcher')).toContainText('QA');
	await expect(page.locator('aside')).toContainText(targetTitle);

	await page.evaluate(drag(targetTitle, moved));
	await expect(lane(page, moved)).toContainText('(1)');
	await expect(
		page
			.getByTestId('swimlane-handle')
			.filter({hasText: moved})
			.locator('..')
			.locator('div[draggable="true"]')
			.filter({hasText: targetTitle}),
	).toHaveCount(1);

	// A ref back to the first board, from a comment, returns there.
	await page.getByRole('button', {name: /^Comments/}).click();
	await page.getByPlaceholder('write a comment').fill(`See ${sourceRef}.`);
	await page.getByRole('button', {name: 'Comment', exact: true}).click();
	const back = page
		.locator('aside')
		.getByRole('button', {name: `Open ${sourceRef}`});
	await expect(back).toBeVisible();
	await back.click();
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
	await expect(page.locator('aside')).toContainText(sourceTitle);
	await expect(card(page, sourceTitle)).toBeInViewport();

	expect(pageErrors).toEqual([]);
});

test('a ref to a ticket on the same board stays on it', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	const stamp = Date.now();
	const targetTitle = `Next door ${stamp}`;

	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');

	const targetRef = await addTicketForRef(page, targetTitle);
	await addTicketForRef(page, `Source ${stamp}`);
	await describe(page, `Blocked on ${targetRef}.`);

	await refLink(page, 'description-box', targetRef).click();

	await expect(page.getByTestId('board-switcher')).toContainText('Default');
	await expect(page).toHaveURL(new RegExp(`/issue/${targetRef}`));
	await expect(page.locator('aside')).toContainText(targetTitle);
	await expect(card(page, targetTitle)).toBeInViewport();

	expect(pageErrors).toEqual([]);
});
