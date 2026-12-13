import { test, expect, type Browser, type BrowserContext, type Locator } from '@playwright/test';
import { RELAY_SIZE_LIMIT } from '../lib/relay';
import { formatBytes } from '../lib/utils';
import { SHARE_LINK_TEXT } from './helpers';

// ---------------------------------------------------------------------------
// The transfer card's counts, measured in the browser.
//
// The sending card's Files label and its count, and the receiving card's
// count line and its iOS tip, were zinc-600: on the card, zinc-900 at 60%
// over the page's zinc-950, they measured 2.43:1, under the 4.5:1 WCAG 1.4.3
// asks of text this size. They read at zinc-400, the color /r gives every
// line that carries information (lib/request/requestLook.test.ts). The count
// turns amber over the relay cap, and that stays as it is.
// ---------------------------------------------------------------------------

const FILES = ['a.txt', 'b.txt'].map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) }));
// Five bytes each.
const TOTAL = formatBytes(10);
// Safari on an iPhone, where the receiving card shows its tip
// (lib/receiveSummary.ts, isIosDevice).
const IPHONE_SAFARI =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const OVER_CAP = 'over-cap.bin';

type Rgb = [number, number, number];

/** The colors the eye gets at a line of text, and one theme color to compare
 *  them with, as sRGB. getComputedStyle hands back oklch, lab and color-mix
 *  values as written, so each one is drawn on a 1x1 canvas and read back,
 *  then the partly transparent backgrounds are stacked from the nearest
 *  opaque ancestor up. Copied from request-look.spec.ts (a test file cannot
 *  import another) without its focus ring, and with opacity: an opacity on
 *  the line or on anything around it fades the text as drawn, and the color
 *  the element computes does not show it. */
async function seen(locator: Locator, token: string): Promise<{ text: Rgb; background: Rgb; token: Rgb }> {
    return locator.evaluate((el, token) => {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no 2d context');
        // fillStyle ignores a color it cannot parse and keeps the old one, so
        // an unreadable value would be measured as whatever was set before.
        // It is set to a sentinel the page does not use first, and a value
        // that leaves the sentinel in place fails the test.
        const SENTINEL = '#010203';
        const rgba = (css: string): [number, number, number, number] => {
            ctx.fillStyle = SENTINEL;
            ctx.fillStyle = css;
            if (ctx.fillStyle === SENTINEL) throw new Error(`the canvas cannot read the color ${JSON.stringify(css)}`);
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
            return [r, g, b, a / 255];
        };
        const over = (top: [number, number, number, number], under: [number, number, number]) =>
            [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])) as [number, number, number];
        const layers: [number, number, number, number][] = [];
        for (let node: Element | null = el; node; node = node.parentElement) {
            const layer = rgba(getComputedStyle(node).backgroundColor);
            layers.push(layer);
            if (layer[3] >= 1) break;
        }
        // A page with no opaque background shows the canvas, which is white.
        let background: [number, number, number] = [255, 255, 255];
        for (const layer of layers.reverse()) background = over(layer, background);
        let opacity = 1;
        for (let node: Element | null = el; node; node = node.parentElement) {
            opacity *= Number(getComputedStyle(node).opacity);
        }
        const [r, g, b, a] = rgba(getComputedStyle(el).color);
        const [tr, tg, tb] = rgba(getComputedStyle(document.documentElement).getPropertyValue(token));
        return { text: over([r, g, b, a * opacity], background), background, token: [tr, tg, tb] as Rgb };
    }, token);
}

/** WCAG 2 contrast ratio. */
function contrast(a: Rgb, b: Rgb): number {
    const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: Rgb) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

/** A line the card shows: on screen, at 4.5:1 or more on what is behind it
 *  (WCAG 1.4.3 AA for text under 18pt, or 14pt bold), and drawn in zinc-400. */
async function expectReadable(locator: Locator, what: string) {
    await expect(locator, what).toBeVisible();
    const { text, background, token } = await seen(locator, '--color-zinc-400');
    expect(contrast(text, background), `${what} on the card`).toBeGreaterThanOrEqual(4.5);
    expect(text, `${what}, drawn in zinc-400`).toEqual(token);
}

/** A sending page that has picked `files` and made its link, and a receiving
 *  page, opted out of stats, that has opened it. */
async function linked(
    browser: Browser,
    {
        files = FILES,
        receiverAgent,
        prepareSender,
    }: {
        files?: { name: string; mimeType: string; buffer: Buffer }[];
        receiverAgent?: string;
        prepareSender?: (ctx: BrowserContext) => Promise<unknown>;
    } = {}
) {
    const senderCtx = await browser.newContext();
    await prepareSender?.(senderCtx);
    const receiverCtx = await browser.newContext(receiverAgent ? { userAgent: receiverAgent } : {});
    await receiverCtx.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    await sender.goto('/');
    await sender.getByLabel('Choose files to send').setInputFiles(files);
    await sender.getByRole('button', { name: /create secure link/i }).click();
    const link = sender.locator('code').filter({ hasText: SHARE_LINK_TEXT });
    await expect(link).toBeVisible({ timeout: 10_000 });
    await receiver.goto((await link.textContent())!.trim());
    return { sender, receiver, close: () => Promise.all([senderCtx.close(), receiverCtx.close()]) };
}

// The default 1280 by 720, then a phone's size: a color set only above or
// below a breakpoint, or in one orientation, misses one of the two.
const SIZES = [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
];

test.describe('main page look', () => {
    test("the sending card's Files label and count read at zinc-400", async ({ page }) => {
        await page.goto('/');
        await page.getByLabel('Choose files to send').setInputFiles(FILES);
        for (const size of SIZES) {
            await page.setViewportSize(size);
            // CSS draws both in capitals; the page's text is as written.
            await expectReadable(page.getByText('Files', { exact: true }), 'the Files label');
            await expectReadable(page.getByText(`2 · ${TOTAL}`, { exact: true }), 'the count');
        }
    });

    test("the receiving card's count line and its iOS tip read at zinc-400", async ({ browser }) => {
        const { receiver, close } = await linked(browser, { receiverAgent: IPHONE_SAFARI });
        try {
            await expect(receiver.locator('a[download]')).toHaveCount(2, { timeout: 60_000 });
            for (const size of SIZES) {
                await receiver.setViewportSize(size);
                await expectReadable(receiver.getByText(`2 files (${TOTAL})`, { exact: true }), 'the count line');
                await expectReadable(
                    receiver.getByText('Tip: Use "Download ZIP" for the best experience on iOS.', { exact: true }),
                    'the iOS tip'
                );
                // The file names keep their white: a rule for every line in
                // the panel reaches them too.
                const name = await seen(receiver.getByText('a.txt', { exact: true }).first(), '--color-white');
                expect(name.text, 'a file name, still white').toEqual(name.token);
            }
        } finally {
            await close();
        }
    });

    test('the count stays amber when a relayed send is over the cap', async ({ browser }) => {
        const { sender, close } = await linked(browser, {
            files: [{ name: OVER_CAP, mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024, 7) }],
            // relay-gate.spec.ts's relayed sender: every local candidate in
            // the sender's stats reads as a relay candidate, and the file
            // named OVER_CAP as one byte over the cap, so the page blocks the
            // send before it reads a byte. A rest parameter keeps
            // getStats.length at 0, which simple-peer needs.
            prepareSender: (ctx) =>
                ctx.addInitScript(({ name, size }: { name: string; size: number }) => {
                    const getStats = RTCPeerConnection.prototype.getStats;
                    RTCPeerConnection.prototype.getStats = function (this: RTCPeerConnection, ...args: unknown[]) {
                        const real = getStats as (...a: unknown[]) => Promise<RTCStatsReport>;
                        return real.apply(this, args).then((report) => {
                            const copy = new Map<string, Record<string, unknown>>();
                            report.forEach((stat: Record<string, unknown>, id: string) => {
                                copy.set(id, stat.type === 'local-candidate' ? { ...stat, candidateType: 'relay' } : stat);
                            });
                            return copy as unknown as RTCStatsReport;
                        });
                    } as typeof getStats;
                    const realSize = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!.get!;
                    Object.defineProperty(Blob.prototype, 'size', {
                        configurable: true,
                        get() {
                            return this instanceof File && this.name === name ? size : realSize.call(this);
                        },
                    });
                }, { name: OVER_CAP, size: RELAY_SIZE_LIMIT + 1 }),
        });
        try {
            await expect(sender.getByText('Transfer blocked. Relay limit exceeded.')).toBeVisible({ timeout: 30_000 });
            const cap = formatBytes(RELAY_SIZE_LIMIT);
            const count = sender.getByText(`1 · ${formatBytes(RELAY_SIZE_LIMIT + 1)} / ${cap}`, { exact: true });
            await expect(count).toBeVisible();
            const { text, token } = await seen(count, '--color-amber-500');
            expect(text, 'the count over the cap, drawn in amber-500').toEqual(token);
        } finally {
            await close();
        }
    });
});
