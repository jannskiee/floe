/**
 * A page the browser has translated.
 *
 * Page translation (Chrome's, Edge's, Google's) takes each text node out of the
 * page and puts <font> elements in its place. React still holds the old node,
 * so when it later takes that text out, or puts an icon in front of it, the DOM
 * call throws, React gives up, and the whole page is replaced by "Something went
 * wrong", with every received file that was not saved yet.
 *
 * Measured 2026-12-25 with Google's own translator (translate_a/element.js) on
 * the sending page: every send ended that way, on the line at the foot of the
 * card, and the receiver read "The sender ended the transfer before it
 * finished." beside a file that had arrived whole. translate() below does what
 * that script does to a text, without the network, and ends the same way.
 *
 * It also writes a change into the text it made, so words built from parts
 * ("{done} of {all}") stood still: the percentage and the time left of the first
 * second stayed beside a bar that moved.
 *
 * So a text that stands beside something that comes and goes has an element of
 * its own, which translation leaves in place, words that change are one string
 * in one, and a readout of numbers is marked translate="no". The tests walk what
 * a page shows and changes, and fail on anything React does to a node that is
 * gone.
 */

import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { SHARE_LINK_TEXT } from './helpers';

interface TranslatedWindow {
    __gone: string[];
    __percents: string[];
    __translate: () => void;
}

/** Ready to be translated, with "Contribute to global stats" off, as every
 *  receiving page in the suite. */
async function translatable(ctx: BrowserContext): Promise<BrowserContext> {
    await ctx.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
        const w = window as unknown as TranslatedWindow;

        // What React did to a node that was gone, by its text: a failure names the
        // place, and a page that carried on some other way is caught too. First
        // the calls that throw.
        w.__gone = [];
        const meet = (child: Node | null, parent: Node) => {
            if (child && child.parentNode !== parent) w.__gone.push(child.textContent ?? '');
        };
        const { removeChild, insertBefore } = Node.prototype;
        Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
            meet(child, this);
            return removeChild.call(this, child) as T;
        };
        Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, before: Node | null): T {
            meet(before, this);
            return insertBefore.call(this, node, before) as T;
        };

        // Then the words it changed where nobody sees them.
        const taken = new WeakSet<Node>();
        const words = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeValue')!;
        Object.defineProperty(Node.prototype, 'nodeValue', {
            ...words,
            set(this: Node, next: string | null) {
                const last = words.get!.call(this);
                if (taken.has(this) && next !== last) w.__gone.push(`${last} -> ${next}`);
                words.set!.call(this, next);
            },
        });

        const translate = (root: Node) => {
            const texts: Text[] = root.nodeType === Node.TEXT_NODE ? [root as Text] : [];
            const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            while (walk.nextNode()) texts.push(walk.currentNode as Text);
            for (const text of texts) {
                const at = text.parentElement;
                if (!at || !text.data.trim() || at.closest('font, code, script, style, svg, textarea, [translate="no"]')) continue;
                const outer = document.createElement('font');
                const inner = document.createElement('font');
                inner.textContent = text.data;
                outer.append(inner);
                taken.add(text);
                text.replaceWith(outer);
            }
        };
        // Each percentage the page has shown beside a bar, noted here because a
        // test that asks from outside misses some of them on a busy machine.
        w.__percents = [];
        const notePercent = () => {
            for (const { textContent } of document.querySelectorAll('main span')) {
                if (textContent && /^[0-9]+%$/.test(textContent) && !w.__percents.includes(textContent)) w.__percents.push(textContent);
            }
        };

        // The whole page once, then every text that comes later, as the
        // translator does.
        w.__translate = () => {
            translate(document.body);
            new MutationObserver((changes) => {
                notePercent();
                for (const change of changes) {
                    for (const node of change.type === 'characterData' ? [change.target] : change.addedNodes) {
                        if (node.isConnected) translate(node);
                    }
                }
            }).observe(document.body, { childList: true, subtree: true, characterData: true });
        };
    });
    return ctx;
}

const translate = (page: Page) => page.evaluate(() => (window as unknown as TranslatedWindow).__translate());

/** React touched nothing that was gone, and the page is still Floe's. */
async function stillWhole(page: Page, after: string) {
    expect(await page.evaluate(() => (window as unknown as TranslatedWindow).__gone), after).toEqual([]);
    await expect(page.getByRole('heading', { name: 'Something went wrong' }), after).toHaveCount(0);
}

/** Holds the sending page 25 ms for every part of a file, as send-status.spec.ts
 *  does, so that a send runs long enough to see what moves on both pages. What is
 *  sent does not change. */
async function slowSender(ctx: BrowserContext): Promise<BrowserContext> {
    await ctx.addInitScript(() => {
        const send = RTCDataChannel.prototype.send;
        RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: never) {
            if (typeof data !== 'string') {
                const until = performance.now() + 25;
                while (performance.now() < until) { /* hold the page */ }
            }
            return send.call(this, data);
        } as typeof send;
    });
    return ctx;
}

/** The percentage beside the bar moves twice at least. */
async function percentMoves(page: Page, which: string) {
    await expect.poll(async () => {
        const seen = await page.evaluate(() => (window as unknown as TranslatedWindow).__percents);
        if (seen.length > 2) return 'moves';
        const gone = await page.getByRole('heading', { name: 'Something went wrong' }).count();
        return gone ? 'the page is gone' : `stands at ${seen.join(', ')}`;
    }, { message: `the percentage on ${which}`, timeout: 20_000 }).toBe('moves');
}

// The first one, 96 parts, takes about two and a half seconds on a page held so.
const FILES = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name, i) => ({ name, mimeType: 'text/plain', buffer: Buffer.alloc(i ? 18 : 24 * 1024 * 1024, name) }));

test('a send and a receive between two translated pages end as on any page', async ({ browser }) => {
    const senderCtx = await slowSender(await translatable(await browser.newContext()));
    const receiverCtx = await translatable(await browser.newContext({ acceptDownloads: true }));
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();

    try {
        await sender.goto('/');
        await expect(sender.locator('input[type="file"]')).toBeAttached();
        await translate(sender);
        await sender.locator('input[type="file"]').setInputFiles(FILES);
        await sender.getByRole('button', { name: 'Remove d.txt' }).click();
        await sender.getByRole('button', { name: 'Create secure link (3 files)' }).click({ timeout: 10_000 });
        const link = sender.locator('code').filter({ hasText: SHARE_LINK_TEXT });
        await expect(link).toBeVisible({ timeout: 10_000 });

        // Held until the page is translated, so that the two joining steps change
        // on a translated page whatever the machine's speed.
        let letTheSocketGo = () => {};
        const held = new Promise<void>((go) => { letTheSocketGo = go; });
        await receiver.route('**/socket.io/**', async (route) => { await held; await route.continue(); });
        await receiver.goto((await link.textContent())!.trim());
        await expect(receiver.getByText('Waiting for the sender to start')).toBeVisible();
        await translate(receiver);
        letTheSocketGo();

        await Promise.all([percentMoves(sender, 'the sending page'), percentMoves(receiver, 'the receiving page')]);
        await expect(receiver.locator('a[download]')).toHaveCount(3, { timeout: 30_000 });
        await expect(sender.getByText('End-to-end encrypted. Files are never stored on a server.')).toBeVisible({ timeout: 10_000 });
        await stillWhole(sender, 'the sending page, after the send');
        await expect(receiver.getByText('The sender ended the transfer before it finished.')).toHaveCount(0);
        await expect(receiver.getByText('3 files (24 MB)')).toBeVisible();

        for (const [name, files] of [['Download All', 3], ['Download ZIP', 1]] as const) {
            const saved: string[] = [];
            receiver.on('download', (download) => saved.push(download.suggestedFilename()));
            await receiver.getByRole('button', { name }).click();
            await expect.poll(() => saved.length, { message: name, timeout: 20_000 }).toBe(files);
            await expect(receiver.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'false');
            await stillWhole(receiver, name);
            receiver.removeAllListeners('download');
        }
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

test('the buttons beside a share link change their words', async ({ browser }) => {
    const ctx = await translatable(await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] }));
    const page = await ctx.newPage();

    try {
        await page.goto('/');
        await expect(page.locator('input[type="file"]')).toBeAttached();
        await translate(page);
        await page.locator('input[type="file"]').setInputFiles(FILES);
        await page.getByRole('button', { name: /create secure link/i }).click();
        const copy = page.getByRole('button', { name: /^(Copy link|Copied)$/ });
        await copy.click();
        await expect(copy).toHaveText('Copied', { timeout: 10_000 });
        await expect(copy).toHaveText('Copy', { timeout: 10_000 });
        await stillWhole(page, 'after both changes of the Copy button');
        await page.getByRole('button', { name: 'Show QR', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Hide QR', exact: true })).toBeVisible();
        await stillWhole(page, 'after Show QR');
    } finally {
        await ctx.close();
    }
});

test.describe('the in-app browser card', () => {
    // Instagram's in-app browser on Android, as in copied-mark.spec.ts.
    test.use({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.0.0 Mobile Safari/537.36 Instagram 350.0.0.0.0 Android',
        viewport: { width: 390, height: 844 },
        permissions: ['clipboard-read', 'clipboard-write'],
    });

    test('its Copy button says Link copied, then its own words again', async ({ page, context }) => {
        await translatable(context);
        await page.goto('/');
        await expect(page.getByRole('heading', { name: 'Open in your browser' })).toBeVisible();
        await translate(page);
        const copy = page.getByRole('button', { name: /^(Copy link to paste in browser|Link copied)$/ });
        await copy.click();
        await expect(copy).toHaveText('Link copied', { timeout: 10_000 });
        await expect(copy).toHaveText('Copy link to paste in browser', { timeout: 10_000 });
        await stillWhole(page, 'after both changes');
    });
});
