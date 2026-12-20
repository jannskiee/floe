import { test, expect, type Locator } from '@playwright/test';
import { DESKTOP_RELEASE_DATE, DESKTOP_VERSION } from '../lib/desktopRelease';

// ---------------------------------------------------------------------------
// The quiet text of /download, and "On this page" on the privacy policy and
// the terms of use, measured in the browser.
//
// On /download, the version line under the Store badge, the heading of "Other
// ways to run Floe" and the four descriptions under it were zinc-500: 4.12:1
// on the page's zinc-950, under the 4.5:1 WCAG 1.4.3 asks of text this size.
// "On this page" on the legal pages was zinc-500 above the contents and
// zinc-600 (2.58:1) beside them. They read at zinc-400, as the footer does
// (footer-look.spec.ts), at the same size and weight. The dots in the version
// line, and the numbers, markers and icons of the legal pages, are not text to
// read, and keep their colors. The desktop demo on /download is the home
// page's, and is left alone here.
// ---------------------------------------------------------------------------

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
    return locator.evaluate(async (el, token) => {
        // A color still fading, as "On this page" does under the pointer, settles first.
        await Promise.all(el.getAnimations().map((a) => a.finished));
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

/** A quiet line: on screen, at its size and a regular weight, at 4.5:1 or
 *  more on what is behind it (WCAG 1.4.3 AA for text under 18pt, or 14pt
 *  bold), and drawn in zinc-400. */
async function expectReadable(locator: Locator, what: string, size: string) {
    await expect(locator, what).toBeVisible();
    await expect(locator, `${what}, its size`).toHaveCSS('font-size', size);
    await expect(locator, `${what}, its weight`).toHaveCSS('font-weight', '400');
    const { text, background, token } = await seen(locator, '--color-zinc-400');
    expect(contrast(text, background), `${what}, on its background`).toBeGreaterThanOrEqual(4.5);
    expect(text, `${what}, drawn in zinc-400`).toEqual(token);
}

/** Words that stand out from the quiet lines beside them. */
async function expectBrighter(locator: Locator, what: string) {
    await expect(locator, what).toBeVisible();
    const { text, background, token } = await seen(locator, '--color-zinc-400');
    expect(contrast(text, background), `${what}, brighter than zinc-400`).toBeGreaterThan(contrast(token, background));
}

// The default 1280 by 720, then a phone's size, where the rows stack: a color
// set only above or below a breakpoint, or in one orientation, misses one of
// the two.
const SIZES = [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
];

// "On this page" is a label beside the contents from 1024 px wide (lg) and a
// summary above them below that, so each is measured at two widths of its own
// range, one held upright and one on its side, for the same reason.
const BESIDE = [
    { width: 1280, height: 720 },
    { width: 1024, height: 1366 },
];
const ABOVE = [
    { width: 390, height: 844 },
    { width: 844, height: 390 },
];

const LEGAL = [
    { path: '/privacy', callout: 'The short version' },
    { path: '/terms', callout: 'Disclaimer' },
];

test.describe('download look', () => {
    test('/download: the version line under the Store badge reads at zinc-400', async ({ page }) => {
        await page.goto('/download');
        for (const size of SIZES) {
            await page.setViewportSize(size);
            // Two runs of words in one line, between dots, before the link to
            // the release notes, which keeps its zinc-400 and its underline.
            await expectReadable(page.getByText(`v${DESKTOP_VERSION}`), `the version, v${DESKTOP_VERSION}`, '12px');
            await expectReadable(page.getByText(DESKTOP_RELEASE_DATE), `the date, ${DESKTOP_RELEASE_DATE}`, '12px');
            const notes = await seen(page.getByRole('link', { name: 'Release notes' }), '--color-zinc-400');
            expect(notes.text, 'the link Release notes, still zinc-400').toEqual(notes.token);
        }
    });

    test('/download: the heading and the descriptions of Other ways to run Floe read at zinc-400', async ({ page }) => {
        await page.goto('/download');
        const lines: [Locator, string, string][] = [
            [page.getByRole('heading', { name: 'Other ways to run Floe' }), 'Other ways to run Floe', '11px'],
            [page.getByText(/^For machines without Store access/), 'For machines without Store access…', '14px'],
            [
                page.getByText('One file with nothing else to install, for servers, scripts, and machines with no screen.', {
                    exact: true,
                }),
                'One file with nothing else to install…',
                '14px',
            ],
            [
                page.getByText('SHA-256 sums for every asset, this release on GitHub, and the full release history.', {
                    exact: true,
                }),
                'SHA-256 sums for every asset…',
                '14px',
            ],
            [
                page.getByText('Found a bug? A report is the most useful thing you can send.', { exact: true }),
                'Found a bug?…',
                '14px',
            ],
        ];
        for (const size of SIZES) {
            await page.setViewportSize(size);
            for (const [line, what, size] of lines) await expectReadable(line, what, size);
        }
    });

    for (const { path } of LEGAL) {
        test(`${path}: On this page reads at zinc-400, beside the contents and above them`, async ({ page }) => {
            await page.goto(path);
            for (const size of BESIDE) {
                await page.setViewportSize(size);
                await expectReadable(
                    page.getByRole('navigation', { name: 'On this page' }).getByText('On this page', { exact: true }),
                    `On this page, beside the contents at ${size.width} px`,
                    '11px'
                );
            }
            for (const size of ABOVE) {
                await page.setViewportSize(size);
                await expectReadable(
                    page.locator('summary', { hasText: 'On this page' }),
                    `On this page, above the contents at ${size.width} px`,
                    '11px'
                );
            }
        });
    }

    test('the words that stand out beside them stay brighter', async ({ page }) => {
        await page.goto('/download');
        const main = page.locator('main');
        for (const size of SIZES) {
            await page.setViewportSize(size);
            await expectBrighter(main.getByText('Download', { exact: true }), 'the Download eyebrow');
            await expectBrighter(page.getByRole('heading', { level: 1 }), 'the headline, Floe Desktop');
            for (const name of ['GitHub release', 'Command line', 'Checksums', 'Feedback']) {
                await expectBrighter(main.getByText(name, { exact: true }), `the name ${name}`);
            }
            await expectBrighter(page.getByRole('link', { name: 'Installer .exe' }), 'the link Installer .exe');
            // The lines that are zinc-400 already stay so.
            const already: [Locator, string][] = [
                [page.getByText(/^The same encrypted, peer-to-peer transfer/), 'the paragraph under the headline'],
                [page.getByText(/^From the Microsoft Store it installs/), 'the first line under the version'],
                [main.getByText('floe-desktop.exe', { exact: true }), 'floe-desktop.exe'],
            ];
            for (const [line, what] of already) {
                const { text, token } = await seen(line, '--color-zinc-400');
                expect(text, `${what}, still zinc-400`).toEqual(token);
            }
        }
        for (const { path, callout } of LEGAL) {
            await page.goto(path);
            // The pointer stays off the contents: a row brightens under it.
            await page.mouse.move(0, 0);
            for (const size of SIZES) {
                await page.setViewportSize(size);
                await expectBrighter(page.locator('header').getByText('Legal', { exact: true }), `${path}: the Legal eyebrow`);
                await expectBrighter(page.getByRole('heading', { level: 1 }), `${path}: the title`);
                await expectBrighter(page.getByText(callout, { exact: true }), `${path}: ${callout}`);
                // The labels of the dates under the title are zinc-400 already.
                const label = await seen(page.locator('header dt').first(), '--color-zinc-400');
                expect(label.text, `${path}: the first date label, still zinc-400`).toEqual(label.token);
                // So are the names in the list of sections.
                const row = await seen(page.locator('li[data-toc-id] a:not([aria-current])').first(), '--color-zinc-400');
                expect(row.text, `${path}: the first name in the contents, still zinc-400`).toEqual(row.token);
            }
            await page.setViewportSize(ABOVE[0]);
            const summary = page.locator('summary', { hasText: 'On this page' });
            await summary.hover();
            await expectBrighter(summary, `${path}: On this page under the pointer`);
            const hovered = await seen(summary, '--color-zinc-300');
            expect(hovered.text, `${path}: On this page under the pointer, still zinc-300`).toEqual(hovered.token);
        }
    });

    test('the dots, numbers, markers and icons keep their colors', async ({ page }) => {
        await page.goto('/download');
        const dots = page.locator('p', { hasText: `v${DESKTOP_VERSION}` }).getByText('·', { exact: true });
        await expect(dots).toHaveCount(2);
        for (const dot of await dots.all()) {
            const { text, token } = await seen(dot, '--color-zinc-700');
            expect(text, 'a dot in the version line, at zinc-700').toEqual(token);
        }
        // The caption row under the demo is the demo's, and hidden from screen
        // readers: the theme's zinc-500, which draws it, stays as it is.
        const caption = page.locator('main div[aria-hidden="true"]').filter({ hasText: /\S/ });
        await expect(caption).toHaveCount(1);
        const { text, token } = await seen(caption, '--color-zinc-400');
        expect(text, 'the caption row under the demo, not zinc-400').not.toEqual(token);
        for (const { path } of LEGAL) {
            await page.goto(path);
            // The pointer stays off the contents: a row's number brightens under it.
            await page.mouse.move(0, 0);
            // Beside the title and in the text: every icon, every part hidden
            // from screen readers that draws a glyph, and the list markers.
            const marks = page
                .locator('header, main')
                .locator('svg, [aria-hidden="true"], [aria-hidden="true"] *, .select-none');
            await expect(marks).not.toHaveCount(0);
            const moved = await marks.evaluateAll(async (els) => {
                // A color still fading settles first.
                await Promise.all(els.flatMap((el) => el.getAnimations()).map((a) => a.finished));
                const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
                const drawn = (css: string) => {
                    ctx.clearRect(0, 0, 1, 1);
                    ctx.fillStyle = css;
                    ctx.fillRect(0, 0, 1, 1);
                    return ctx.getImageData(0, 0, 1, 1).data.join();
                };
                const zinc600 = drawn(getComputedStyle(document.documentElement).getPropertyValue('--color-zinc-600'));
                // Every mark is zinc-600, apart from the number of the row you
                // are on, which is the ice accent.
                const gray = els.filter(
                    (el) =>
                        (el instanceof SVGElement || (el.textContent ?? '').trim() !== '') &&
                        !el.closest('[aria-current]') &&
                        drawn(getComputedStyle(el).color) !== zinc600
                );
                // By its classes, which name an icon ("lucide-chevron-down"):
                // an icon's own paths have none and go by the icon's.
                return [...new Set(gray.map((el) => el.closest('[class]')?.getAttribute('class')))];
            });
            expect(moved, `${path}: marks no longer zinc-600`).toEqual([]);
        }
    });
});
