import { test, expect, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page } from '@playwright/test';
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

/** A name as its row draws it: the element right before the name's tooltip. */
const nameLine = (tooltip: Locator) => tooltip.locator('xpath=preceding-sibling::*[1]');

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
            // The whole name is in each row twice, the tooltip last.
            const list = fileList(page, name);
            const names = list.getByText(name, { exact: true });
            await expect(names).toHaveCount(2);
            const tooltip = names.nth(1);

            // With nothing to scroll, the scroll to the bottom that follows
            // each received file cannot move the first row out of place.
            expect(await maxScroll(list), `${who} page: how far a one-row list scrolls`).toBe(0);
            expect(await list.evaluate((el) => el.scrollTop)).toBe(0);

            await expect(tooltip).toHaveCSS('opacity', '0');
            await nameLine(tooltip).hover();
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
            // The whole name is in each row twice, the tooltip last.
            const name = (i: number) => nameLine(tooltip(i));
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
            const lastTooltip = list.getByText(last, { exact: true }).nth(1);
            const lastName = nameLine(lastTooltip);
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

// Once Create has sealed the set, a row has no Remove button, so a sending
// list long enough to scroll holds nothing that takes focus. Chromium (since
// 132) and Firefox make such a box a keyboard stop of their own, with no name
// and the browser's own outline. Safari does not, so there the rows past the
// fourth cannot be scrolled into view from the keyboard (WCAG 2.1.1). The
// list is then a stop itself, and only then: a group named by the visible
// Files label above it, with the solid ice outline Copy link draws in the
// same card. Chromium, the browser these tests run, reaches the box on its
// own, so what tells main from the change is the role, the name, the
// tabindex and the outline; the keys are checked as well.

/** Presses Tab until the target holds keyboard focus, and checks that it
 *  draws as keyboard focus, as main-page-focus.spec.ts does (a test file
 *  cannot import another). */
async function tabTo(target: Locator): Promise<void> {
    for (let i = 0; i < 20 && !(await target.evaluate((el) => el === document.activeElement)); i++) {
        await target.page().keyboard.press('Tab');
    }
    expect(await target.evaluate((el) => el === document.activeElement && el.matches(':focus-visible')), 'reached with Tab').toBe(true);
}

/** The element's outline as computed: its style, its width and offset in px,
 *  its color as sRGB with an alpha from 0 to 1, and the --color-ice token as
 *  sRGB. getComputedStyle hands colors back as written (oklch, lab,
 *  color-mix), so each is drawn on a 1x1 canvas and read back, as
 *  main-page-focus.spec.ts does. */
const outlineOf = (el: Locator) =>
    el.evaluate((node) => {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no 2d context');
        const SENTINEL = '#010203';
        const rgba = (css: string) => {
            ctx.fillStyle = SENTINEL;
            ctx.fillStyle = css;
            if (ctx.fillStyle === SENTINEL) throw new Error(`the canvas cannot read the color ${JSON.stringify(css)}`);
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
            return { rgb: [r, g, b], alpha: a / 255 };
        };
        const style = getComputedStyle(node);
        return {
            style: style.outlineStyle,
            width: parseFloat(style.outlineWidth),
            offset: parseFloat(style.outlineOffset),
            color: rgba(style.outlineColor),
            ice: rgba(getComputedStyle(document.documentElement).getPropertyValue('--color-ice').trim()).rgb,
        };
    });

/** Whether the element lies wholly inside the list that scrolls it. */
const inList = (el: Locator) =>
    el.evaluate((node) => {
        const list = node.parentElement?.closest('.overflow-y-auto');
        if (!list) throw new Error('not inside a list that scrolls');
        const box = node.getBoundingClientRect();
        const within = list.getBoundingClientRect();
        return box.top >= within.top - 0.5 && box.bottom <= within.bottom + 0.5;
    });

/** The list's scrollTop once it has stopped moving: Chromium animates a
 *  scroll made with the keyboard. */
async function restingScroll(list: Locator): Promise<number> {
    let last = -1;
    await expect
        .poll(
            async () => {
                const now = await list.evaluate((el) => el.scrollTop);
                const still = now === last;
                last = now;
                return still;
            },
            { intervals: [100], timeout: 5_000 },
        )
        .toBe(true);
    return last;
}

test('after Create, a sending list that scrolls is a keyboard stop named Files', async ({ page }) => {
    const last = 'list-scroll-6-6.bin';
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(fixtures(6));
    const list = fileList(page, last);
    const group = page.getByRole('group', { name: 'Files', exact: true });
    expect(await maxScroll(list), 'how far a list of 6 scrolls').toBeGreaterThan(0);

    // Before Create each row's Remove is a stop, and the list is not one: no
    // tabindex, no role and no name.
    await expect(list).not.toHaveAttribute('tabindex');
    await expect(list).not.toHaveAttribute('role');
    await expect(list).not.toHaveAttribute('aria-labelledby');
    await expect(group).toHaveCount(0);

    // Enter on Create hands focus on to Copy link, as it does with a list that
    // fits: the list becomes a stop, and takes no focus of its own.
    await page.locator('button', { hasText: /create secure link/i }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('code').filter({ hasText: SHARE_LINK_TEXT })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Copy link' })).toBeFocused({ timeout: 2_000 });

    // After it the list is a stop: the box that scrolls, a group.
    await expect(group).toHaveAttribute('tabindex', '0', { timeout: 5_000 });
    await expect(list).toHaveAttribute('role', 'group');
    await expect(list).toHaveAttribute('tabindex', '0');
    expect(await list.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
    await expect(list.locator('[tabindex]')).toHaveCount(0);

    // Named by the visible label, with no words of its own: the one element
    // whose text is Files, drawn outside the list.
    const label = page.getByText('Files', { exact: true });
    await expect(label).toHaveCount(1);
    const labelledBy = (await list.getAttribute('aria-labelledby')) ?? '';
    expect(
        await label.evaluate((el, id) => document.getElementById(id) === el, labelledBy),
        `aria-labelledby ${JSON.stringify(labelledBy)} is the Files label`,
    ).toBe(true);
    expect(await list.evaluate((el, id) => el.contains(document.getElementById(id)), labelledBy)).toBe(false);
    const labelBox = await label.boundingBox();
    expect(labelBox?.width ?? 0, 'Files label width').toBeGreaterThanOrEqual(2);
    expect(labelBox?.height ?? 0, 'Files label height').toBeGreaterThanOrEqual(2);
    await expect(list).not.toHaveAttribute('aria-label');

    // A click focuses it and draws no outline: the outline is the keyboard's.
    await list.click();
    expect(
        await list.evaluate((el) => el === document.activeElement && getComputedStyle(el).outlineStyle === 'none'),
        'focused by a click, with no outline',
    ).toBe(true);
    // The pointer resting on it changes nothing: read 300 ms on, it is still
    // the stop.
    await page.waitForTimeout(300);
    await expect(group).toHaveAttribute('tabindex', '0', { timeout: 5_000 });

    // Tab reaches it from Copy link, with the pointer off it, and it draws a
    // solid ice outline at full strength, 2 px or wider, outside the box, as
    // Copy link does.
    await page.mouse.move(0, 0);
    await page.getByRole('button', { name: 'Copy link' }).focus();
    await tabTo(list);
    const outline = await outlineOf(list);
    expect(outline.style, 'outline style').toBe('solid');
    expect(outline.width, 'outline width in px').toBeGreaterThanOrEqual(2);
    expect(outline.offset, 'outline offset in px').toBeGreaterThanOrEqual(0);
    expect(
        outline.color.rgb.every((v, i) => Math.abs(v - outline.ice[i]) <= 8),
        `outline ${outline.color.rgb} against ice ${outline.ice}`,
    ).toBe(true);
    expect(outline.color.alpha, 'outline alpha').toBeGreaterThanOrEqual(0.99);

    // The keys scroll it, and the browser does the scrolling: no handler
    // takes them on the way.
    await page.evaluate(() => {
        const w = window as unknown as { keys: string[] };
        w.keys = [];
        window.addEventListener('keydown', (e) => w.keys.push(`${e.key}${e.defaultPrevented ? ' prevented' : ''}`));
    });
    const scrollTop = () => list.evaluate((el) => el.scrollTop);
    const lastName = list.getByText(last, { exact: true }).first();
    expect(await inList(lastName), 'the last row in view before End').toBe(false);
    await page.keyboard.press('End');
    await expect.poll(() => inList(lastName), { message: 'the last row in view after End', timeout: 5_000 }).toBe(true);
    // At its end it is still the stop: read 300 ms on.
    await page.waitForTimeout(300);
    await expect(group, 'still the stop at the end of the list').toHaveAttribute('tabindex', '0', { timeout: 5_000 });
    await page.keyboard.press('Home');
    await expect.poll(scrollTop, { message: 'scrollTop after Home', timeout: 5_000 }).toBe(0);
    await page.keyboard.press('ArrowDown');
    await expect.poll(scrollTop, { message: 'scrollTop after ArrowDown', timeout: 5_000 }).toBeGreaterThan(0);
    const down = await restingScroll(list);
    await page.keyboard.press('PageDown');
    await expect.poll(scrollTop, { message: 'scrollTop after PageDown', timeout: 5_000 }).toBeGreaterThan(down);
    expect(await page.evaluate(() => (window as unknown as { keys: string[] }).keys)).toEqual(['End', 'Home', 'ArrowDown', 'PageDown']);

    // Tab goes on past it: nothing inside it is a stop.
    await page.keyboard.press('Tab');
    expect(await list.evaluate((el) => el.contains(document.activeElement)), 'focus in the list after Tab').toBe(false);
});

// Four rows fit, so the list scrolls from five (lib/fileListScroll.ts), and
// is a stop from five. One page per count: a page holding a live link asks
// before it leaves.
for (const count of [4, 5]) {
    test(`after Create, a sending list of ${count} files ${count === 5 ? 'is' : 'is not'} a keyboard stop`, async ({ page }) => {
        await senderSetup(page, fixtures(count));
        const list = fileList(page, `list-scroll-${count}-1.bin`);
        const group = page.getByRole('group', { name: 'Files', exact: true });
        expect((await maxScroll(list)) > 0, `whether a list of ${count} scrolls`).toBe(count === 5);
        if (count === 5) {
            await expect(list).toHaveAttribute('tabindex', '0', { timeout: 5_000 });
            await expect(list).toHaveAttribute('role', 'group');
            await expect(group).toHaveCount(1);
        } else {
            await expect(list).not.toHaveAttribute('tabindex');
            await expect(list).not.toHaveAttribute('role');
            await expect(list).not.toHaveAttribute('aria-labelledby');
            await expect(group).toHaveCount(0);
        }
    });
}

// It stays a stop after the send, when each row shows its check mark, and
// the last row's mark scrolls into view. The receiving list, whose rows each
// hold a Download link, is not made a stop.
test('after the send, the sending list is still a keyboard stop, and End shows the last check mark', async ({ browser }) => {
    const paths = fixtures(6);
    const last = 'list-scroll-6-6.bin';

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    // The receive is only here to finish the send: keep it out of the stats counter.
    await receiver.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });

    try {
        const link = await senderSetup(sender, paths);
        await receiver.goto(link);
        await expect(receiver.locator('a[download]')).toHaveCount(6, { timeout: 30_000 });
        await expect(sender.getByText('All Files Sent!').first()).toBeVisible({ timeout: 30_000 });

        const list = fileList(sender, last);
        await expect(sender.getByRole('group', { name: 'Files', exact: true })).toHaveAttribute('tabindex', '0', { timeout: 5_000 });
        await expect(list).toHaveAttribute('role', 'group');
        await expect(fileList(receiver, last)).not.toHaveAttribute('tabindex');

        // The last row's check mark, below the bottom of the list.
        const lastMark = list.locator(':scope > div').last().locator('svg.text-green-500');
        await expect(lastMark).toHaveCount(1);
        expect(await inList(lastMark), 'the last check mark in view before End').toBe(false);

        await sender.getByRole('button', { name: 'Copy link' }).focus();
        await tabTo(list);
        await sender.keyboard.press('End');
        await expect.poll(() => inList(lastMark), { message: 'the last check mark in view after End', timeout: 5_000 }).toBe(true);
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

// The received list follows the files that land while it stands at its end. It
// stays where it is once it is scrolled up, or a Download in it has keyboard
// focus, because saving files one by one goes on while the rest arrive. In
// these tests the sending page holds its files back, so that each test says
// when the next ones land.

const contexts: BrowserContext[] = [];

test.afterEach(async () => {
    await Promise.all(contexts.splice(0).map((context) => context.close()));
});

/** Lets the sending page read `count` files, and the next n at each letGo(n).
 *  The page reads a file this small in one go, just before it sends it. */
const holdAfter = (page: Page, count: number) =>
    page.evaluate((first) => {
        const read = Blob.prototype.arrayBuffer;
        const waiting: (() => void)[] = [];
        let free = first;
        (window as unknown as { letGo: (n: number) => void }).letGo = (n) => {
            free += n;
            while (free > 0 && waiting.length > 0) {
                free -= 1;
                waiting.shift()!();
            }
        };
        Blob.prototype.arrayBuffer = function (this: Blob) {
            if (free > 0) {
                free -= 1;
                return read.call(this);
            }
            return new Promise<void>((go) => waiting.push(go)).then(() => read.call(this));
        };
    }, count);

/** A transfer of `total` files of which `landed` have landed. letGo(n) lets
 *  the next n go, and land(n) waits for their rows as well. */
async function halfReceived(browser: Browser, landed: number, total: number, options: BrowserContextOptions = {}) {
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext(options);
    contexts.push(senderCtx, receiverCtx);
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    // The receive is only here to fill the list: keep it out of the stats counter.
    await receiver.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });

    const link = await senderSetup(sender, fixtures(total));
    await holdAfter(sender, landed);
    let rows = landed;
    const arrived = () => expect(receiver.locator('a[download]')).toHaveCount(rows, { timeout: 30_000 });
    const letGo = (n: number) => {
        rows += n;
        return sender.evaluate((more) => (window as unknown as { letGo: (n: number) => void }).letGo(more), n);
    };
    await receiver.goto(link);
    await arrived();

    const name = (i: number) => `list-scroll-${total}-${i}.bin`;
    return {
        sender,
        receiver,
        list: fileList(receiver, name(1)),
        sending: fileList(sender, name(1)),
        download: (i: number) => receiver.getByRole('link', { name: `Download ${name(i)}`, exact: true }),
        letGo,
        land: async (n: number) => {
            await letGo(n);
            await arrived();
        },
    };
}

const scrollTop = (list: Locator) => list.evaluate((el) => el.scrollTop);

/** Waits until the list stands at its end. */
const atEnd = (list: Locator, message: string) =>
    expect
        .poll(() => list.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)), {
            message: `${message}: how far the list stands from its end`,
            intervals: [50],
            timeout: 5_000,
        })
        .toBeLessThanOrEqual(1);

/** Long enough for a list that is going to move: the page scrolls it 100 ms
 *  after a file lands, and a few rows take well under half a second. */
const afterTheScroll = (list: Locator) => list.page().waitForTimeout(700);

/** Puts another window in front of the page. The focused button is still
 *  document.activeElement then, but nothing on the page matches :focus or
 *  :focus-visible. Playwright keeps every page in front, so this plays the
 *  browser's part. */
const behindAnotherWindow = (page: Page) =>
    page.evaluate(() => {
        for (const { prototype } of [Element, Document]) {
            const asks = prototype as unknown as Record<string, ((selector: string) => unknown) | undefined>;
            for (const name of ['matches', 'closest', 'querySelector', 'querySelectorAll']) {
                const ask = asks[name];
                if (ask) asks[name] = function (selector) { return ask.call(this, selector.replace(/:focus(-visible|-within)?(?![\w-])/g, ':not(*)')); };
            }
        }
        document.hasFocus = () => false;
        const focused = document.activeElement!;
        focused.dispatchEvent(new FocusEvent('blur'));
        focused.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        window.dispatchEvent(new FocusEvent('blur'));
    });

test('a received list that was scrolled up stays where it is, and follows again from its end', async ({ browser }) => {
    const { receiver, list, land } = await halfReceived(browser, 7, 13);
    await atEnd(list, 'after 7 files');
    const end = await restingScroll(list);

    // Up by as little as one press of an arrow key scrolls, and as the
    // scrollbar does it: with no wheel, no touch and no key. Then to the top.
    await list.evaluate((el) => { el.scrollTop -= 40; });
    await land(2);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, scrolled up by 40 px before 2 more files landed').toBe(end - 40);

    await list.hover();
    await receiver.mouse.wheel(0, -1_000);
    await expect.poll(() => scrollTop(list), { timeout: 5_000 }).toBe(0);
    await land(1);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, scrolled to the top before another file landed').toBe(0);

    await receiver.mouse.wheel(0, 2_000);
    await atEnd(list, 'scrolled back down');
    await land(1);
    await atEnd(list, 'after a file landed with the list back at its end');

    // Up again the moment the list has followed. With reduced motion it jumps,
    // so there is no scroll of its own left to wait for.
    await receiver.emulateMedia({ reducedMotion: 'reduce' });
    await land(1);
    await atEnd(list, 'after a file landed with reduced motion');
    const last = await scrollTop(list);
    await receiver.mouse.wheel(0, -40);
    await expect.poll(() => scrollTop(list), { timeout: 5_000 }).toBe(last - 40);
    await land(1);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, scrolled up the moment the list had followed').toBe(last - 40);
});

test('a received list that is scrolled up on its way to the newest file stays there', async ({ browser }) => {
    const { receiver, list, land } = await halfReceived(browser, 7, 12);
    await atEnd(list, 'after 7 files');
    const end = await restingScroll(list);
    await list.hover();

    // The wheel is turned up in the middle of the page's own scroll.
    await land(3);
    await expect
        .poll(() => scrollTop(list), { message: 'scrollTop, on the way to 3 more files', intervals: [20], timeout: 5_000 })
        .toBeGreaterThan(end);
    await receiver.mouse.wheel(0, -1_000);
    await afterTheScroll(list);
    const stopped = await scrollTop(list);
    expect(stopped, 'scrollTop, a wheel turned up on the way to 3 more files').toBeLessThan(end);
    await land(1);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, after that, once another file landed').toBe(stopped);
});

test('a received list stays where it is while a Download in it has keyboard focus', async ({ browser }) => {
    const { receiver, list, download, land } = await halfReceived(browser, 7, 14);
    await atEnd(list, 'after 7 files');
    const end = await restingScroll(list);

    // Row 5, which shows whole at the end of the list: focus moves nothing.
    await download(7).focus();
    await receiver.keyboard.press('Shift+Tab');
    await receiver.keyboard.press('Shift+Tab');
    await expect(download(5)).toBeFocused();
    expect(await scrollTop(list), 'scrollTop, row 5 focused').toBe(end);
    await land(2);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, row 5 focused while 2 more files landed').toBe(end);
    expect(await inList(download(5)), 'the focused Download of row 5 in view').toBe(true);

    // The mouse takes over. No button has keyboard focus now, but the list
    // stands two rows short of its end, and it follows only from there.
    await download(7).click();
    expect(await scrollTop(list), 'scrollTop, after the click').toBe(end);
    await land(1);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, keyboard focus gone before another file landed').toBe(end);

    // Row 1: the browser scrolls the list up to it.
    for (let i = 0; i < 6; i++) await receiver.keyboard.press('Shift+Tab');
    await expect(download(1)).toBeFocused();
    await expect.poll(() => inList(download(1)), { timeout: 5_000 }).toBe(true);
    const top = await restingScroll(list);
    await land(1);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, row 1 focused while another file landed').toBe(top);
    expect(await inList(download(1)), 'the focused Download of row 1 in view').toBe(true);

    // Focus moves on to a control outside the list, which still stands
    // scrolled up. Back at its end the list follows, whatever has focus there.
    await receiver.keyboard.press('Shift+Tab');
    expect(
        await list.evaluate((el) => !el.contains(document.activeElement) && document.activeElement!.matches(':focus-visible')),
        'keyboard focus on a control outside the list',
    ).toBe(true);
    await land(1);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, scrolled up with the keyboard before another file landed').toBe(top);
    await list.hover();
    await receiver.mouse.wheel(0, 2_000);
    await atEnd(list, 'scrolled back down');
    await land(1);
    await atEnd(list, 'after a file landed with keyboard focus outside the list');

    // Nor does focus on the list itself hold it: Firefox makes a scroll box a
    // keyboard stop of its own.
    await list.evaluate((el) => { el.tabIndex = 0; });
    await receiver.keyboard.press('Tab');
    await expect(list).toBeFocused();
    await land(1);
    await atEnd(list, 'after a file landed with keyboard focus on the list itself');
});

test('a received list stays for a Download with keyboard focus while another window is in front', async ({ browser }) => {
    const { receiver, list, download, land } = await halfReceived(browser, 0, 5);

    // No key is pressed in the list: the checkbox above it has keyboard focus,
    // and the page hands that on to row 1 as the first file lands.
    const checkbox = receiver.getByRole('checkbox', { name: 'Contribute to global stats' });
    await checkbox.focus();
    await receiver.keyboard.press('Tab');
    await receiver.keyboard.press('Shift+Tab');
    await expect(checkbox).toBeFocused();
    await land(4);
    await expect(download(1)).toBeFocused();

    // Then the fifth file makes the list a scroll box.
    await behindAnotherWindow(receiver);
    await land(1);
    await afterTheScroll(list);
    expect(await scrollTop(list), 'scrollTop, row 1 focused and another window in front while a fifth file landed').toBe(0);
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test(`a received list at its end follows files that land one after another, reduced motion ${reducedMotion}`, async ({ browser }) => {
        const { list, letGo, land } = await halfReceived(browser, 7, 42, { reducedMotion });
        await atEnd(list, 'after 7 files');
        const before = await restingScroll(list);

        // Two dozen files at once make a scroll of about 700 ms, and the next
        // file lands on its way, at neither the old end nor the new one.
        await letGo(24);
        await expect.poll(() => scrollTop(list), { intervals: [20], timeout: 30_000 }).toBeGreaterThan(before);
        await list.page().waitForTimeout(200);
        await land(1);
        await atEnd(list, 'after 32 files');

        // Then one by one: on the way, as the scroll ends, and after it.
        for (let i = 1; i <= 9; i++) {
            await letGo(1);
            await list.page().waitForTimeout(40 * i);
        }
        await land(1);
        await atEnd(list, 'after 42 files');
    });
}

test('a mouse click on a Download leaves the received list following', async ({ browser }) => {
    const { receiver, list, download, land } = await halfReceived(browser, 2, 9);
    // Keyboard focus that came and went before the list was a scroll box
    // leaves it following too: a list that shows every row is at its end. And
    // a click on the same button later is still a click.
    await download(2).focus();
    await receiver.keyboard.press('Shift+Tab');
    await expect(download(1)).toBeFocused();
    await land(1);
    await afterTheScroll(list);
    await download(3).click();
    await download(1).click();
    await land(4);
    await atEnd(list, 'after 7 files');
    await download(7).click();
    await expect(download(7)).toBeFocused();
    await land(1);
    await atEnd(list, 'after 8 files');
    await behindAnotherWindow(receiver);
    await land(1);
    await atEnd(list, 'after 9 files, the last with another window in front');
});

test('the sending list never moves by itself', async ({ browser }) => {
    const { sending, land } = await halfReceived(browser, 2, 8);
    await afterTheScroll(sending);
    expect(await maxScroll(sending), 'how far the sending list scrolls').toBeGreaterThan(90);
    expect(await scrollTop(sending), 'scrollTop, 2 of 8 files sent').toBe(0);
    await sending.evaluate((el) => { el.scrollTop = 90; });
    await land(3);
    await afterTheScroll(sending);
    expect(await scrollTop(sending), 'scrollTop, scrolled to 90 before 3 more files were sent').toBe(90);
    await land(3);
    await afterTheScroll(sending);
    expect(await scrollTop(sending), 'scrollTop, once every file was sent').toBe(90);
});
