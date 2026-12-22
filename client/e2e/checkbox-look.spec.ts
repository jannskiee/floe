import { test, expect, type Locator } from '@playwright/test';
import { randomUUID } from 'crypto';

type Rgb = [number, number, number];

interface BoxSeen {
    border: Rgb;
    background: Rgb;
    surround: Rgb;
    zinc500: Rgb;
    zinc400: Rgb;
    width: number;
    height: number;
    borderWidth: number;
}

async function seenBox(locator: Locator): Promise<BoxSeen> {
    return locator.evaluate((el) => {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no 2d context');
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
        const behind = (from: Element | null): [number, number, number] => {
            const layers: [number, number, number, number][] = [];
            for (let node = from; node; node = node.parentElement) {
                const layer = rgba(getComputedStyle(node).backgroundColor);
                layers.push(layer);
                if (layer[3] >= 1) break;
            }
            let color: [number, number, number] = [255, 255, 255];
            for (const layer of layers.reverse()) color = over(layer, color);
            return color;
        };

        const style = getComputedStyle(el);
        const surround = behind(el.parentElement);
        const background = behind(el);
        const border = over(rgba(style.borderTopColor), surround);
        const rootStyle = getComputedStyle(document.documentElement);
        const z500 = rgba(rootStyle.getPropertyValue('--color-zinc-500').trim());
        const z400 = rgba(rootStyle.getPropertyValue('--color-zinc-400').trim());
        const rect = el.getBoundingClientRect();
        return {
            border,
            background,
            surround,
            zinc500: [z500[0], z500[1], z500[2]] as [number, number, number],
            zinc400: [z400[0], z400[1], z400[2]] as [number, number, number],
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            borderWidth: parseFloat(style.borderTopWidth),
        };
    });
}

function contrast(a: Rgb, b: Rgb): number {
    const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: Rgb) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

const sameRgb = (a: Rgb, b: Rgb, tol = 2) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

test('Network relay fallback: the unticked box is outlined at 3:1 or more, in zinc-500', async ({ page }) => {
    await page.goto('/');
    await page
        .locator('input[type=file]:not([webkitdirectory])')
        .first()
        .setInputFiles({ name: 'contrast.txt', mimeType: 'text/plain', buffer: Buffer.from('contrast') });

    const checkbox = page.getByRole('checkbox', { name: 'Network relay fallback' });
    await expect(checkbox).toBeChecked();
    const box = checkbox.locator('xpath=following-sibling::div[1]');
    await box.click();
    await expect(checkbox).not.toBeChecked();
    await page.mouse.move(0, 0);

    await expect
        .poll(
            async () => {
                const s = await seenBox(box);
                return sameRgb(s.border, s.zinc500) ? contrast(s.border, s.surround) : 0;
            },
            { message: 'unticked relay box outline should be zinc-500 at >= 3:1 contrast', timeout: 5_000 }
        )
        .toBeGreaterThanOrEqual(3);
});

test('Contribute to global stats: the unticked box is outlined at 3:1 or more, in zinc-500', async ({ page }) => {
    await page.goto(`/#room=${randomUUID()}`);
    const checkbox = page.getByRole('checkbox', { name: 'Contribute to global stats' });
    await expect(checkbox).toBeChecked();
    const box = checkbox.locator('xpath=following-sibling::div[1]');
    await box.click();
    await expect(checkbox).not.toBeChecked();
    await page.mouse.move(0, 0);

    await expect
        .poll(
            async () => {
                const s = await seenBox(box);
                return sameRgb(s.border, s.zinc500) ? contrast(s.border, s.surround) : 0;
            },
            { message: 'unticked stats box outline should be zinc-500 at >= 3:1 contrast', timeout: 5_000 }
        )
        .toBeGreaterThanOrEqual(3);
});

test('Network relay fallback: hover, ticked, inside, and geometry guards', async ({ page }) => {
    await page.goto('/');
    await page
        .locator('input[type=file]:not([webkitdirectory])')
        .first()
        .setInputFiles({ name: 'guard.txt', mimeType: 'text/plain', buffer: Buffer.from('guard') });

    const checkbox = page.getByRole('checkbox', { name: 'Network relay fallback' });
    const box = checkbox.locator('xpath=following-sibling::div[1]');

    const ticked = await seenBox(box);
    expect(sameRgb(ticked.border, [255, 255, 255]), 'ticked: the outline, in white').toBe(true);
    expect(sameRgb(ticked.background, [255, 255, 255]), 'ticked: the inside, in white').toBe(true);

    await box.click();
    await page.mouse.move(0, 0);
    await expect.poll(async () => sameRgb((await seenBox(box)).background, (await seenBox(box)).surround)).toBe(true);
    const unticked = await seenBox(box);
    expect(unticked.width, 'unticked: the box, as big as it was').toBe(16);
    expect(unticked.height, 'unticked: the box, as big as it was').toBe(16);
    expect(unticked.borderWidth, 'unticked: the outline, as thin as it was').toBe(1);

    await box.hover();
    await expect
        .poll(async () => sameRgb((await seenBox(box)).border, (await seenBox(box)).zinc400), {
            message: 'under the pointer: the outline, in zinc-400',
            timeout: 5_000,
        })
        .toBe(true);
});

test('Contribute to global stats: hover, ticked, inside, and geometry guards', async ({ page }) => {
    await page.goto(`/#room=${randomUUID()}`);
    const checkbox = page.getByRole('checkbox', { name: 'Contribute to global stats' });
    const box = checkbox.locator('xpath=following-sibling::div[1]');

    const ticked = await seenBox(box);
    expect(sameRgb(ticked.border, [255, 255, 255]), 'ticked: the outline, in white').toBe(true);
    expect(sameRgb(ticked.background, [255, 255, 255]), 'ticked: the inside, in white').toBe(true);

    await box.click();
    await page.mouse.move(0, 0);
    await expect.poll(async () => sameRgb((await seenBox(box)).background, (await seenBox(box)).surround)).toBe(true);
    const unticked = await seenBox(box);
    expect(unticked.width, 'unticked: the box, as big as it was').toBe(16);
    expect(unticked.height, 'unticked: the box, as big as it was').toBe(16);
    expect(unticked.borderWidth, 'unticked: the outline, as thin as it was').toBe(1);

    await box.hover();
    await expect
        .poll(async () => sameRgb((await seenBox(box)).border, (await seenBox(box)).zinc400), {
            message: 'under the pointer: the outline, in zinc-400',
            timeout: 5_000,
        })
        .toBe(true);
});
