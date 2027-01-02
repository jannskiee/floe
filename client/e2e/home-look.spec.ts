import { test, expect, type Locator, type Page } from '@playwright/test';
import { DESKTOP_VERSION } from '../lib/desktopRelease';

// ---------------------------------------------------------------------------
// The home page's quiet text, measured in the browser.
//
// The hero's second sentence, the words beside the byte counter, and in the
// sections below them the step numbers, labels, descriptions and fine print
// were zinc-500 or zinc-600: 4.12:1 and 2.58:1 on the page's zinc-950, and
// 2.66:1 on the demos' darker frames, under the 4.5:1 WCAG 1.4.3 asks of text
// this size. They read at zinc-400, as every line of /r that carries
// information does (lib/request/requestLook.test.ts). Icons, marks and the
// pictures inside the demos are not text to read, and stay dimmer.
// ---------------------------------------------------------------------------

/** The quiet lines that are always drawn, section by section. */
const LINES: Record<string, (string | RegExp)[]> = {
    'the hero': ['No accounts, no file storage, and no registration required.', 'transferred globally'],
    'How it works': ['01', '02', '03'],
    Privacy: ['The signaling server handles', 'It never sees', /^The floe\.one website also runs/],
    'Command line': [
        'Share files or entire folders',
        'Send through a Floe Desktop request link',
        'A short code is all the other side needs',
        'Updates itself in place, unless a package manager installed it',
        /^Also available via Scoop/,
        'go install',
        'terminal',
    ],
    Desktop: [
        'Ctrl+V a screenshot or files copied in Explorer',
        'Sent as folders, no zipping',
        'What you sent and received, stored locally',
        'Someone sends files to your PC from their browser',
        `v${DESKTOP_VERSION} · Windows`,
        `floe desktop · ${DESKTOP_VERSION}`,
    ],
};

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
        // A color still fading, as an install tab's does after a click, settles first.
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

/** A quiet line: on screen, at 4.5:1 or more on what is behind it (WCAG 1.4.3
 *  AA for text under 18pt, or 14pt bold), and drawn in zinc-400. */
async function expectReadable(locator: Locator, what: string) {
    await expect(locator, what).toBeVisible();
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

// The default 1280 by 720, then a phone's size, where the sections stack: a
// color set only above or below a breakpoint, or in one orientation, misses
// one of the two.
const SIZES = [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
];

async function expectLines(page: Page, lines: (string | RegExp)[]) {
    for (const size of SIZES) {
        await page.setViewportSize(size);
        for (const line of lines) await expectReadable(page.getByText(line, { exact: true }), `${line}`);
    }
}

/** The card offers its file picker once the page has hydrated, so clicks are handled. */
async function openHome(page: Page) {
    await page.goto('/');
    await expect(page.getByLabel('Choose files to send')).toBeAttached();
}

test.describe('home look', () => {
    for (const [section, lines] of Object.entries(LINES)) {
        test(`${section}: its quiet lines read at zinc-400`, async ({ page }) => {
            await page.goto('/');
            await expectLines(page, lines);
        });
    }

    test('Command line: the install tabs not selected read at zinc-400', async ({ page }) => {
        await openHome(page);
        const tab = (name: string) => page.locator('#cli').getByRole('button', { name, exact: true });
        const names = ['Windows', 'macOS', 'Linux'];
        for (const size of SIZES) {
            await page.setViewportSize(size);
            for (const selected of names) {
                await tab(selected).click();
                await expect(tab(selected)).toHaveAttribute('aria-pressed', 'true');
                await expectBrighter(tab(selected), `${selected}, selected`);
                for (const name of names.filter((n) => n !== selected)) {
                    await expectReadable(tab(name), `${name}, with ${selected} selected`);
                }
            }
        }
    });

    test('FAQ: the line that ends the steps reads at zinc-400', async ({ page }) => {
        await openHome(page);
        await page.getByRole('button', { name: 'How do I use Floe? (Step-by-step)', exact: true }).click();
        await expectLines(page, ["That's it! No accounts needed, no waiting for uploads."]);
        await expectBrighter(page.getByText('For Senders:', { exact: true }), 'For Senders:');
    });

    test('/download: the label of the same desktop demo reads at zinc-400', async ({ page }) => {
        await page.goto('/download');
        await expectLines(page, [`floe desktop · ${DESKTOP_VERSION}`]);
    });

    test('the words that stand out beside them stay brighter', async ({ page }) => {
        await page.goto('/');
        for (const size of SIZES) {
            await page.setViewportSize(size);
            await expectBrighter(page.getByText(/^Secure, encrypted P2P file transfer\./), "the hero's first sentence");
            await expectBrighter(page.locator('number-flow-react'), 'the byte counter');
            await expectBrighter(page.getByText('Command line', { exact: true }), "a section's eyebrow");
            await expectBrighter(page.getByRole('heading', { name: 'Drop your files' }), "a step's title");
            await expectBrighter(page.getByText('floe update', { exact: true }), 'a command');
            await expectBrighter(page.getByRole('link', { name: 'Installation guide' }), 'Installation guide');
            await expectBrighter(page.getByText('Paste to send', { exact: true }), "a feature's name");
            const tab = page.locator('#cli').getByRole('button', { name: 'Linux', exact: true });
            await tab.hover();
            await expectBrighter(tab, 'an install tab under the pointer');
        }
    });

    test('icons, marks and the pictures in the demos stay out of zinc-400', async ({ page }) => {
        // With reduced motion both demos draw their last frame at once.
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto('/');
        await expect(page.getByText('avg 1.3 MB/s')).toBeVisible();
        // In the sections under the hero: every icon, every part hidden from
        // screen readers, and the prompt before the install command.
        const marks = page
            .locator('section:not(:has(h1))')
            .locator('svg, [aria-hidden="true"], [aria-hidden="true"] *, .select-none');
        await expect(marks).not.toHaveCount(0);
        const lightened = await marks.evaluateAll((els) => {
            const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
            const drawn = (css: string) => {
                ctx.clearRect(0, 0, 1, 1);
                ctx.fillStyle = css;
                ctx.fillRect(0, 0, 1, 1);
                return ctx.getImageData(0, 0, 1, 1).data.join();
            };
            const zinc400 = drawn(getComputedStyle(document.documentElement).getPropertyValue('--color-zinc-400'));
            const gray = els.filter((el) => drawn(getComputedStyle(el).color) === zinc400);
            // By its classes, which name an icon ("lucide-copy"): an icon's own
            // paths have none and go by the icon's.
            return [...new Set(gray.map((el) => el.closest('[class]')?.getAttribute('class')))];
        });
        expect(lightened).toEqual([]);
    });
});
