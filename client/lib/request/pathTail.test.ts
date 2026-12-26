import { describe, it, expect } from 'vitest';
import { PATH_TAIL, PATH_TEXT_MAX, isRtl, isRtlName, splitTail } from './pathTail';
import { displayPath } from './visitorCopy';

describe('splitTail', () => {
    it('keeps the file name and extension in the tail', () => {
        const [head, tail] = splitTail('Wedding photos June 2026 full set/DSC_4000.NEF');
        expect(tail).toBe('t/DSC_4000.NEF');
        expect(tail.endsWith('DSC_4000.NEF')).toBe(true);
        expect(head + tail).toBe('Wedding photos June 2026 full set/DSC_4000.NEF');
    });

    it('leaves a short text whole in the tail', () => {
        expect(splitTail('a.txt')).toEqual(['', 'a.txt']);
        expect(splitTail('x'.repeat(PATH_TAIL))).toEqual(['', 'x'.repeat(PATH_TAIL)]);
        expect(splitTail('')).toEqual(['', '']);
    });

    it('keeps a boundary space on its side, so the row reads the same', () => {
        expect(splitTail('Meeting notes from the planning call.txt', 8)).toEqual([
            'Meeting notes from the planning ',
            'call.txt',
        ]);
        expect(splitTail('abc defgh.txt', 9)).toEqual(['abc ', 'defgh.txt']);
    });

    it('never splits an emoji sequence, a flag or an accent', () => {
        const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}';
        const flag = '\u{1F1EF}\u{1F1F5}';
        const accent = 'é';
        const text = `${'a'.repeat(20)}${family}${flag}${accent}.jpg`;
        // 4 graphemes from the end: '.', 'j', 'p', 'g'; 7 reaches back through
        // the accent, the flag and the family whole.
        const [head, tail] = splitTail(text, 7);
        expect(tail).toBe(`${family}${flag}${accent}.jpg`);
        expect(head).toBe('a'.repeat(20));
        const [, one] = splitTail(text, 5);
        expect(one).toBe(`${accent}.jpg`);
    });

    it('rows ask displayPath for a text whose own "..." sits past any visible head', () => {
        const long = `${'folder/'.repeat(40)}IMG_20261008_143512.jpg`;
        const shown = displayPath(long, PATH_TEXT_MAX);
        expect(Array.from(shown).length).toBeLessThanOrEqual(PATH_TEXT_MAX);
        const [head, tail] = splitTail(shown);
        expect(tail.endsWith('143512.jpg')).toBe(true);
        // The card row shows at most about 58 characters, the tail included.
        expect(head.indexOf('...')).toBeGreaterThan(58 - PATH_TAIL);
    });
});

describe('isRtl', () => {
    it('follows the first strong character, as dir="auto" does', () => {
        expect(isRtl('report.pdf')).toBe(false);
        expect(isRtl('דוח רבעוני.pdf')).toBe(true);
        expect(isRtl('تقرير مجلس.docx')).toBe(true);
        // Digits, spaces and punctuation are not strong.
        expect(isRtl('2026 - تقرير.pdf')).toBe(true);
        expect(isRtl('2026 - report تقرير.pdf')).toBe(false);
        expect(isRtl('Резюме.txt')).toBe(false);
        expect(isRtl('履歴書.txt')).toBe(false);
        expect(isRtl('2026_10_08.jpg')).toBe(false);
        expect(isRtl('')).toBe(false);
    });

    // A row drawn from the right has the end of its name, the extension, at the
    // left. The right-to-left blocks also hold digits, points, punctuation, the
    // tatweel and the invisible U+FEFF, and none of them is a reason to draw a
    // Latin name that way.
    it('lets no digit, point, punctuation or invisible character of those blocks turn a Latin name', () => {
        const latin = 'Scan_2026-12-25.pdf';
        const leads = ['\uFEFF', '\u0660', '\u06F1', '\u05B0', '\u060C', '\u061B', '\u05BE', '\uFD3E', '\u0640'];
        for (const lead of leads) {
            expect(isRtl(lead + latin), `U+${lead.charCodeAt(0).toString(16).toUpperCase()}`).toBe(false);
        }
        expect(isRtl('\u0661\u0662\u0663 report.pdf')).toBe(false);
    });

    // The same for what a rule could let through by its category: the modifier
    // letters besides the tatweel (Lm), the four kinds of symbol (So, Sc, Sk,
    // Sm) and code points with nothing assigned to them (Cn).
    it('lets no modifier letter, symbol or unassigned code point of those blocks turn one either', () => {
        const latin = 'Scan_2026-12-25.pdf';
        const leads = ['\u06E5', '\u07F4', '\u06DE', '\uFDFC', '\uFBB2', '\u0606', '\u0590', '\u05FF', '\uFDD0'];
        for (const lead of leads) {
            expect(isRtl(lead + latin), `U+${lead.charCodeAt(0).toString(16).toUpperCase()}`).toBe(false);
        }
    });

    it('still reads a right-to-left name behind one of those from the right', () => {
        expect(isRtl('\u0661\u0662\u0663 \u062A\u0642\u0631\u064A\u0631.pdf')).toBe(true);
        expect(isRtl('\uFEFF\u05D3\u05D5\u05D7.pdf')).toBe(true);
        expect(isRtl('(\u05D0) a.txt')).toBe(true);
        expect(isRtl('\u0640\u0633\u0644\u0627\u0645.txt')).toBe(true);
        // A presentation form is a letter too.
        expect(isRtl('\uFE8D\uFEDF.txt')).toBe(true);
        expect(isRtl('\uFB50\uFB51.txt')).toBe(true);
        expect(isRtl('\uFB2A\uFB2B.txt')).toBe(true);
    });
});

describe('isRtlName', () => {
    const pad = ' '.repeat(30);
    const hex = (text: string) => `U+${text.codePointAt(0)!.toString(16).toUpperCase()}`;

    it('turns the row of a name that is right to left throughout', () => {
        expect(isRtlName('דוח רבעוני.pdf')).toBe(true);
        expect(isRtlName('تقرير مجلس.docx')).toBe(true);
        expect(isRtlName('2026 - تقرير (1).pdf')).toBe(true);
        expect(isRtlName('\u0661\u0662\u0663 \u062A\u0642\u0631\u064A\u0631.pdf')).toBe(true);
        expect(isRtlName('\uFEFF\u05D3\u05D5\u05D7_2026-12-25 [3].jpg')).toBe(true);
        // A path in a dropped folder, a name with no extension and a name that
        // starts with its only dot.
        expect(isRtlName('תמונות/חופשה 2026/דוח.pdf')).toBe(true);
        expect(isRtlName('דוח')).toBe(true);
        expect(isRtlName('.דוח')).toBe(true);
    });

    it('turns nothing that isRtl leaves alone', () => {
        for (const name of ['report.pdf', '2026_10_08.jpg', '', 'Резюме.txt', '履歴書.txt', '2026 - report تقرير.pdf']) {
            expect(isRtl(name), name).toBe(false);
            expect(isRtlName(name), name).toBe(false);
        }
        expect(isRtlName(`\uFEFFScan_2026-12-25.pdf${pad}.exe`)).toBe(false);
        expect(isRtlName(`\u0660Scan_2026-12-25.pdf${pad}.exe`)).toBe(false);
    });

    // The names isRtl turns by their first letter alone. The first four leads
    // are letters the size of a dot, a comma or an apostrophe; the next two
    // draw nothing in a row (measured in Chromium 159 on Windows, Arial).
    it('lets no right-to-left letter in front of a Latin name move its extension', () => {
        const latin = 'Scan_2026-12-25.pdf';
        const leads = ['\u05D9', '\uFE7A', '\uFE76', '\u08AD', '\u0674', '\uFC5E', '\u05D0', '\u0627'];
        for (const lead of leads) {
            const name = `${lead}${latin}${pad}.exe`;
            expect(isRtl(name), hex(lead)).toBe(true);
            expect(isRtlName(name), hex(lead)).toBe(false);
        }
        // A whole right-to-left word in front changes nothing.
        expect(isRtlName(`\u05D3\u05D5\u05D7 ${latin}${pad}.exe`)).toBe(false);
        // A dot at the very end is the last dot.
        expect(isRtlName(`\u05D9${latin}${pad}.exe.`)).toBe(false);
        expect(isRtlName(`\u05D92026${pad}.exe.`)).toBe(false);
    });

    // isRtl knows the Latin blocks and the scripts of the left-to-right
    // world, and not the look-alikes: fullwidth, mathematical and circled
    // letters. Before the last dot they keep the row from the left all the
    // same, because only what is on the list may stand there.
    it('counts a letter that only looks Latin as one', () => {
        const fakes = [
            '\uFF33\uFF43\uFF41\uFF4E\uFF0E\uFF50\uFF44\uFF46',
            '\u{1D5B2}\u{1D5BC}\u{1D5BA}\u{1D5C7}.\u{1D5C9}\u{1D5BD}\u{1D5BF}',
            '\u24C8\u24D2\u24D0\u24DD.\u24DF\u24D3\u24D5',
            'Scan\u2024pdf',
        ];
        for (const fake of fakes) {
            const name = `\u05D9${fake}${pad}.exe`;
            expect(isRtl(name), hex(fake)).toBe(true);
            expect(isRtlName(name), hex(fake)).toBe(false);
        }
    });

    it('keeps a name of mixed scripts from the left', () => {
        // Each of these turns on the request page, where the name is the
        // person's own. An emoji and a dash outside ASCII are not on the list
        // either: such a name loses the turn and nothing else.
        const mixed = ['(\u05D0) a.txt', 'דוח final.pdf', 'ארכיון.tar.gz', 'דוח 履歴.pdf', 'דוח \u{1F600}.pdf', 'דוח \u2013 טיוטה.pdf'];
        for (const name of mixed) {
            expect(isRtl(name), name).toBe(true);
            expect(isRtlName(name), name).toBe(false);
        }
    });

    // The limit of the rule, pinned so that it is a known one: with nothing
    // but digits behind the letter, the row turns and reads "exe." at its
    // left. Nothing before the last dot can spell another file type there.
    it('still turns a name whose part before the last dot is digits behind a right-to-left letter', () => {
        expect(isRtlName(`\u05D92026-12-25${pad}.exe`)).toBe(true);
    });
});
