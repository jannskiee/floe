import { test, expect, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'crypto';

// ---------------------------------------------------------------------------
// The transfer card's two checkboxes, measured in the browser: "Network relay
// fallback" on the sending card, and "Contribute to global stats" on the
// receiving card. The page hides the real checkbox and draws a box beside it.
// Unticked, that box was outlined in zinc-600: 2.43:1 on the card, under the
// 3:1 WCAG 1.4.11 asks of what a control is recognized by. It is zinc-500.
// ---------------------------------------------------------------------------

type Rgb = [number, number, number];
const WHITE: Rgb = [255, 255, 255];

/** The colors the eye gets at a drawn box, as sRGB: its outline, its inside
 *  and the card around it, and three theme colors to compare them with.
 *  getComputedStyle hands back oklch and lab values as written, so each one is
 *  painted on a 1x1 canvas, read back, and laid over the color behind it.
 *  They hold while nothing dims the box, which is an opacity of 1. */
const seen = (box: Locator) =>
    box.evaluate(async (el) => {
        // The box fades from one look to the next: read it once it is there.
        await Promise.all(el.getAnimations().map((a) => a.finished));
        const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
        const over = (css: string, behind: Rgb): Rgb => {
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = css;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
            const mix = (top: number, under: number) => top * (a / 255) + under * (1 - a / 255);
            return [mix(r, behind[0]), mix(g, behind[1]), mix(b, behind[2])];
        };
        let card: Rgb = [255, 255, 255];
        const around: Element[] = [];
        for (let node = el.parentElement; node; node = node.parentElement) around.unshift(node);
        for (const node of around) card = over(getComputedStyle(node).backgroundColor, card);
        const inside = over(getComputedStyle(el).backgroundColor, card);
        const outline = over(getComputedStyle(el).borderTopColor, inside);
        const theme = (name: string) => over(getComputedStyle(document.documentElement).getPropertyValue(name), card);
        const [zinc400, zinc500, zinc600] = ['400', '500', '600'].map((step) => theme(`--color-zinc-${step}`));
        const opacity = Math.min(...[...around, el].map((node) => Number(getComputedStyle(node).opacity)));
        return { outline, inside, card, opacity, zinc400, zinc500, zinc600 };
    });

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

// The default 1280 by 720, then a phone's size: a color set only above or
// below a breakpoint misses one of the two.
const SIZES = [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
];

const CARDS = [
    {
        name: 'Network relay fallback',
        open: async (page: Page) => {
            await page.goto('/');
            const file = { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') };
            await page.getByLabel('Choose files to send').setInputFiles(file);
        },
    },
    { name: 'Contribute to global stats', open: (page: Page) => page.goto(`/#room=${randomUUID()}`) },
];

/** Unticks the checkbox with the keyboard, and moves focus on. After a click
 *  the pointer would still rest on the label, and brighten the outline. */
async function untick(checkbox: Locator) {
    await checkbox.press('Space');
    await expect(checkbox).not.toBeChecked();
    await checkbox.press('Tab');
}

for (const { name, open } of CARDS) {
    test(`${name}: the unticked box is outlined at 3:1 or more, in zinc-500`, async ({ page }) => {
        await open(page);
        const checkbox = page.getByRole('checkbox', { name });
        const box = checkbox.locator('xpath=following-sibling::div[1]');
        await untick(checkbox);
        for (const size of SIZES) {
            await page.setViewportSize(size);
            const { outline, card, opacity, zinc500, zinc600 } = await seen(box);
            expect(contrast(outline, card), `the outline on the card, ${size.width} px wide`).toBeGreaterThanOrEqual(3);
            expect(outline, `the outline, ${size.width} px wide, in zinc-500`).toEqual(zinc500);
            expect(outline, 'the theme keeps a zinc-600 of its own').not.toEqual(zinc600);
            expect(opacity, 'nothing dims the box').toBe(1);
        }
    });

    test(`${name}: white when ticked, empty when not, brighter under the pointer`, async ({ page }) => {
        await open(page);
        const checkbox = page.getByRole('checkbox', { name });
        const box = checkbox.locator('xpath=following-sibling::div[1]');
        const ticked = await seen(box);
        expect(ticked.outline, 'ticked: the outline, in white').toEqual(WHITE);
        expect(ticked.inside, 'ticked: the inside, in white').toEqual(WHITE);

        await untick(checkbox);
        const rest = await seen(box);
        expect(rest.inside, 'unticked: the inside, the same as the card').toEqual(rest.card);
        await expect(box, 'unticked: the box, as big as it was').toHaveCSS('width', '16px');
        await expect(box, 'unticked: the outline, as thin as it was').toHaveCSS('border-top-width', '1px');

        // The words are part of the label, so pointing at them counts too.
        await page.getByText(name, { exact: true }).hover();
        const pointed = await seen(box);
        expect(pointed.outline, 'under the pointer: the outline, in zinc-400').toEqual(pointed.zinc400);
        expect(contrast(pointed.outline, pointed.card), 'under the pointer: brighter than at rest').toBeGreaterThan(
            contrast(rest.outline, rest.card),
        );
    });
}

// ---------------------------------------------------------------------------
// The check mark in a Windows contrast theme (forced colors). The browser
// paints the box in the theme's colors, but leaves a color written on the
// check mark as it is. Written near black, it was lost on a dark theme's black
// box, and a ticked box looked the same as an unticked one.
// ---------------------------------------------------------------------------

/** What the eye gets inside a box, from a picture of it: the color that stands
 *  out the most, which is the check mark's, "on" the color that fills the box.
 *  With no check mark the two are the same. */
async function painted(box: Locator): Promise<string> {
    const picture = await box.screenshot({ animations: 'disabled' });
    return box.evaluate(async (_, png) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
        const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
        ctx.drawImage(bitmap, 0, 0);
        // The middle of the box, past the outline and its round corners. The
        // check mark leaves the first pixel of it, at the top left, free.
        const edge = 4 * devicePixelRatio;
        const { data } = ctx.getImageData(edge, edge, bitmap.width - 2 * edge, bitmap.height - 2 * edge);
        const pixel = (i: number) => [...data.slice(i, i + 3)];
        const fill = pixel(0);
        const away = (color: number[]) => Math.max(...color.map((v, i) => Math.abs(v - fill[i])));
        let mark = fill;
        for (let i = 0; i < data.length; i += 4) if (away(pixel(i)) > away(mark)) mark = pixel(i);
        return `${mark} on ${fill}`;
    }, picture.toString('base64'));
}

test.describe('the check mark', () => {
    // At four pixels to the CSS pixel, the thin check mark has some inside
    // that no smoothing of its edges reaches.
    test.use({ deviceScaleFactor: 4 });

    for (const { name, open } of CARDS) {
        test(`${name}: in a contrast theme it has the theme's text color`, async ({ page }) => {
            await open(page);
            const checkbox = page.getByRole('checkbox', { name });
            const box = checkbox.locator('xpath=following-sibling::div[1]');
            // The two themes that Chromium has for this are white on black, and
            // black on white.
            const theme = (colorScheme: 'dark' | 'light') => page.emulateMedia({ forcedColors: 'active', colorScheme });
            await theme('dark');
            expect.soft(await painted(box), 'the ticked box, dark theme').toBe('255,255,255 on 0,0,0');
            await theme('light');
            expect.soft(await painted(box), 'the ticked box, light theme').toBe('0,0,0 on 255,255,255');
            await untick(checkbox);
            expect.soft(await painted(box), 'the unticked box, light theme').toBe('255,255,255 on 255,255,255');
            await theme('dark');
            expect.soft(await painted(box), 'the unticked box, dark theme').toBe('0,0,0 on 0,0,0');
        });

        test(`${name}: without a contrast theme it is near black on white`, async ({ page }) => {
            await open(page);
            const box = page.getByRole('checkbox', { name }).locator('xpath=following-sibling::div[1]');
            for (const colorScheme of ['dark', 'light'] as const) {
                await page.emulateMedia({ forcedColors: 'none', colorScheme });
                expect.soft(await painted(box), `the ticked box, ${colorScheme} mode`).toBe('9,9,11 on 255,255,255');
            }
        });
    }
});
