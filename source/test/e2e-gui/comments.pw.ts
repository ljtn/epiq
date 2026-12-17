import type {Page} from '@playwright/test';
import {expect, test} from './fixtures.js';
import {addTicket} from './ticket.js';

const postComment = async (page: Page, text: string) => {
	await page.getByPlaceholder('write a comment').fill(text);
	await page.getByRole('button', {name: 'Comment', exact: true}).click();
	await expect(page.locator('aside').getByText(text)).toBeVisible();
};

test.beforeEach(async ({page, appUrl}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
});

// The step to take next is lit in the accent; one not yet available is not.
test('the comment button lights once there is something to send', async ({
	page,
	pageErrors,
}) => {
	await addTicket(page, `Lit comment ${Date.now()}`);
	await page.getByRole('button', {name: /^Comments/}).click();
	const send = page.getByTestId('comment-send');

	await expect(send).toBeDisabled();
	await expect(send).toHaveCSS('color', 'rgb(127, 138, 163)');

	await page.getByPlaceholder('write a comment').fill('   ');
	await expect(send).toBeDisabled();

	await page.getByPlaceholder('write a comment').fill('ready');
	await expect(send).toBeEnabled();
	await expect(send).toHaveCSS('color', 'rgb(118, 212, 255)');

	expect(pageErrors).toEqual([]);
});

test('your own comment can be edited and deleted', async ({
	page,
	pageErrors,
}) => {
	await addTicket(page, `Own comment ${Date.now()}`);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postComment(page, 'first draft');
	await expect(page.getByRole('button', {name: 'Comments (1)'})).toBeVisible();

	// Edit: the body is prefilled, Escape backs out untouched.
	await page.getByTestId('edit-comment').click();
	const editor = page.getByTestId('comment-editor');
	await expect(editor).toHaveValue('first draft');
	await editor.press('Escape');
	await expect(page.locator('aside').getByText('first draft')).toBeVisible();

	await page.getByTestId('edit-comment').click();
	await editor.fill('second draft');
	await page.getByRole('button', {name: 'save'}).click();
	await expect(page.locator('aside').getByText('second draft')).toBeVisible();
	await expect(page.locator('aside').getByText('first draft')).toHaveCount(0);

	// Survives a reload: it reached the log, not just the screen.
	await page.reload();
	await expect(page.locator('aside').getByText('second draft')).toBeVisible();

	// Delete.
	await page.getByTestId('delete-comment').click();
	await expect(page.locator('aside').getByText('second draft')).toHaveCount(0);
	await expect(page.getByRole('button', {name: 'Comments (0)'})).toBeVisible();
	await page.reload();
	await expect(page.getByRole('button', {name: 'Comments (0)'})).toBeVisible();

	expect(pageErrors).toEqual([]);
});

// "2 min ago" says when roughly; the hover says exactly.
test('the age on a comment holds its full date for the hover', async ({
	page,
	pageErrors,
}) => {
	await addTicket(page, `Comment date ${Date.now()}`);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postComment(page, 'dated');

	const age = page.getByTestId('comment-created-at');
	await expect(age).toHaveText(/ago|just now/);
	await expect(age).toHaveAttribute(
		'title',
		new RegExp(String(new Date().getFullYear())),
	);

	expect(pageErrors).toEqual([]);
});

// Taller than the panel, so the thread scrolls.
const postLongThread = async (page: Page, prefix: string) => {
	for (const n of [1, 2, 3, 4]) {
		await postComment(page, `${prefix} ${n}\n${'line\n'.repeat(15)}end ${n}`);
	}
};

// Read top to bottom: the newest comment ends the thread, the composer under it.
test('a thread opens at its end, the composer under the newest comment', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread end ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);

	await page.reload();
	await page.getByRole('button', {name: /^Comments/}).click();
	const oldest = page.locator('aside').getByText(`${prefix} 1`);
	const newest = page.locator('aside').getByText(`end 4`);
	await expect(newest).toBeInViewport();
	await expect(oldest).not.toBeInViewport();

	const composer = await page.getByTestId('comment-composer').boundingBox();
	expect(composer!.y).toBeGreaterThan((await newest.boundingBox())!.y);

	expect(pageErrors).toEqual([]);
});

// Scrolled up to read, a reply still needs no scroll back down.
test('the composer and tabs stay in view over a scrolled thread', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread scrolled ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);

	// Shadowed only while some of the thread is under it.
	const strip = page.getByTestId('composer-strip');
	await expect(strip).toHaveCSS('box-shadow', 'none');
	await page.evaluate(
		`document.querySelector('[data-testid="tab-scroll"]').scrollTop = 0`,
	);
	await expect(page.locator('aside').getByText(`${prefix} 1`)).toBeInViewport();
	await expect(page.getByTestId('comment-composer')).toBeInViewport();
	await expect(page.getByRole('button', {name: /^Comments/})).toBeInViewport();
	await expect(strip).not.toHaveCSS('box-shadow', 'none');

	expect(pageErrors).toEqual([]);
});

const SCROLLER = `document.querySelector('[data-testid="tab-scroll"]')`;

const scrollTopOf = (page: Page) =>
	page.evaluate<number>(`${SCROLLER}.scrollTop`);

// Chromium's scroll anchoring hides a clamped scroll; Firefox's does not.
const withoutScrollAnchoring = (page: Page) =>
	page.addStyleTag({content: '* { overflow-anchor: none !important; }'});

// Two frames: scroll events and the resize observer have both had their turn.
const settle = (page: Page) =>
	page.evaluate(
		`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`,
	);

const gapBelow = async (page: Page) => {
	await settle(page);

	return page.evaluate<number>(
		`(({scrollHeight, scrollTop, clientHeight}) => scrollHeight - scrollTop - clientHeight)(${SCROLLER})`,
	);
};

// Measuring the field collapses it for a moment, which must not move the thread.
test('the newest comment stays in view while a reply grows', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread typing ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);
	await withoutScrollAnchoring(page);
	expect(await gapBelow(page)).toBeLessThanOrEqual(1);

	const composer = page.getByTestId('comment-composer');
	await composer.click();
	for (const key of ['a', 'Enter', 'b', 'Enter', 'c', 'Enter', 'd', 'e', 'f']) {
		await composer.press(key);
		expect(await gapBelow(page), `after ${key}`).toBeLessThanOrEqual(1);
	}

	// Several lines at once, then typing on past the composer's full height.
	await composer.fill('line\n'.repeat(8));
	expect(await gapBelow(page)).toBeLessThanOrEqual(1);
	await composer.fill('line\n'.repeat(20));
	await composer.press('g');
	expect(await gapBelow(page)).toBeLessThanOrEqual(1);

	// And back down to an empty field.
	await composer.fill('');
	expect(await gapBelow(page)).toBeLessThanOrEqual(1);

	expect(pageErrors).toEqual([]);
});

test('typing a reply does not move a thread scrolled up to read', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread reading ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);
	await withoutScrollAnchoring(page);

	const composer = page.getByTestId('comment-composer');
	await composer.fill('line\n'.repeat(5));
	await settle(page);

	// Just off the end, where the collapse reaches, and well up the thread.
	for (const up of [40, 400]) {
		await page.evaluate(
			`${SCROLLER}.scrollTop = ${SCROLLER}.scrollHeight - ${SCROLLER}.clientHeight - ${up}`,
		);
		await settle(page);
		const before = await scrollTopOf(page);
		for (const key of ['a', 'b', 'Enter', 'c']) {
			await composer.press(key);
			await settle(page);
			expect(await scrollTopOf(page), `${up} up, ${key}`).toBe(before);
		}
	}

	expect(pageErrors).toEqual([]);
});

// A comment landing in the same frame as a scroll is not the reader leaving.
test('a thread growing as it scrolls is still followed', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread racing ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);
	await withoutScrollAnchoring(page);
	expect(await gapBelow(page)).toBeLessThanOrEqual(1);

	await page.evaluate(`(() => {
		${SCROLLER}.scrollTop -= 2;
		const late = document.createElement('div');
		late.style.height = '500px';
		document.querySelector('[data-testid="composer-strip"]').before(late);
	})()`);
	expect(await gapBelow(page)).toBeLessThanOrEqual(1);

	expect(pageErrors).toEqual([]);
});
