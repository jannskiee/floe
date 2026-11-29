import { test, expect, type Browser, type BrowserContextOptions, type Locator, type Page } from '@playwright/test';
import { SHARE_LINK_TEXT } from './helpers';

// On a receiving page, the Contribute to global stats checkbox and its Learn
// more link show until the first file lands, and then go
// (components/ReceiverPanel.tsx). When one of them held focus, focus fell to
// the page body: no control had it and no ring showed, and Enter and Space
// pressed nothing until the next Tab, just as the file's own Download link
// came up. The in-app browser card's Continue anyway puts focus on that
// checkbox on purpose (main-page-focus.spec.ts).
//
// Focus moves only for the person whose control went away, to the new file's
// Download link. Focus held somewhere else stays there, a page where nothing
// had focus keeps none and draws no ring, and a later file moves nothing.

const IN_APP_BROWSER: BrowserContextOptions = {
    userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 309.0.0.40.113',
    viewport: { width: 390, height: 844 },
};

const stats = (page: Page) => page.getByRole('checkbox', { name: 'Contribute to global stats' });
const learnMore = (page: Page) => page.getByRole('link', { name: 'Learn more' }).and(page.locator('[href="/privacy"]'));
const download = (page: Page, name: string) => page.getByRole('link', { name: `Download ${name}` });

/** Holds each file read the sending page makes until letOneRead() lets the
 *  next one through, so no file lands before the receiving page is ready. */
const holdReads = (page: Page) =>
    page.evaluate(() => {
        const read = Blob.prototype.arrayBuffer;
        let credit = 0;
        const waiting: (() => void)[] = [];
        (window as unknown as { letOneRead: () => void }).letOneRead = () => {
            const next = waiting.shift();
            if (next) next();
            else credit++;
        };
        Blob.prototype.arrayBuffer = function (this: Blob) {
            if (credit > 0) {
                credit--;
                return read.call(this);
            }
            return new Promise<void>((go) => waiting.push(go)).then(() => read.call(this));
        };
    });

/** Lets a render and its effects run before focus is read, so a test that
 *  expects no move cannot pass ahead of one. */
const settle = (page: Page) =>
    page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));

const bodyHasFocus = (page: Page) => page.evaluate(() => document.activeElement === document.body);
const focusRingShown = (page: Page) => page.evaluate(() => document.querySelector(':focus-visible') !== null);

/** Presses Tab until `target` holds focus, the way a keyboard user gets there. */
async function tabTo(page: Page, target: Locator) {
    for (let i = 0; i < 30 && !(await target.evaluate((el) => el === document.activeElement)); i++) {
        await page.keyboard.press('Tab');
    }
    await expect(target).toBeFocused();
}

/** A sending page holding `names`, every read of it held, and a receiving
 *  page on its link, opted out of stats. */
async function connected(browser: Browser, names: string[], receiverOptions: BrowserContextOptions = {}) {
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext(receiverOptions);
    await receiverCtx.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    await sender.goto('/');
    await holdReads(sender);
    await sender
        .getByLabel('Choose files to send')
        .setInputFiles(names.map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })));
    await sender.getByRole('button', { name: /create secure link/i }).click();
    const link = sender.locator('code').filter({ hasText: SHARE_LINK_TEXT });
    await expect(link).toBeVisible({ timeout: 10_000 });
    await receiver.goto((await link.textContent())!.trim());
    /** Lets the next file through and waits for the receiving page to show it. */
    const lands = async (count: number) => {
        // Opted out: nothing this page receives is reported.
        if (count === 1) await expect(stats(receiver)).not.toBeChecked();
        await sender.evaluate(() => (window as unknown as { letOneRead: () => void }).letOneRead());
        await expect(receiver.locator('a[download]')).toHaveCount(count, { timeout: 30_000 });
        await settle(receiver);
    };
    const close = () => Promise.all([senderCtx.close(), receiverCtx.close()]);
    return { receiver, lands, close };
}

test('Continue anyway in an in-app browser: when the first file lands, focus moves to its Download link', async ({ browser }) => {
    const { receiver, lands, close } = await connected(browser, ['notes.txt'], IN_APP_BROWSER);
    try {
        await receiver.getByRole('button', { name: /Continue anyway/ }).focus();
        await receiver.keyboard.press('Enter');
        await expect(stats(receiver)).toBeFocused();
        await lands(1);
        await expect(receiver.getByText('Contribute to global stats', { exact: true })).toHaveCount(0, { timeout: 5_000 });
        await expect(download(receiver, 'notes.txt')).toBeFocused({ timeout: 5_000 });
        expect(await focusRingShown(receiver)).toBe(true);
    } finally {
        await close();
    }
});

for (const [name, control] of [
    ['the stats checkbox', stats],
    ['its Learn more link', learnMore],
] as const) {
    test(`Tab to ${name}: when the first file lands, focus moves to its Download link`, async ({ browser }) => {
        const { receiver, lands, close } = await connected(browser, ['notes.txt']);
        try {
            await tabTo(receiver, control(receiver));
            await lands(1);
            await expect(receiver.getByText('Contribute to global stats', { exact: true })).toHaveCount(0, { timeout: 5_000 });
            await expect(download(receiver, 'notes.txt')).toBeFocused({ timeout: 5_000 });
            expect(await focusRingShown(receiver)).toBe(true);
        } finally {
            await close();
        }
    });
}

test('a click on the stats checkbox: focus moves to the Download link and draws no ring', async ({ browser }) => {
    const { receiver, lands, close } = await connected(browser, ['notes.txt']);
    try {
        // Twice, so the page stays opted out.
        const label = receiver.getByText('Contribute to global stats', { exact: true });
        await label.click();
        await label.click();
        await expect(stats(receiver)).not.toBeChecked();
        await expect(stats(receiver)).toBeFocused();
        await lands(1);
        await expect(download(receiver, 'notes.txt')).toBeFocused({ timeout: 5_000 });
        expect(await focusRingShown(receiver)).toBe(false);
    } finally {
        await close();
    }
});

test('focus held somewhere else stays there when the first file lands', async ({ browser }) => {
    const { receiver, lands, close } = await connected(browser, ['notes.txt']);
    try {
        const navDownload = receiver.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Download', exact: true });
        await tabTo(receiver, navDownload);
        await lands(1);
        await expect(navDownload).toBeFocused({ timeout: 5_000 });
    } finally {
        await close();
    }
});

test('with nothing focused, the first file moves nothing and draws no ring', async ({ browser }) => {
    const { receiver, lands, close } = await connected(browser, ['notes.txt']);
    try {
        expect(await bodyHasFocus(receiver)).toBe(true);
        await lands(1);
        expect(await bodyHasFocus(receiver)).toBe(true);
        expect(await focusRingShown(receiver)).toBe(false);
    } finally {
        await close();
    }
});

test('a later file moves nothing, even with focus on the page', async ({ browser }) => {
    const { receiver, lands, close } = await connected(browser, ['a.txt', 'b.txt']);
    try {
        await tabTo(receiver, stats(receiver));
        await lands(1);
        await expect(download(receiver, 'a.txt')).toBeFocused({ timeout: 5_000 });
        // A click on empty space: focus on no control, as a mouse leaves it.
        await receiver.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        expect(await bodyHasFocus(receiver)).toBe(true);
        await lands(2);
        expect(await bodyHasFocus(receiver)).toBe(true);
    } finally {
        await close();
    }
});
