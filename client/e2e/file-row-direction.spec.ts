import { test, expect, type Page } from '@playwright/test';
import { SHARE_LINK_TEXT } from './helpers';

// Both file lists of the main page draw a name with PathText
// (components/request/ArrivedList.tsx) and hand it no `own`, so no name turns
// its row: the row runs from the left and the name's end is the last thing in
// it, at the right, where a file type is looked for. A name in the receiving
// list is the other side's choice, and a turned row draws the end of a name at
// the left and its start at the right. Two rules that let some names turn a
// row were each beaten there:
//  - the name's first letter (what `own` rows follow, for a person's own
//    files): one right-to-left letter in front of "Scan.pdf", a run of spaces
//    and ".exe" read "exe." at the left and "Scan.pdf" at the right. Some of
//    those letters are the size of a dot (U+05D9) and some draw nothing
//    (U+0674);
//  - right-to-left script throughout before the last dot: Hebrew and NKo
//    letters that draw like Latin ones spelled a file type at the right, "ini"
//    or "txt", over a name that ends ".exe".
// A name that holds a right-to-left character is drawn in one piece, because
// its two halves side by side would each read from the right and stand in the
// wrong order.
//
// The end of a name is drawn in a left-to-right <bdi> inside a box that runs
// from the right, and a separator that ends the bidi paragraph ends the
// <bdi>'s say over what follows it: unfolded, "a.pdf", U+2029 and ".exe" read
// "exe. a.pdf" in Chromium, and WebKit started a second line. The cleaner of
// received names takes U+2028 and U+2029 out now, while a person's own names
// still reach PathText as they are, so PathText folds them, and every other
// character that ends a line or a paragraph, into spaces (oneLine in
// lib/request/pathTail.ts). A U+2069 that closes no isolate opened in the
// name ends the <bdi> the same way, and "a.pdf", U+2069 and ".exe" read
// "exe.a.pdf"; the cleaner takes it out of a received name, and the sending
// list draws a person's own name, so PathText leaves such a one out of what
// it draws (oneIsolate).

const PAD = ' '.repeat(30);
const ENDS_EXE = [
    // One right-to-left letter in front of a Latin name.
    `\u05D9Scan_2026-12-26.pdf${PAD}.exe`,
    `\u0674Scan_2026-12-27.pdf${PAD}.exe`,
    // Letters that draw like "ini" (vav with holam, het, vav with holam) and
    // like "txt" (NKo ra, alef, NKo ra).
    '\uFB4B\u05D7\uFB4B.2026-12-25.exe',
    `\u07D9\u05D0\u07D9.2026-12-28${PAD}.exe`,
    // A Hebrew name with a Latin word in it.
    '\u05D3\u05D5\u05D7 \u05E8\u05D1\u05E2\u05D5\u05E0\u05D9 \u05DE\u05E1\u05DB\u05DD \u05DC\u05E9\u05E0\u05EA 2026 final \u05D2\u05E8\u05E1\u05D4 \u05E1\u05D5\u05E4\u05D9\u05EA.exe',
    // Hebrew letters and nothing else before the dot.
    '\u05D3\u05D5\u05D7.exe',
    // A paragraph or line separator before the last dot: in a short name, in
    // one that is cut, and in one drawn in one piece (U+FEFF counts as a
    // right-to-left character and draws nothing).
    'a.pdf\u2029.exe',
    'Scan_2026-12-24.pdf\u2029.exe',
    'Scan_2026-12-23.pdf\u2028.exe',
    `\uFEFFScan_2026-12-22.pdf\u2029${PAD}.exe`,
    // A U+2069 that closes nothing, before the last dot.
    'Scan_2026-12-21.pdf\u2069.exe',
];
/** What tells a row of `name` from the others: the two separators above are
 *  folded into spaces and the receiving page has taken them and U+2069 out,
 *  while the sending page still holds U+2069, so the key leaves out both
 *  separators, U+2069 and every space. */
const key = (name: string) => name.replace(/[\u2028\u2029\u2069 ]/g, '');
const ENDS_PDF = [
    // Hebrew, and Arabic behind digits. Each is longer than its row at 390 px.
    '\u05D3\u05D5\u05D7 \u05E8\u05D1\u05E2\u05D5\u05E0\u05D9 \u05DE\u05E1\u05DB\u05DD \u05DC\u05E9\u05E0\u05EA 2026 \u05D2\u05E8\u05E1\u05D4 \u05E1\u05D5\u05E4\u05D9\u05EA \u05D5\u05DE\u05D0\u05D5\u05E9\u05E8\u05EA.pdf',
    '2026 \u062A\u0642\u0631\u064A\u0631 \u0645\u062C\u0644\u0633 \u0627\u0644\u0625\u062F\u0627\u0631\u0629 \u0627\u0644\u0633\u0646\u0648\u064A \u0627\u0644\u0646\u0647\u0627\u0626\u064A.pdf',
];
// Hebrew letters and spaces alone before the dot, so what the screen holds of
// it from left to right is known without a font: the letters in reverse, then
// ".pdf". Longer than PATH_TAIL, so two halves would split it.
const HEBREW_STEM = '\u05D3\u05D5\u05D7 \u05E8\u05D1\u05E2\u05D5\u05E0\u05D9 \u05DE\u05E1\u05DB\u05DD \u05E1\u05D5\u05E4\u05D9';
const IN_ORDER = `${HEBREW_STEM}.pdf`;
const IN_ORDER_ON_SCREEN = `${Array.from(HEBREW_STEM).reverse().join('')}.pdf`;

/** Each drawn name of the page: its direction, and the characters the screen
 *  holds of it from left to right. A character counts when it lies inside the
 *  name's part of the row and inside the piece (head or tail) that holds it. A
 *  piece that is cut carries an ellipsis at the edge it is cut at, and a
 *  character there may be under the ellipsis. */
async function drawnNames(page: Page) {
    return page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const out: { name: string; dir: string | null; seen: string }[] = [];
        const range = document.createRange();
        for (const root of Array.from(document.querySelectorAll('span[dir]'))) {
            const whole = root.querySelector(':scope > span.sr-only');
            const edge = root.getBoundingClientRect();
            if (!whole || edge.width === 0) continue;
            const chars: { x: number; c: string }[] = [];
            for (const piece of Array.from(root.querySelectorAll(':scope > span[aria-hidden="true"]'))) {
                const clip = piece.getBoundingClientRect();
                const style = getComputedStyle(piece);
                const texts = document.createTreeWalker(piece, NodeFilter.SHOW_TEXT);
                while (texts.nextNode()) {
                    const text = texts.currentNode as Text;
                    let at = 0;
                    // By code point, so a letter beyond U+FFFF is one character.
                    for (const ch of text.data) {
                        range.setStart(text, at);
                        range.setEnd(text, at + ch.length);
                        at += ch.length;
                        const box = range.getBoundingClientRect();
                        const inside = (b: DOMRect) => box.left >= b.left - 0.5 && box.right <= b.right + 0.5;
                        if (box.width > 0 && inside(clip) && inside(edge)) chars.push({ x: box.left, c: ch });
                    }
                }
                if (style.textOverflow === 'ellipsis' && piece.scrollWidth > piece.clientWidth) {
                    chars.push({ x: style.direction === 'rtl' ? clip.left - 1 : clip.right - 0.1, c: '\u2026' });
                }
            }
            chars.sort((a, b) => a.x - b.x);
            out.push({ name: whole.textContent ?? '', dir: root.getAttribute('dir'), seen: chars.map((k) => k.c).join('') });
        }
        return out;
    });
}

test('no name turns a row of the file lists, and each keeps its end at the right', async ({ browser }) => {
    const viewport = { width: 390, height: 844 };
    const senderCtx = await browser.newContext({ viewport });
    const receiverCtx = await browser.newContext({ viewport });
    // The receive is only here to fill the list: keep it out of the stats counter.
    await receiverCtx.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });
    try {
        const sender = await senderCtx.newPage();
        const receiver = await receiverCtx.newPage();
        const names = [...ENDS_EXE, ...ENDS_PDF, IN_ORDER];
        await sender.goto('/');
        await sender.locator('input[type="file"]').setInputFiles(
            names.map((name, k) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(64 + k) }))
        );
        await sender.getByRole('button', { name: /create secure link/i }).click();
        const link = sender.locator('code').filter({ hasText: SHARE_LINK_TEXT });
        await expect(link).toBeVisible({ timeout: 10_000 });
        await receiver.goto((await link.textContent())!.trim());
        await expect(receiver.locator('a[download]')).toHaveCount(names.length, { timeout: 30_000 });

        for (const width of [390, 1280]) {
            for (const [list, page] of [['the sending list', sender], ['the receiving list', receiver]] as const) {
                await page.setViewportSize({ width, height: 844 });
                const drawn = await drawnNames(page);
                const where = `${list} at ${width} px`;
                for (const name of names) {
                    const row = drawn.find((r) => key(r.name) === key(name));
                    expect.soft(row?.dir, `${where}, the direction of ${JSON.stringify(name)}`).toBe('ltr');
                    // The last thing in the row is the extension the file is saved with.
                    expect.soft(row?.seen.slice(-4), `${where}, the right end of ${JSON.stringify(name)}`).toBe(name.slice(-4));
                }
                // The Hebrew name reads in its own order, whole or cut at its
                // left: what is drawn of it is the end of what the whole name
                // draws. Two halves would put its last letters before its first.
                const shown = drawn.find((r) => r.name === IN_ORDER)?.seen ?? '';
                const kept = shown.slice(shown.indexOf('\u2026') + 1);
                expect.soft(kept.length, `${where}, how much of the Hebrew name is drawn`).toBeGreaterThanOrEqual(8);
                expect.soft(IN_ORDER_ON_SCREEN.endsWith(kept), `${where}, the Hebrew name reads ${JSON.stringify(kept)}`).toBe(true);
            }
        }
    } finally {
        await Promise.all([senderCtx.close(), receiverCtx.close()]);
    }
});
