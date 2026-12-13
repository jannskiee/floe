import { test, expect, type Locator } from '@playwright/test';

// ---------------------------------------------------------------------------
// The site footer's colors, measured in the browser.
//
// The home page, /download, /how-it-works, /privacy and /terms all draw the
// same footer (components/layout/Footer.tsx). Its links read at zinc-400. Its
// tagline was zinc-500, and its four column headings and its copyright line
// zinc-600: on the pages' zinc-950 they measured 4.12:1 and 2.58:1, under the
// 4.5:1 WCAG 1.4.3 asks of text this size. /r holds every line that carries
// information to zinc-400, its own footer included
// (lib/request/requestLook.test.ts), and the site footer follows it. Each
// page is measured, since each paints its own background behind the footer.
// ---------------------------------------------------------------------------

const PAGES = ['/', '/download', '/how-it-works', '/privacy', '/terms'];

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

/** A line the footer shows: on screen, at 4.5:1 or more on what is behind it
 *  (WCAG 1.4.3 AA for text under 18pt, or 14pt bold), and drawn in zinc-400,
 *  the color of the footer's links. */
async function expectReadable(locator: Locator, what: string) {
    await expect(locator, what).toBeVisible();
    const { text, background, token } = await seen(locator, '--color-zinc-400');
    expect(contrast(text, background), `${what} on its background`).toBeGreaterThanOrEqual(4.5);
    expect(text, `${what}, drawn in zinc-400`).toEqual(token);
}

// The default 1280 by 720, then a phone's size, where the footer stacks: a
// color set only above or below a breakpoint, or in one orientation, misses
// one of the two.
const SIZES = [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
];

test.describe('the site footer', () => {
    for (const path of PAGES) {
        test(`on ${path}, its tagline, column headings and copyright read at zinc-400`, async ({ page }) => {
            await page.goto(path);
            const footer = page.locator('footer');
            for (const size of SIZES) {
                await page.setViewportSize(size);
                await expectReadable(
                    footer.getByText('Open-source, peer-to-peer file transfer. MIT licensed.', { exact: true }),
                    'the tagline'
                );
                // Its last words are a span of their own.
                await expectReadable(footer.getByText('MIT licensed.', { exact: true }), "the tagline's last words");
                // CSS draws the headings in capitals; the page's text is as written.
                for (const heading of ['Product', 'Documentation', 'Project', 'Legal']) {
                    await expectReadable(footer.getByText(heading, { exact: true }), `the ${heading} heading`);
                }
                await expectReadable(footer.getByText(/^© \d{4} Floe\. Built on WebRTC\.$/), 'the copyright line');
                // The wordmark above the tagline is a paragraph too, and stays
                // white: a rule for every paragraph in the footer reaches it.
                const wordmark = await seen(footer.locator('p', { hasText: /^Floe$/ }), '--color-white');
                expect(wordmark.text, 'the Floe wordmark, still white').toEqual(wordmark.token);
            }
        });
    }
});
