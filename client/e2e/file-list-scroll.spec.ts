import { test, expect, type Locator, type Page } from '@playwright/test';
import { randomBytes } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { SHARE_LINK_TEXT, fixtureDir, removeFixtureDir } from './helpers';

// Each row of the two file lists carries a tooltip with the whole file name,
// placed under the name and transparent until hover. While the lists were
// always scroll boxes, that transparent box counted toward the scrollable
// height, so a list that fit had something to scroll: measured with one file,
// scrollHeight 89 against clientHeight 66 on the receiving page and 83 against
// 58 on the sending page. The receiving page scrolls its list to the bottom
// after each file lands, so its first row lost 23 px off the top, and both
// lists drew a scrollbar beside a single row. See lib/fileListScroll.ts.

const FIXTURE_DIR = fixtureDir('floe-e2e-list-scroll');

test.afterAll(() => {
    removeFixtureDir(FIXTURE_DIR);
});

function fixtures(count: number): string[] {
    mkdirSync(FIXTURE_DIR, { recursive: true });
    return Array.from({ length: count }, (_, i) => {
        const path = join(FIXTURE_DIR, `list-scroll-${count}-${i + 1}.bin`);
        writeFileSync(path, randomBytes(2048));
        return path;
    });
}

async function senderSetup(page: Page, paths: string[]): Promise<string> {
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(paths);
    await page.locator('button', { hasText: /create secure link/i }).click();
    const linkEl = page.locator('code').filter({ hasText: SHARE_LINK_TEXT });
    await expect(linkEl).toBeVisible({ timeout: 10_000 });
    return (await linkEl.textContent())!.trim();
}

/** The box that holds the file rows: the innermost spaced box around a name. */
const fileList = (page: Page, name: string) =>
    page.locator('.space-y-3', { has: page.getByText(name, { exact: true }) }).last();

/**
 * How far the list can really be scrolled: 0 when it cannot. Asked of the
 * browser by trying, because scrollHeight counts the tooltip under the last
 * row whether or not the box scrolls, so it cannot answer the question.
 */
const maxScroll = (list: Locator) =>
    list.evaluate((el) => {
        const before = el.scrollTop;
        el.scrollTop = 1_000_000;
        const max = el.scrollTop;
        el.scrollTop = before;
        return max;
    });

/**
 * Every ancestor that cuts into the element's box. toBeVisible() cannot say
 * this: a box clipped to a sliver by a scroll container still counts as visible.
 */
const clippedBy = (el: Locator) =>
    el.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const clippers: string[] = [];
        for (let a = node.parentElement; a && a !== document.body; a = a.parentElement) {
            const style = getComputedStyle(a);
            if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
            const within = a.getBoundingClientRect();
            if (
                box.top < within.top - 0.5 ||
                box.bottom > within.bottom + 0.5 ||
                box.left < within.left - 0.5 ||
                box.right > within.right + 0.5
            ) {
                clippers.push(a.className.toString().slice(0, 80) || a.tagName);
            }
        }
        return clippers;
    });

test('a file list that fits has nothing to scroll, and the name tooltip shows whole on hover', async ({ browser }) => {
    const [fixturePath] = fixtures(1);
    const name = 'list-scroll-1-1.bin';

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();

    try {
        const link = await senderSetup(sender, [fixturePath]);

        for (const [who, page] of [['sending', sender], ['receiving', receiver]] as const) {
            if (page === receiver) {
                await receiver.goto(link);
                await expect(receiver.locator('a[download]')).toHaveCount(1, { timeout: 30_000 });
            }
            // The name is in each row twice: the visible line, then its tooltip.
            const list = fileList(page, name);
            const names = list.getByText(name, { exact: true });
            await expect(names).toHaveCount(2);
            const tooltip = names.nth(1);

            // With nothing to scroll, the scroll to the bottom that follows
            // each received file cannot move the first row out of place.
            expect(await maxScroll(list), `${who} page: how far a one-row list scrolls`).toBe(0);
            expect(await list.evaluate((el) => el.scrollTop)).toBe(0);

            await expect(tooltip).toHaveCSS('opacity', '0');
            await names.first().hover();
            await expect(tooltip).toHaveCSS('opacity', '1');
            expect(await clippedBy(tooltip), `${who} page: what clips the tooltip of the only row`).toEqual([]);
            // And showing it gives the list nothing to scroll either.
            expect(await maxScroll(list), `${who} page: how far the list scrolls while the tooltip shows`).toBe(0);
        }
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

test('a received list too long to fit still scrolls, and follows the newest file', async ({ browser }) => {
    const paths = fixtures(6);

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();

    try {
        const link = await senderSetup(sender, paths);
        await receiver.goto(link);
        await expect(receiver.locator('a[download]')).toHaveCount(6, { timeout: 30_000 });

        const list = fileList(receiver, 'list-scroll-6-1.bin');
        // The page scrolls to the bottom 100 ms after each file lands, smoothly.
        // Read first and probed after: setting scrollTop would cancel that scroll.
        await expect
            .poll(() => list.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)))
            .toBeLessThanOrEqual(1);
        expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        expect(await maxScroll(list)).toBeGreaterThan(0);
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

/** Whether a name's tooltip is drawn, read from its computed style, which says
 *  what the cascade made of the classes. The list hides it with opacity;
 *  visibility hides it as well, and display is the next test's business. */
const drawn = (tooltip: Locator) =>
    tooltip.evaluate((el) => {
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility === 'visible' && style.opacity === '1';
    });

// A shown name tooltip lies over the next row's name, and under the last row
// over what follows the list, the count line on the receiving page. Escape
// takes it down without moving the pointer or focus (WCAG 2.2 SC 1.4.13,
// dismissible), as the connection badge's tooltip does, and it shows again
// the next time the pointer comes to what shows it: the name on the sending
// page, the whole row on the receiving page. The same Escape still takes down
// the badge's tooltip.
test('Escape hides a file name tooltip until the pointer comes back to it', async ({ browser }) => {
    const paths = fixtures(3);
    const names = [1, 2, 3].map((i) => `list-scroll-3-${i}.bin`);

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    // The receive is only here to fill the list: keep it out of the stats counter.
    await receiver.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });

    try {
        const link = await senderSetup(sender, paths);
        await receiver.goto(link);
        await expect(receiver.locator('a[download]')).toHaveCount(3, { timeout: 30_000 });
        await expect(sender.getByText('All Files Sent!').first()).toBeVisible({ timeout: 30_000 });
        // The transfer is done: from here each page's timers run on a clock
        // the test can move on (page.clock), as it does at the end.
        await sender.clock.install();
        await receiver.clock.install();

        for (const [who, page] of [['sending', sender], ['receiving', receiver]] as const) {
            const list = fileList(page, names[0]);
            // The name is in each row twice: the visible line, then its tooltip.
            const name = (i: number) => list.getByText(names[i], { exact: true }).first();
            const tooltip = (i: number) => list.getByText(names[i], { exact: true }).nth(1);
            // Waits for row i's tooltip to show, or with false to go.
            const shows = (i: number, yes = true) =>
                expect
                    .poll(() => drawn(tooltip(i)), { message: `${who} page: row ${i + 1}'s tooltip shown`, timeout: 5_000 })
                    .toBe(yes);
            // Focus on a control: Copy link, or the last file's Download.
            const control =
                who === 'sending'
                    ? page.getByRole('button', { name: 'Copy link' })
                    : page.getByRole('link', { name: `Download ${names[2]}` });
            await control.focus();

            // An Escape while no tooltip shows changes nothing after it.
            await page.mouse.move(0, 0);
            await page.keyboard.press('Escape');
            await name(0).hover();
            await shows(0);

            // Escape takes it down, and focus stays where it was.
            await page.keyboard.press('Escape');
            await shows(0, false);
            await expect(control).toBeFocused();

            // Another Escape, any other key, or focus that leaves the control
            // and comes back, while it is down, leaves it down.
            await page.keyboard.press('Escape');
            await page.keyboard.press('Shift');
            await control.blur();
            await control.focus();
            await page.waitForTimeout(300);
            expect(await drawn(tooltip(0)), `${who} page: row 1's tooltip after more keys and a move of focus`).toBe(false);

            // A pointer that moves a little and then rests on the name keeps it
            // down, and so would one that came back on a timer: read 2.5 s on.
            await name(0).hover({ position: { x: 2, y: 2 } });
            await page.waitForTimeout(2_500);
            expect(await drawn(tooltip(0)), `${who} page: row 1's tooltip 2.5 s after Escape`).toBe(false);

            // Off the name, onto its size line in the same row, and back. The
            // receiving page shows the tooltip for the whole row, so there it
            // stays down; the sending page shows it for the name alone, so the
            // pointer coming back to the name shows it.
            await list.getByText('2 KB').first().hover();
            await name(0).hover();
            if (who === 'sending') {
                await shows(0);
            } else {
                await page.waitForTimeout(300);
                expect(await drawn(tooltip(0)), `${who} page: row 1's tooltip back on its name`).toBe(false);
            }

            // Another row's name shows its own tooltip, and the first row's
            // shows again once the pointer is back on it.
            await name(1).hover();
            await shows(1);
            await name(0).hover();
            await shows(0);

            // A click on the connection badge's Info icon holds its tooltip
            // open. One Escape takes down that one and the name's.
            const badge = page
                .getByRole('link', { name: 'Learn more' })
                .locator('xpath=ancestor::div[contains(@class, "transition-opacity")][1]');
            await badge.locator('xpath=..').click();
            await name(0).hover();
            await expect(badge).toHaveCSS('opacity', '1');
            await shows(0);
            await page.keyboard.press('Escape');
            await expect(badge, `${who} page: the connection tooltip after Escape`).toHaveCSS('opacity', '0', { timeout: 5_000 });
            await shows(0, false);
        }

        // On each page the pointer has rested on row 1's name since that page's
        // last Escape. An hour on by the page's clock, which fires every timer
        // due by then, its tooltip is still down: no timer brings it back.
        for (const [who, page] of [['sending', sender], ['receiving', receiver]] as const) {
            await page.clock.fastForward('01:00:00');
            await page.waitForTimeout(500);
            const tooltip = fileList(page, names[0]).getByText(names[0], { exact: true }).nth(1);
            expect(await drawn(tooltip), `${who} page: row 1's tooltip an hour after Escape`).toBe(false);
        }
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

// Escape takes the tooltip down where it lies. Taken out of the layout
// instead (display: none), the last row's tooltip would stop counting toward
// how far the list scrolls, and a list scrolled to its end, as the receiving
// page keeps its own, would jump under a pointer that has not moved.
test('Escape leaves a file list that scrolls where it was', async ({ browser }) => {
    const paths = fixtures(6);
    const last = 'list-scroll-6-6.bin';

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    // The receive is only here to fill the list: keep it out of the stats counter.
    await receiver.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });

    try {
        const link = await senderSetup(sender, paths);
        await receiver.goto(link);
        await expect(receiver.locator('a[download]')).toHaveCount(6, { timeout: 30_000 });

        for (const [who, page] of [['sending', sender], ['receiving', receiver]] as const) {
            const list = fileList(page, last);
            const lastName = list.getByText(last, { exact: true }).first();
            const lastTooltip = list.getByText(last, { exact: true }).nth(1);
            // At its end: the receiving page scrolls there as each file lands.
            if (who === 'sending') await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
            await expect
                .poll(() => list.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)))
                .toBeLessThanOrEqual(1);
            await lastName.hover();
            await expect.poll(() => drawn(lastTooltip), { timeout: 5_000 }).toBe(true);
            const scrolled = await list.evaluate((el) => el.scrollTop);
            expect(scrolled, `${who} page: how far the list is scrolled`).toBeGreaterThan(0);

            await page.keyboard.press('Escape');
            await expect
                .poll(() => drawn(lastTooltip), { message: `${who} page: the last row's tooltip after Escape`, timeout: 5_000 })
                .toBe(false);
            expect(await list.evaluate((el) => el.scrollTop), `${who} page: how far the list is scrolled after Escape`).toBe(scrolled);
        }
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});
