import { test, expect, type Locator, type Page } from '@playwright/test';
import { SHARE_LINK_TEXT } from './helpers';

// With reduced motion on, nothing on the main page slides in, pulses or
// glides: the QR code, the Download All and Download ZIP pair, the Sending
// and Receiving lines and the two progress bars hold still, as they do in
// Floe Desktop and on /r. A spinner keeps turning: it is the one sign that
// the page is still at work. With no motion preference, every one of them
// moves as before.

const NAMES = ['a.txt', 'b.txt'];

/** The CSS animation an element is given, by name, or 'none'. */
const animation = (el: Locator) => el.evaluate((e) => getComputedStyle(e).animationName);

/** 'turns' while a spinner's animation runs, 'stopped' once it is finished,
 *  paused or gone. Two frames first: a spinner that has just appeared counts
 *  as running until its first frame, even one cut short to 0.01 ms. */
const spinner = (el: Locator) =>
    el.evaluate(async (e) => {
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        return e.getAnimations().some((a) => a.playState === 'running') ? 'turns' : 'stopped';
    });

/** 'glides' when a change in a bar's length is a transition, 'jumps' when it
 *  is not. */
const bar = (el: Locator) =>
    el.evaluate((e) => {
        const s = getComputedStyle(e);
        const timed = s.transitionDuration.split(',').some((d) => parseFloat(d) > 0);
        return s.transitionProperty !== 'none' && timed ? 'glides' : 'jumps';
    });

/** A status line at the foot of the card: a spinner and these words. */
const line = (page: Page, words: RegExp) => page.locator('div').filter({ hasText: words, has: page.locator('svg') });

/** Holds the send at its second file. Each file is a few bytes, read whole
 *  in one go, so the first read goes through and the next waits until the
 *  page's release() is called. */
const holdSecondFile = (page: Page) =>
    page.evaluate(() => {
        const read = Blob.prototype.arrayBuffer;
        let reads = 0;
        let release!: () => void;
        const released = new Promise<void>((done) => {
            release = done;
        });
        (window as unknown as { release: () => void }).release = release;
        Blob.prototype.arrayBuffer = function (this: Blob) {
            reads += 1;
            return reads === 1 ? read.call(this) : released.then(() => read.call(this));
        };
    });

/** Holds Download ZIP open: every read of a received file waits 300 ms. */
const slowReads = (page: Page) =>
    page.evaluate(() => {
        const read = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function (this: Blob) {
            return new Promise<ArrayBuffer>((done) => setTimeout(() => done(read.call(this)), 300));
        };
    });

for (const { reducedMotion, title, expected } of [
    {
        reducedMotion: 'reduce',
        title: 'with reduced motion on, nothing on the main page slides in, pulses or glides, and its spinners turn',
        expected: {
            qrCode: 'none',
            sendingLine: 'none',
            sendingSpinner: 'turns',
            receivingLine: 'none',
            receivingSpinner: 'turns',
            downloadButtons: 'none',
            transferBar: 'jumps',
            zipSpinner: 'turns',
            zipBar: 'jumps',
        },
    },
    {
        reducedMotion: 'no-preference',
        title: 'with no motion preference, the main page slides in, pulses and glides as before',
        expected: {
            qrCode: 'enter',
            sendingLine: 'pulse',
            sendingSpinner: 'turns',
            receivingLine: 'pulse',
            receivingSpinner: 'turns',
            downloadButtons: 'enter',
            transferBar: 'glides',
            zipSpinner: 'turns',
            zipBar: 'glides',
        },
    },
] as const) {
    test(title, async ({ browser }) => {
        const senderCtx = await browser.newContext();
        const receiverCtx = await browser.newContext();
        await receiverCtx.addInitScript(() => {
            try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
        });
        const sender = await senderCtx.newPage();
        const receiver = await receiverCtx.newPage();
        await sender.emulateMedia({ reducedMotion });
        await receiver.emulateMedia({ reducedMotion });
        try {
            await sender.goto('/');
            await sender
                .getByLabel('Choose files to send')
                .setInputFiles(NAMES.map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })));
            await holdSecondFile(sender);
            await sender.getByRole('button', { name: /create secure link/i }).click();
            const link = sender.locator('code').filter({ hasText: SHARE_LINK_TEXT });
            await expect(link).toBeVisible({ timeout: 10_000 });

            await sender.getByRole('button', { name: 'Show QR', exact: true }).click();
            const qrId = await sender.getByRole('button', { name: 'Hide QR', exact: true }).getAttribute('aria-controls');
            const seen: Record<string, string> = { qrCode: await animation(sender.locator(`[id="${qrId}"]`)) };

            // The first file is in and the second is held: both pages say so.
            await receiver.goto((await link.textContent())!.trim());
            await expect(receiver.locator('a[download]')).toHaveCount(1, { timeout: 60_000 });
            const sending = line(sender, /^Sending file 2 of 2\.\.\.$/);
            const receiving = line(receiver, /^Receiving file 2 of 2$/);
            seen.sendingLine = await animation(sending);
            seen.sendingSpinner = await spinner(sending.locator('svg'));
            seen.receivingLine = await animation(receiving);
            seen.receivingSpinner = await spinner(receiving.locator('svg'));

            await sender.evaluate(() => (window as unknown as { release: () => void }).release());
            await expect(receiver.locator('a[download]')).toHaveCount(2, { timeout: 60_000 });
            seen.downloadButtons = await animation(receiver.getByRole('button', { name: 'Download All' }).locator('..'));
            seen.transferBar = await bar(sender.locator('[data-slot="progress-indicator"]'));

            await slowReads(receiver);
            const zip = receiver.getByRole('button', { name: /^(Download ZIP|Zipping\.\.\.)$/ });
            await zip.click();
            await expect(zip).toHaveText('Zipping...');
            seen.zipSpinner = await spinner(zip.locator('svg'));
            seen.zipBar = await bar(receiver.getByText(/^\d+% complete$/).locator('..').locator('[style*="width"]'));
            await expect(zip).toHaveText('Download ZIP', { timeout: 10_000 });

            expect(seen).toEqual(expected);
        } finally {
            await Promise.all([senderCtx.close(), receiverCtx.close()]);
        }
    });
}
