import { test, expect, type Browser, type Page } from '@playwright/test';
import { SHARE_LINK_TEXT } from './helpers';

// Download All and Download ZIP run for a while: 300 ms a file, or the whole
// archive. While one runs, neither may start a second run, and the one the
// keyboard pressed keeps focus: a focused button that turns disabled drops
// focus to the page. They read as unavailable and ignore a press instead.

const NAMES = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
const all = (page: Page) => page.getByRole('button', { name: /^(Download All|Downloading\.\.\.)$/ });
const zip = (page: Page) => page.getByRole('button', { name: /^(Download ZIP|Zipping\.\.\.)$/ });

type Probe = { focusName: () => string; seen: string[] };
const focusOn = (page: Page) => page.evaluate(() => (window as unknown as Probe).focusName());
/** Restarts the record of each change of what holds focus. The page samples
 *  it every 10 ms: a focused button that turns disabled keeps focus until the
 *  next rendering update, so one look can miss the fall. */
const watchFocus = (page: Page) =>
    page.evaluate(() => {
        const w = window as unknown as Probe;
        w.seen = [w.focusName()];
    });
const focusSeen = (page: Page) => page.evaluate(() => (window as unknown as Probe).seen);

/** Lets a render and its effects run before focus is read. */
const settle = (page: Page) =>
    page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));

/** Holds Download ZIP open: every read of a received file waits 300 ms. */
const slowReads = (page: Page) =>
    page.evaluate(() => {
        const read = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function (this: Blob) {
            return new Promise<ArrayBuffer>((done) => setTimeout(() => done(read.call(this)), 300));
        };
    });

/** A receiving page, opted out of stats, holding `names` (NAMES unless given), and the downloads it starts. */
async function received(browser: Browser, names: readonly string[] = NAMES) {
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    await receiverCtx.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
        const w = window as unknown as Probe;
        w.focusName = () => {
            const el = document.activeElement;
            if (!el || el === document.body) return 'BODY';
            return el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName;
        };
        w.seen = [];
        setInterval(() => {
            if (w.seen[w.seen.length - 1] !== w.focusName()) w.seen.push(w.focusName());
        }, 10);
    });
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    await sender.goto('/');
    await sender
        .getByLabel('Choose files to send')
        .setInputFiles(names.map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })));
    await sender.getByRole('button', { name: /create secure link/i }).click();
    const link = sender.locator('code').filter({ hasText: SHARE_LINK_TEXT });
    await expect(link).toBeVisible({ timeout: 10_000 });
    await receiver.goto((await link.textContent())!.trim());
    await expect(receiver.locator('a[download]')).toHaveCount(names.length, { timeout: 60_000 });
    await expect(all(receiver)).toHaveText('Download All');
    const downloads: string[] = [];
    receiver.on('download', (d) => downloads.push(d.suggestedFilename()));
    const close = () => Promise.all([senderCtx.close(), receiverCtx.close()]);
    return { receiver, downloads, close };
}

for (const [idle, busy, button, saved] of [
    ['Download All', 'Downloading...', all, NAMES],
    ['Download ZIP', 'Zipping...', zip, [expect.stringMatching(/^floe_transfer_\d+\.zip$/)]],
] as const) {
    test(`${idle} keeps keyboard focus while it runs, and Enter twice starts one run`, async ({ browser }) => {
        const { receiver, downloads, close } = await received(browser);
        try {
            await slowReads(receiver);
            await button(receiver).focus();
            await watchFocus(receiver);
            await receiver.keyboard.press('Enter');
            await receiver.keyboard.press('Enter');
            await expect(button(receiver)).toHaveText(busy);
            await settle(receiver);
            expect(await focusSeen(receiver), `while ${idle} runs`).toEqual([idle, busy]);
            // Unavailable while it runs, as before: announced, and drawn dimmed.
            for (const either of [all(receiver), zip(receiver)]) {
                expect(await either.getAttribute('aria-disabled')).toBe('true');
                await expect(either).toHaveCSS('opacity', '0.5', { timeout: 1_000 });
            }
            await expect(button(receiver)).toHaveText(idle, { timeout: 10_000 });
            await settle(receiver);
            expect(await focusSeen(receiver), `after ${idle}`).toEqual([idle, busy, idle]);
            expect(await button(receiver).evaluate((el) => el.matches(':focus-visible'))).toBe(true);
            expect(await button(receiver).getAttribute('aria-disabled')).not.toBe('true');
            await receiver.waitForTimeout(1_500); // a second run would still be saving
            expect(downloads.sort()).toEqual(saved);
        } finally {
            await close();
        }
    });
}

test('a press on the other button starts nothing, and focus moved away during a run stays there', async ({ browser }) => {
    const { receiver, downloads, close } = await received(browser);
    try {
        await all(receiver).focus();
        await receiver.keyboard.press('Enter');
        await expect(all(receiver)).toHaveText('Downloading...');
        await receiver.keyboard.press('Tab');
        expect(await focusOn(receiver), 'Tab during Download All').toBe('Download ZIP');
        await receiver.keyboard.press('Enter');
        await expect(all(receiver)).toHaveText('Download All', { timeout: 10_000 });
        await settle(receiver);
        expect(await focusOn(receiver), 'after Download All').toBe('Download ZIP');
        await receiver.waitForTimeout(1_500);
        expect(downloads.sort()).toEqual(NAMES);

        await slowReads(receiver);
        await zip(receiver).focus();
        await receiver.keyboard.press('Enter');
        await expect(zip(receiver)).toHaveText('Zipping...');
        await receiver.keyboard.press('Tab');
        expect(await focusOn(receiver), 'Tab during Download ZIP').toBe('Download a.txt');
        await expect(zip(receiver)).toHaveText('Download ZIP', { timeout: 10_000 });
        await settle(receiver);
        expect(await focusOn(receiver), 'after Download ZIP').toBe('Download a.txt');
    } finally {
        await close();
    }
});

test('a ZIP that fails ends the run: focus stays, and Download All works after it', async ({ browser }) => {
    const { receiver, downloads, close } = await received(browser);
    try {
        await receiver.evaluate(() => {
            Blob.prototype.arrayBuffer = () => Promise.reject(new Error('unreadable'));
        });
        await zip(receiver).focus();
        await receiver.keyboard.press('Enter');
        await expect(receiver.getByText('ZIP creation failed. Try "Download All" instead.')).toBeVisible();
        await expect(zip(receiver)).toHaveText('Download ZIP');
        await settle(receiver);
        expect(await focusOn(receiver), 'after a failed ZIP').toBe('Download ZIP');

        await all(receiver).focus();
        await receiver.keyboard.press('Enter');
        await expect.poll(() => downloads.length, { message: 'Download All after a failed ZIP', timeout: 5_000 }).toBe(NAMES.length);
    } finally {
        await close();
    }
});

test('a ZIP with no file it can read ends the run too', async ({ browser }) => {
    const { receiver, downloads, close } = await received(browser);
    try {
        // Every received file's read fails and the archive's own 1-byte read-back
        // works, so writeZip skips all four and the hook takes its "no file readable" end.
        await receiver.evaluate(() => {
            const read = Blob.prototype.arrayBuffer;
            Blob.prototype.arrayBuffer = function (this: Blob) {
                return this.size === 1 ? read.call(this) : Promise.reject(new Error('unreadable'));
            };
        });
        await zip(receiver).focus();
        await receiver.keyboard.press('Enter');
        await expect(receiver.getByText('Could not prepare files for ZIP. Try "Download All" instead.')).toBeVisible();
        await expect(zip(receiver)).toHaveText('Download ZIP');
        await settle(receiver);
        expect(await focusOn(receiver), 'after a ZIP with nothing readable').toBe('Download ZIP');

        await all(receiver).focus();
        await receiver.keyboard.press('Enter');
        await expect.poll(() => downloads.length, { message: 'Download All after a ZIP with nothing readable', timeout: 5_000 }).toBe(NAMES.length);
    } finally {
        await close();
    }
});

// Each run of Download ZIP still takes down the sentence the last run put up,
// once it is no longer true: after a run that works, the card holds no banner.
test('a ZIP that works takes down what the last ZIP put up, each of its three sentences', async ({ browser }) => {
    const { receiver, downloads, close } = await received(browser);
    try {
        // In <main>: Next.js's route announcer is an alert too.
        const banner = receiver.getByRole('main').getByRole('alert');
        await receiver.evaluate(() => {
            (window as unknown as { realRead: typeof Blob.prototype.arrayBuffer }).realRead = Blob.prototype.arrayBuffer;
        });
        const zipThatWorks = async (after: string) => {
            await receiver.evaluate(() => {
                Blob.prototype.arrayBuffer = (window as unknown as { realRead: typeof Blob.prototype.arrayBuffer }).realRead;
            });
            const before = downloads.length;
            await zip(receiver).click();
            await expect.poll(() => downloads.length, { message: `the ZIP after ${after}`, timeout: 5_000 }).toBe(before + 1);
            await expect(zip(receiver)).toHaveText('Download ZIP');
            await expect(banner, `after ${after}, then a ZIP that works`).toHaveCount(0);
        };

        // The first read fails, so one file is left out of an archive that is saved.
        await receiver.evaluate(() => {
            const read = Blob.prototype.arrayBuffer;
            let first = true;
            Blob.prototype.arrayBuffer = function (this: Blob) {
                if (!first) return read.call(this);
                first = false;
                return Promise.reject(new Error('unreadable'));
            };
        });
        await zip(receiver).click();
        await expect(banner).toHaveText('1 file(s) could not be included in ZIP.');
        await zipThatWorks('a ZIP that left a file out');

        // No received file can be read; the archive's own 1-byte read-back can.
        await receiver.evaluate(() => {
            const read = Blob.prototype.arrayBuffer;
            Blob.prototype.arrayBuffer = function (this: Blob) {
                return this.size === 1 ? read.call(this) : Promise.reject(new Error('unreadable'));
            };
        });
        await zip(receiver).click();
        await expect(banner).toHaveText('Could not prepare files for ZIP. Try "Download All" instead.');
        await zipThatWorks('a ZIP with no file it could read');

        await receiver.evaluate(() => {
            Blob.prototype.arrayBuffer = () => Promise.reject(new Error('unreadable'));
        });
        await zip(receiver).click();
        await expect(banner).toHaveText('ZIP creation failed. Try "Download All" instead.');
        await zipThatWorks('a ZIP that failed');
    } finally {
        await close();
    }
});

// The progress card's count and percentage are of the files a run has
// finished. Download All counts a file once it has handed it to the browser.
// Download ZIP counts one once it is written into the archive, so the last
// file, often the largest, never reads 4/4 and 100% complete while it is
// still being written. Every read waits 300 ms, so each step is on screen for
// a while, and the page records each state the card shows: a look now and
// then could miss one.
const watchCard = (page: Page) =>
    page.evaluate(() => {
        const w = window as unknown as { cards: string[] };
        w.cards = [];

        const look = () => {
            const percent = Array.from(document.querySelectorAll('div')).find((el) => /^\d+% complete$/.test(el.textContent ?? ''));
            const card = percent?.parentElement;
            if (!percent || !card) return;

            const [label, count] = Array.from(card.querySelectorAll('span'), (el) => el.textContent);

            const now = `${label} ${count} ${percent.textContent}`;
            if (w.cards[w.cards.length - 1] !== now) w.cards.push(now);
        };

        new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
    });

const cardsSeen = (page: Page) => page.evaluate(() => (window as unknown as { cards: string[] }).cards);

test('Download ZIP counts a file once it is in the archive: 3/4 while the last one is written', async ({ browser }) => {
    const { receiver, close } = await received(browser);

    try {
        await slowReads(receiver);

        await watchCard(receiver);

        await zip(receiver).click();

        await expect(zip(receiver)).toHaveText('Zipping...');

        await expect(zip(receiver)).toHaveText('Download ZIP', { timeout: 10_000 });

        expect(await cardsSeen(receiver)).toEqual([
            'Processing: a.txt 0/4 0% complete',
            'Processing: b.txt 1/4 25% complete',
            'Processing: c.txt 2/4 50% complete',
            'Processing: d.txt 3/4 75% complete',
            'Creating ZIP archive... 4/4 100% complete',
        ]);
    } finally {
        await close();
    }
});

test('Download All counts a file once it is handed over: 1/4 at the first one', async ({ browser }) => {
    const { receiver, close } = await received(browser);

    try {
        await watchCard(receiver);

        await all(receiver).click();

        await expect(all(receiver)).toHaveText('Downloading...');

        await expect(all(receiver)).toHaveText('Download All', { timeout: 10_000 });

        expect(await cardsSeen(receiver)).toEqual([
            'Downloading: a.txt 1/4 25% complete',
            'Downloading: b.txt 2/4 50% complete',
            'Downloading: c.txt 3/4 75% complete',
            'Downloading: d.txt 4/4 100% complete',
        ]);
    } finally {
        await close();
    }
});

// The card's bar is a progress bar to a screen reader too, as the transfer's
// own bar and the /r page's are: named by the label above it, from 0 to 100,
// its value the percent the card shows. Three files, so that value is the
// card's own rounding at 33 and 67. The page records the bar each time the
// card changes, as watchCard records the card.
const THREE = NAMES.slice(0, 3);

const watchBar = (page: Page) =>
    page.evaluate(() => {
        const w = window as unknown as { bars: string[] };
        w.bars = [];

        const look = () => {
            const percent = Array.from(document.querySelectorAll('div')).find((el) => /^\d+% complete$/.test(el.textContent ?? ''));
            const card = percent?.parentElement;
            if (!percent || !card) return;

            const [label, count] = Array.from(card.querySelectorAll('span'));
            // The card itself counts too, so a role put on it is seen.
            const bars = [card, ...Array.from(card.querySelectorAll('*'))]
                .filter((el) => el.matches('[role="progressbar"], progress'))
                .map((bar) => {
                    const ids = (bar.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
                    const name = ids.length === 1 && document.getElementById(ids[0]) === label
                        ? 'named by its label'
                        : `named ${JSON.stringify(ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' '))}`;
                    // No second copy of the name, no words of its own, no tab stop.
                    const extras = ['aria-label', 'aria-valuetext', 'tabindex']
                        .filter((a) => bar.hasAttribute(a))
                        .map((a) => `, ${a} ${JSON.stringify(bar.getAttribute(a))}`);
                    // The bar is the track the fill moves in.
                    const fill = (bar.firstElementChild as HTMLElement | null)?.style.width ? '' : ', with no fill inside';
                    return `progressbar ${name}, ${bar.getAttribute('aria-valuenow')} of ${bar.getAttribute('aria-valuemin')} to ${bar.getAttribute('aria-valuemax')}${extras.join('')}${fill}`;
                });

            const now = `${label?.textContent} ${count?.textContent} ${percent.textContent}: ${bars.join('; ') || 'no progressbar'}`;
            if (w.bars[w.bars.length - 1] !== now) w.bars.push(now);
        };

        new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });

const barsSeen = (page: Page) => page.evaluate(() => (window as unknown as { bars: string[] }).bars);

test('the Download ZIP bar is a progress bar named by its label, at the percent the card shows', async ({ browser }) => {
    const { receiver, close } = await received(browser, THREE);

    try {
        // The first file's read waits until the test lets it go, and every
        // other read 300 ms, as in slowReads.
        await receiver.evaluate(() => {
            const read = Blob.prototype.arrayBuffer;
            const w = window as unknown as { letGo: () => void };
            let first: Promise<void> | null = new Promise<void>((done) => {
                w.letGo = done;
            });
            Blob.prototype.arrayBuffer = function (this: Blob) {
                const wait = first ?? new Promise<void>((done) => setTimeout(done, 300));
                first = null;
                return wait.then(() => read.call(this));
            };
        });

        await watchBar(receiver);

        await zip(receiver).click();

        // Held on the first file: what Chromium's accessibility tree gives a
        // screen reader.
        const bar = receiver.getByRole('progressbar', { name: 'Processing: a.txt', exact: true });
        await expect(bar).toBeVisible({ timeout: 10_000 });
        await expect(bar).toHaveAttribute('aria-valuenow', '0');
        await receiver.evaluate(() => (window as unknown as { letGo: () => void }).letGo());

        await expect(zip(receiver)).toHaveText('Download ZIP', { timeout: 10_000 });

        expect(await barsSeen(receiver)).toEqual([
            'Processing: a.txt 0/3 0% complete: progressbar named by its label, 0 of 0 to 100',
            'Processing: b.txt 1/3 33% complete: progressbar named by its label, 33 of 0 to 100',
            'Processing: c.txt 2/3 67% complete: progressbar named by its label, 67 of 0 to 100',
            'Creating ZIP archive... 3/3 100% complete: progressbar named by its label, 100 of 0 to 100',
        ]);
    } finally {
        await close();
    }
});

test('the Download All bar is a progress bar named by its label, at the percent the card shows', async ({ browser }) => {
    const { receiver, close } = await received(browser, THREE);

    try {
        await watchBar(receiver);

        await all(receiver).click();

        await expect(all(receiver)).toHaveText('Downloading...');

        await expect(all(receiver)).toHaveText('Download All', { timeout: 10_000 });

        expect(await barsSeen(receiver)).toEqual([
            'Downloading: a.txt 1/3 33% complete: progressbar named by its label, 33 of 0 to 100',
            'Downloading: b.txt 2/3 67% complete: progressbar named by its label, 67 of 0 to 100',
            'Downloading: c.txt 3/3 100% complete: progressbar named by its label, 100 of 0 to 100',
        ]);
    } finally {
        await close();
    }
});
