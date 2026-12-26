import { test, expect, type Browser, type Locator, type Page } from '@playwright/test';
import { SHARE_LINK_TEXT } from './helpers';

// Both file lists on the main page used to cut a long name at its end, which is
// where the names of one batch differ, so on a phone photos taken seconds apart
// read the same. The whole name was only in a tooltip, which a tap never opens.
// A long name is shortened in the middle instead, as on /r (PathText in
// components/request/ArrivedList.tsx).

// Two photos from one camera, two from one chat and two parts of one export:
// the names of a pair differ only near their end.
const PAIRS = [
    ['IMG_20261225_101112345.jpg', 'IMG_20261225_101118877.jpg'],
    ['WhatsApp Image 2026-12-25 at 10.11.12.jpeg', 'WhatsApp Image 2026-12-25 at 10.14.40.jpeg'],
    [
        'Quarterly_Board_Pack_FINAL_reviewed_by_legal_and_the_finance_team_part_1.pdf',
        'Quarterly_Board_Pack_FINAL_reviewed_by_legal_and_the_finance_team_part_2.pdf',
    ],
];
// These two fit in both lists at both widths.
const SHORT = ['a.txt', 'IMG_1234_edit.jpg'];
// A right-to-left override makes this one read "photoexe.png". The sending
// page shows the person's own file as it is named. The receiving page shows
// the name it saves the file under, without the override (sanitizeFileName).
const TRICK = 'photo\u202Egnp.exe';
const CLEANED = 'photognp.exe';

/** A page that sent the files and a page that received them. */
async function bothLists(browser: Browser, width: number) {
    const viewport = { width, height: 844 };
    const senderCtx = await browser.newContext({ viewport });
    const receiverCtx = await browser.newContext({ viewport });
    // The receive is only here to fill the list: keep it out of the stats counter.
    await receiverCtx.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });
    const sender = await senderCtx.newPage();
    const receiver = await receiverCtx.newPage();
    const names = [...PAIRS.flat(), ...SHORT];
    const sent = [...names, TRICK];
    await sender.goto('/');
    await sender.locator('input[type="file"]').setInputFiles(
        sent.map((name) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(64) }))
    );
    await sender.getByRole('button', { name: /create secure link/i }).click();
    const link = sender.locator('code').filter({ hasText: SHARE_LINK_TEXT });
    await expect(link).toBeVisible({ timeout: 10_000 });
    await receiver.goto((await link.textContent())!.trim());
    await expect(receiver.locator('a[download]')).toHaveCount(sent.length, { timeout: 30_000 });
    return {
        lists: [
            { who: 'sending page', page: sender, names: sent },
            { who: 'receiving page', page: receiver, names: [...names, CLEANED] },
        ],
        close: () => Promise.all([senderCtx.close(), receiverCtx.close()]),
    };
}

/** A file's row, the tooltip with its whole name, and the name as the row
 *  draws it: the element right before the tooltip. */
function rowOf(page: Page, name: string) {
    const row = page.locator('.space-y-3 > div', { has: page.getByText(name, { exact: true }) }).last();
    const tooltip = row.getByText(name, { exact: true }).last();
    return { row, tooltip, line: tooltip.locator('xpath=preceding-sibling::*[1]') };
}

/** What the eye gets of a name: the characters that lie inside the name's
 *  part of the row and inside every box that clips them. A box that cuts its
 *  text off with an ellipsis loses the ellipsis's width too, read as "...". */
const drawn = (line: Locator) =>
    line.evaluate(async (el) => {
        await document.fonts.ready;
        // A name fitted by a script settles in the frame after a resize.
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const pen = document.createElement('canvas').getContext('2d')!;
        const range = document.createRange();
        const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let seen = '';
        while (texts.nextNode()) {
            const text = texts.currentNode as Text;
            let { left, right } = el.parentElement!.getBoundingClientRect();
            let dots = '';
            for (let box = text.parentElement; box; box = box.parentElement) {
                const style = getComputedStyle(box);
                if (style.overflowX === 'visible') continue;
                const edge = box.getBoundingClientRect();
                let end = 0;
                if (style.textOverflow === 'ellipsis' && box.scrollWidth > box.clientWidth) {
                    pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
                    end = pen.measureText('\u2026').width;
                    dots = '...';
                }
                const startsRight = style.direction === 'rtl';
                left = Math.max(left, edge.left + (startsRight ? end : 0));
                right = Math.min(right, edge.right - (startsRight ? 0 : end));
            }
            for (let i = 0; i < text.length; i++) {
                range.setStart(text, i);
                range.setEnd(text, i + 1);
                const at = range.getBoundingClientRect();
                if (at.left >= left - 0.5 && at.right <= right + 0.5) seen += text.data[i];
            }
            seen += dots;
        }
        return seen;
    });

for (const width of [390, 1280]) {
    test(`both file lists show how a long name ends, ${width} px wide`, async ({ browser }) => {
        const { lists, close } = await bothLists(browser, width);
        try {
            for (const { who, page } of lists) {
                const lost: string[] = [];
                for (const [a, b] of PAIRS) {
                    // The end starts at the first character in which the two differ.
                    const end = [...a].findIndex((c, i) => c !== b[i]);
                    for (const name of [a, b]) {
                        const seen = await drawn(rowOf(page, name).line);
                        if (seen[0] !== name[0] || !seen.endsWith(name.slice(end))) lost.push(`${name} reads ${seen}`);
                    }
                }
                expect.soft(lost, `${who}, ${width} px wide: names without their start or their end`).toEqual([]);
            }
        } finally {
            await close();
        }
    });
}

test('a name that fits is drawn whole, and every name keeps its line, its width and its look', async ({ browser }) => {
    const { lists, close } = await bothLists(browser, 390);
    try {
        for (const { who, page, names } of lists) {
            const sending = who === 'sending page';
            for (const width of [390, 1280]) {
                await page.setViewportSize({ width, height: 844 });
                // The wide window has room for a photo's name too, and on the
                // sending page for a chat picture's.
                const wide = width < 640 ? [] : PAIRS.slice(0, sending ? 2 : 1).flat();
                for (const name of [...SHORT, names[names.length - 1], ...wide]) {
                    expect.soft(await drawn(rowOf(page, name).line), `${who}, ${width} px wide`).toBe(name);
                }
                // A received name has a cap of its own, narrower on a phone.
                const cap = sending ? width : width < 640 ? 140 : 250;
                const off: string[] = [];
                for (const name of names) {
                    const box = (await rowOf(page, name).line.boundingBox())!;
                    if (Math.round(box.height) !== 20 || box.width > cap + 0.5) off.push(`${name}: ${box.width} by ${box.height}`);
                }
                expect.soft(off, `${who}, ${width} px wide: names that are not one 20 px line, or are wider than ${cap} px`).toEqual([]);
            }
            // The color of a class of the page, as the browser states it.
            const color = await page.evaluate((className) => {
                const el = document.body.appendChild(Object.assign(document.createElement('i'), { className }));
                const { color } = getComputedStyle(el);
                el.remove();
                return color;
            }, sending ? 'text-zinc-400' : 'text-white');
            for (const name of [SHORT[1], PAIRS[2][0]]) {
                // The last piece of the name, wherever its classes sit.
                const piece = rowOf(page, name).line.locator('xpath=descendant-or-self::*').last();
                for (const [property, value] of Object.entries({ color, 'font-weight': '500', cursor: 'help' })) {
                    await expect.soft(piece, `${who}, ${name}`).toHaveCSS(property, value, { timeout: 2_000 });
                }
            }
        }
    } finally {
        await close();
    }
});

test('a screen reader is given each name once and whole', async ({ browser }) => {
    const { lists, close } = await bothLists(browser, 390);
    try {
        for (const { who, page, names } of lists) {
            for (const name of names) {
                // The row's text comes first, then its button.
                const [text] = (await rowOf(page, name).row.ariaSnapshot({ timeout: 5_000 })).split('\n');
                expect.soft(text, who).toBe(`- text: ${name} 64 Bytes`);
            }
        }
    } finally {
        await close();
    }
});

test('the tooltip with the whole name opens from both ends of a cut name', async ({ browser }) => {
    const { lists, close } = await bothLists(browser, 1280);
    try {
        for (const { who, page } of lists) {
            const { line, tooltip } = rowOf(page, PAIRS[2][0]);
            const { width } = (await line.boundingBox())!;
            for (const [end, x] of [['start', 2], ['end', width - 2]] as const) {
                await page.mouse.move(0, 0);
                await expect(tooltip).toHaveCSS('opacity', '0', { timeout: 5_000 });
                await line.hover({ position: { x, y: 10 }, timeout: 5_000 });
                await expect(tooltip, `${who}, over the ${end} of the name`).toHaveCSS('opacity', '1', { timeout: 5_000 });
            }
        }
    } finally {
        await close();
    }
});
