import { describe, it, expect } from 'vitest';
import { PATH_TAIL, PATH_TEXT_MAX, holdsRtl, isRtl, oneIsolate, oneLine, splitTail } from './pathTail';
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

describe('holdsRtl', () => {
    // A row that may not turn (PathText without `own`) draws a name that holds
    // a right-to-left character in one piece, and every other name in two
    // halves. Neither way turns the row, so nothing here can move the end of
    // a name: a wrong answer costs a name its best cut and nothing else.
    const hex = (text: string) => `U+${text.codePointAt(0)!.toString(16).toUpperCase()}`;

    it('finds a right-to-left character wherever it stands in a name', () => {
        for (const name of [
            '\u05D3\u05D5\u05D7.pdf',
            '2026 \u062A\u0642\u0631\u064A\u0631.pdf',
            'Report \u05D3\u05D5\u05D7 2026.pdf',
            'Scan_2026-12-25.pdf \u05D0.exe',
            'report.\u05D3\u05D5\u05D7',
            '\uFB50\uFB51.txt',
            '\uFEED\uFEE1\uFEAF.1000234567.exe',
        ]) {
            expect(holdsRtl(name), name).toBe(true);
        }
    });

    it('counts every character of those blocks, a letter or not', () => {
        // A digit, a point, a full stop, the tatweel, a letter that draws
        // nothing, a letter of the last block, an unassigned code point and
        // the invisible U+FEFF.
        for (const one of ['\u0660', '\u05B4', '\u06D4', '\u0640', '\u0674', '\uFE76', '\u0590', '\uFEFF']) {
            expect(holdsRtl(`Scan${one}.pdf`), hex(one)).toBe(true);
        }
    });

    it('finds none in a name of other scripts', () => {
        for (const name of [
            '',
            'Scan_2026-12-25.pdf',
            'r\u00E9sum\u00E9 final.docx',
            '\u62A5\u544A 2026.pdf',
            '\uD83D\uDCC4 notes.txt',
            // Fullwidth letters, and the block right before the Hebrew one.
            '\uFF33\uFF43\uFF41\uFF4E.pdf',
            '\u0531\u0532.txt',
            // A text-direction override is no character of those blocks. The
            // receiving page has taken it out by then (sanitizeFileName).
            'photo\u202Egnp.exe',
        ]) {
            expect(holdsRtl(name), name).toBe(false);
        }
    });

    it('does not count the right-to-left scripts beyond U+FFFF', () => {
        // Phoenician and Adlam. Such a name is drawn in two halves, and no row
        // without `own` turns, however its name is drawn.
        expect(holdsRtl('\u{10900}\u{10901}.txt')).toBe(false);
        expect(holdsRtl('\u{1E900}\u{1E901}.txt')).toBe(false);
    });

    it('gives the same answer every time it is asked', () => {
        // A pattern with the g flag would remember where its last match ended.
        for (let k = 0; k < 4; k++) expect(holdsRtl('Scan \u05D0.pdf')).toBe(true);
    });
});

describe('oneLine', () => {
    // PathText draws a name in a left-to-right <bdi> inside a box that runs
    // from the right. A character that ends the bidi paragraph ends the <bdi>'s
    // say over the rest of the name, and the box then draws that rest from the
    // right: "a.pdf", U+2029 and ".exe" read "exe. a.pdf" in Chromium. WebKit
    // starts a second line at U+2028 and U+2029.
    const hex = (text: string) => `U+${text.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
    const BREAKS = ['\t', '\n', '\v', '\f', '\r', '\u001C', '\u001D', '\u001E', '\u001F', '\u0085', '\u2028', '\u2029'];

    it('folds each character that ends a line or a bidi paragraph into one space', () => {
        for (const one of BREAKS) {
            expect(oneLine(`a.pdf${one}.exe`), hex(one)).toBe('a.pdf .exe');
        }
    });

    it('folds every one of them, wherever it stands, and keeps the length', () => {
        const name = `${BREAKS.join('')}Scan\u2029\u2029.pdf\r\n.exe\u2028`;
        const folded = oneLine(name);
        expect(folded).toBe(`${' '.repeat(BREAKS.length)}Scan  .pdf  .exe `);
        expect(folded.length).toBe(name.length);
    });

    it('leaves every other character as it is', () => {
        for (const name of [
            '',
            'Scan 2026-12-25.pdf',
            // The neighbors of the folded ranges: U+001B and U+0020, U+0084
            // and U+0086, U+2027 and U+202A. And the ellipsis, U+2026, which
            // displayPath writes into a long name after this.
            'a\u001Bb c',
            'a\u0084b\u0086c',
            'a\u2027b\u202Ac',
            'a\u2026b',
            // Spaces that are no separators, a zero-width joiner and U+FEFF.
            'a\u00A0b\u3000c',
            'a\u200Db\uFEFFc',
            '\u05D3\u05D5\u05D7 \u05E1\u05D5\u05E4\u05D9.pdf',
            '\uD83D\uDCC4 notes.txt',
        ]) {
            expect(oneLine(name), JSON.stringify(name)).toBe(name);
        }
    });

    it('gives the same answer every time it is asked', () => {
        for (let k = 0; k < 3; k++) expect(oneLine('a\u2029b\u2029c')).toBe('a b c');
    });
});

describe('oneIsolate', () => {
    // PathText draws the end of a name in a <bdi> inside a box that runs the
    // other way. A <bdi> is a bidi isolate, and a U+2069 in the name that
    // closes no isolate opened in the name closes the <bdi>'s: the box then
    // lays out what follows it, and "a.pdf", U+2069 and ".exe" read
    // "exe.a.pdf" in Chromium, Firefox and WebKit.
    const [LRI, RLI, FSI, PDI] = ['\u2066', '\u2067', '\u2068', '\u2069'];

    it('leaves out a U+2069 that closes nothing in the text', () => {
        expect(oneIsolate(`a.pdf${PDI}.exe`)).toBe('a.pdf.exe');
        expect(oneIsolate(`${PDI}Scan${PDI}${PDI}.pdf${PDI}`)).toBe('Scan.pdf');
        // The shape of two real names: a Hebrew word and a date, each with a
        // U+2069 behind it that nothing opened.
        expect(oneIsolate(`\u05D4\u05D0\u05E8\u05E5${PDI},_26_\u05D0\u05E4\u05E8\u05D9\u05DC_1923${PDI}.jpg`)).toBe(
            '\u05D4\u05D0\u05E8\u05E5,_26_\u05D0\u05E4\u05E8\u05D9\u05DC_1923.jpg'
        );
    });

    it('keeps a pair that belongs together, whichever character opened it', () => {
        for (const open of [LRI, RLI, FSI]) {
            const name = `Scan_${open}final${PDI}.pdf`;
            expect(oneIsolate(name), JSON.stringify(name)).toBe(name);
        }
    });

    it('counts pairs inside pairs, and leaves out only the one too many', () => {
        expect(oneIsolate(`${LRI}${RLI}x${PDI}${PDI}${PDI}.exe`)).toBe(`${LRI}${RLI}x${PDI}${PDI}.exe`);
        expect(oneIsolate(`${RLI}x${PDI}y${PDI}${FSI}z${PDI}`)).toBe(`${RLI}x${PDI}y${FSI}z${PDI}`);
        // One that stands before its opener closes nothing either.
        expect(oneIsolate(`${PDI}${RLI}x${PDI}.exe`)).toBe(`${RLI}x${PDI}.exe`);
    });

    it('keeps an opener that nothing closes', () => {
        for (const open of [LRI, RLI, FSI]) {
            const name = `a.pdf${open}.exe`;
            expect(oneIsolate(name), JSON.stringify(name)).toBe(name);
        }
    });

    it('takes nothing else for an opener', () => {
        // U+202A to U+202E open and close embeddings and overrides, U+200E,
        // U+200F and U+061C are marks, and U+2065 and U+206A are the neighbors
        // of the four. None of them opens an isolate, so a U+2069 behind one
        // still closes nothing.
        for (const other of ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u200E', '\u200F', '\u061C', '\u2065', '\u206A']) {
            expect(oneIsolate(`a${other}${PDI}.exe`), JSON.stringify(other)).toBe(`a${other}.exe`);
        }
    });

    it('leaves every other character as it is', () => {
        for (const name of [
            '',
            'Scan 2026-12-25.pdf',
            // U+202C ends an embedding or an override, never an isolate, and
            // U+2065 and U+206A are the neighbors of the four.
            'a\u202C.exe',
            'a\u202E\u202C.exe',
            'a\u202B\u202C.exe',
            'a\u2065b\u206Ac',
            'a\u200E\u200F\u061Cb',
            '\u05D3\u05D5\u05D7 \u05E1\u05D5\u05E4\u05D9.pdf',
            '\uD83D\uDCC4 notes.txt',
        ]) {
            expect(oneIsolate(name), JSON.stringify(name)).toBe(name);
        }
    });

    it('gives the same answer every time it is asked, and counts each text on its own', () => {
        for (let k = 0; k < 3; k++) expect(oneIsolate(`a${PDI}${FSI}b${PDI}${PDI}c`)).toBe(`a${FSI}b${PDI}c`);
        // An opener left open in one text opens nothing in the next.
        expect(oneIsolate(`a${RLI}b`)).toBe(`a${RLI}b`);
        expect(oneIsolate(`a.pdf${PDI}.exe`)).toBe('a.pdf.exe');
    });
});
