import { describe, it, expect } from 'vitest';
import { unzipSync } from 'fflate';
import {
    buildZipEntries,
    dedupeFileName,
    sanitizeDisplayText,
    sanitizeFileName,
    sanitizeZipEntryName,
} from './download';
import { writeZip } from './zipWriter';

describe('dedupeFileName', () => {
    it('returns the original name when unused', () => {
        const used = new Set<string>();
        expect(dedupeFileName('photo.jpg', used)).toBe('photo.jpg');
    });

    it('adds the name to the used set', () => {
        const used = new Set<string>();
        dedupeFileName('doc.pdf', used);
        expect(used.has('doc.pdf')).toBe(true);
    });

    it('appends (1) on first collision with extension', () => {
        const used = new Set(['photo.jpg']);
        expect(dedupeFileName('photo.jpg', used)).toBe('photo (1).jpg');
    });

    it('appends (2) on second collision with extension', () => {
        const used = new Set(['photo.jpg', 'photo (1).jpg']);
        expect(dedupeFileName('photo.jpg', used)).toBe('photo (2).jpg');
    });

    it('handles files with no extension', () => {
        const used = new Set(['README']);
        expect(dedupeFileName('README', used)).toBe('README (1)');
    });

    it('handles multiple collisions in sequence', () => {
        const used = new Set<string>();
        dedupeFileName('file.txt', used); // file.txt
        dedupeFileName('file.txt', used); // file (1).txt
        dedupeFileName('file.txt', used); // file (2).txt
        expect([...used]).toEqual(['file.txt', 'file (1).txt', 'file (2).txt']);
    });

    it('numbers a dotfile at its end, as the Go engine does', () => {
        // A name whose only dot is its first character has no extension, so
        // a second .gitignore is '.gitignore (1)', not ' (1).gitignore'.
        const used = new Set(['.gitignore']);
        expect(dedupeFileName('.gitignore', used)).toBe('.gitignore (1)');
        expect(dedupeFileName('.gitignore', used)).toBe('.gitignore (2)');
        const inDir = new Set(['config/.env']);
        expect(dedupeFileName('config/.env', inDir)).toBe('config/.env (1)');
    });

    it('keeps the last extension of a dotfile that has one', () => {
        const used = new Set(['.env.local']);
        expect(dedupeFileName('.env.local', used)).toBe('.env (1).local');
    });
});

describe('sanitizeFileName', () => {
    it('keeps an ordinary name byte for byte', () => {
        expect(sanitizeFileName('photo.jpg')).toBe('photo.jpg');
        expect(sanitizeFileName('\u91cd\u8981\u6587\u4ef6.pdf')).toBe('\u91cd\u8981\u6587\u4ef6.pdf');
    });

    it('keeps only the last path segment', () => {
        expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
        expect(sanitizeFileName('a/b/c.txt')).toBe('c.txt');
        expect(sanitizeFileName('C:\\Windows\\System32\\evil.exe')).toBe('evil.exe');
    });

    it('replaces the characters Windows reserves', () => {
        expect(sanitizeFileName('backup:2026-08-19.log')).toBe('backup_2026-08-19.log');
        expect(sanitizeFileName('report<v2>.pdf')).toBe('report_v2_.pdf');
        expect(sanitizeFileName('a"b|c?d*e.txt')).toBe('a_b_c_d_e.txt');
    });

    it('removes control characters and text-direction overrides', () => {
        expect(sanitizeFileName('re\u0000port\r.pdf')).toBe('report.pdf');
        // Renders as "photoexe.png" in a file manager without the override.
        expect(sanitizeFileName('photo\u202egnp.exe')).toBe('photognp.exe');
    });

    it('removes the line and paragraph separators and keeps the characters beside them', () => {
        expect(sanitizeFileName('a\u2028b\u2029c.txt')).toBe('abc.txt');
        // U+2027 (hyphenation point) and U+202F (narrow no-break space) are in real names.
        expect(sanitizeFileName('a\u2027b\u202fc.txt')).toBe('a\u2027b\u202fc.txt');
        // So are the joiners, U+200C and U+200D: in Persian and Hindi words, and in emoji.
        expect(sanitizeFileName('a\u200cb\u200dc.txt')).toBe('a\u200cb\u200dc.txt');
    });

    it('trims trailing dots and spaces, which Windows drops while resolving', () => {
        expect(sanitizeFileName('evil.exe ')).toBe('evil.exe');
        expect(sanitizeFileName('report.  ')).toBe('report');
    });

    it('renames device names but not names that merely start with one', () => {
        expect(sanitizeFileName('NUL')).toBe('_NUL');
        expect(sanitizeFileName('nul')).toBe('_nul');
        expect(sanitizeFileName('COM1')).toBe('_COM1');
        expect(sanitizeFileName('CONTRACT.pdf')).toBe('CONTRACT.pdf');
        expect(sanitizeFileName('COM10')).toBe('COM10');
    });

    it('renames a name whose stem is a device name, which Windows 10 opens as the device', () => {
        expect(sanitizeFileName('aux.h')).toBe('_aux.h');
        expect(sanitizeFileName('a/nul .txt')).toBe('_nul .txt');
        expect(sanitizeFileName('LPT³')).toBe('_LPT³');
    });

    it('keeps a name that only starts with a device name', () => {
        for (const kept of ['CONTRACT.pdf', 'COM10.txt', 'console.log', 'auxiliary.h', '.aux', 'COM0.txt', 'COM⁴.txt']) {
            expect(sanitizeFileName(kept)).toBe(kept);
        }
    });

    it('caps a very long name, keeping the extension', () => {
        // An archive refuses an entry name too long for its header, so an
        // uncapped name would deny the ZIP to every other file in the transfer.
        const got = sanitizeFileName('a'.repeat(500) + '.txt');
        expect(got.length).toBeLessThanOrEqual(200);
        expect(got.endsWith('.txt')).toBe(true);
    });

    it('does not split a surrogate pair when capping', () => {
        const got = sanitizeFileName('\u{1F600}'.repeat(300));
        expect(got.length).toBeLessThanOrEqual(200);
        // A lone high surrogate would make the name unrenderable.
        expect(/[\uD800-\uDBFF]$/.test(got)).toBe(false);
    });

    it('falls back when nothing usable is left', () => {
        for (const bad of ['', '..', '.', '   ', '///', '...']) {
            expect(sanitizeFileName(bad)).toBe('received_file');
        }
    });

    it('falls back for a non-string, which the wire format allows', () => {
        for (const bad of [undefined, null, 42, {}, []]) {
            expect(sanitizeFileName(bad)).toBe('received_file');
        }
    });
});

describe('sanitizeZipEntryName', () => {
    it('preserves folder structure from a CLI folder send', () => {
        expect(sanitizeZipEntryName('project/src/main.go')).toBe('project/src/main.go');
    });

    it('drops segments that would escape the archive', () => {
        expect(sanitizeZipEntryName('../../esc.txt')).toBe('esc.txt');
        expect(sanitizeZipEntryName('a/../../b.txt')).toBe('a/b.txt');
        expect(sanitizeZipEntryName('/etc/passwd')).toBe('etc/passwd');
    });

    it('sanitizes every segment, not just the last', () => {
        expect(sanitizeZipEntryName('fol:der/fi*le.txt')).toBe('fol_der/fi_le.txt');
        expect(sanitizeZipEntryName('a\\b.txt')).toBe('a/b.txt');
    });

    it('renames __proto__, which the old zip() path swallowed', () => {
        expect(sanitizeZipEntryName('__proto__')).toBe('_proto_');
        expect(sanitizeZipEntryName('d/__proto__')).toBe('d/_proto_');
    });

    it('renames every decorated spelling of __proto__ too', () => {
        // The guard has to run AFTER sanitizing. Checking first let a trailing
        // space, a trailing dot or an invisible character rebuild the exact key
        // during sanitizing, and the file vanished from the archive again.
        for (const decorated of [
            '__proto__ ',
            '__proto__.',
            '__proto__\u0000',
            '__prot\u200eo__',
            '__proto__ . ',
        ]) {
            expect(sanitizeZipEntryName(decorated)).toBe('_proto_');
        }
    });

    it('renames a segment whose stem is a device name, folders included', () => {
        expect(sanitizeZipEntryName('src/aux.h')).toBe('src/_aux.h');
        expect(sanitizeZipEntryName('con.txt')).toBe('_con.txt');
        expect(sanitizeZipEntryName('nul .txt')).toBe('_nul .txt');
        expect(sanitizeZipEntryName('nul.d/a.txt')).toBe('_nul.d/a.txt');
        expect(sanitizeZipEntryName('COM¹.txt')).toBe('_COM¹.txt');
        // The first dot, not the last.
        expect(sanitizeZipEntryName('aux.tar.gz')).toBe('_aux.tar.gz');
        // After the trailing dot and space trim.
        expect(sanitizeZipEntryName('src/aux.h. ')).toBe('src/_aux.h');
    });

    it('keeps a segment that only starts with a device name', () => {
        for (const kept of ['CONTRACT.pdf', 'COM10.txt', 'console.log', 'auxiliary.h', '.aux', 'COM0.txt', 'COM⁴.txt']) {
            expect(sanitizeZipEntryName(kept)).toBe(kept);
            expect(sanitizeZipEntryName(`d/${kept}`)).toBe(`d/${kept}`);
        }
    });

    it('caps a long name after prefixing a device stem', () => {
        // An entry name over 65,535 bytes makes planZip refuse the whole ZIP.
        const got = sanitizeZipEntryName('aux.' + 'x'.repeat(70000));
        expect(got.startsWith('_aux.')).toBe(true);
        expect(got.length).toBeLessThanOrEqual(200);
    });

    it('strips the arabic letter mark, the fourth bidi control', () => {
        expect(sanitizeZipEntryName('a\u061cb.txt')).toBe('ab.txt');
        expect(sanitizeFileName('a\u061cb.txt')).toBe('ab.txt');
    });

    it('removes the line and paragraph separators from every segment', () => {
        expect(sanitizeZipEntryName('d\u2028ir/a\u2029b.txt')).toBe('dir/ab.txt');
    });

    it('caps each segment independently, keeping the folders', () => {
        const got = sanitizeZipEntryName('d/' + 'b'.repeat(500) + '.bin');
        const parts = got.split('/');
        expect(parts).toHaveLength(2);
        expect(parts[0]).toBe('d');
        expect(parts[1].length).toBeLessThanOrEqual(200);
        expect(parts[1].endsWith('.bin')).toBe(true);
    });

    it('never emits a leading, trailing or doubled separator', () => {
        for (const bad of ['/a//b/', 'a/./b', 'a/   /b', '//x//']) {
            const got = sanitizeZipEntryName(bad);
            expect(got.startsWith('/')).toBe(false);
            expect(got.endsWith('/')).toBe(false);
            expect(got.includes('//')).toBe(false);
        }
    });
});

describe('a name the 200-unit cap cuts', () => {
    const a = 'a'.repeat(199);
    const b = 'b'.repeat(50);
    const gap = ' '.repeat(250);

    it('ends in no dot or space', () => {
        expect(sanitizeFileName(a + '.' + b)).toBe(a);
        expect(sanitizeFileName(a + ' ' + b)).toBe(a);
        expect(sanitizeFileName('a'.repeat(190) + '. '.repeat(5) + b)).toBe('a'.repeat(190));
    });

    it('ends in no dot when the cut also drops half an emoji after it', () => {
        expect(sanitizeFileName('a'.repeat(198) + '.' + String.fromCodePoint(0x1f600) + b)).toBe('a'.repeat(198));
    });

    it('is cleaned the same way when it is a folder inside a ZIP', () => {
        expect(sanitizeZipEntryName(a + '.' + b + '/f.txt')).toBe(a + '/f.txt');
    });

    it('is renamed when the cut leaves a device name', () => {
        expect(sanitizeFileName('con' + gap + 'x')).toBe('_con');
        expect(sanitizeZipEntryName('nul' + gap + 'x/f.txt')).toBe('_nul/f.txt');
    });

    it('is renamed when the cut leaves a device name in front of its extension', () => {
        const got = sanitizeZipEntryName('con' + gap + 'x.txt');
        expect(got).toMatch(/^_con *\.txt$/);
        expect(got.length).toBeLessThanOrEqual(200);
    });

    it('is still renamed when the cut leaves __proto__', () => {
        expect(sanitizeZipEntryName('__proto__' + gap + 'x')).toBe('_proto_');
    });

    it('is dropped, or falls back, when the cut leaves nothing', () => {
        const dots = '.'.repeat(230) + 'x'.repeat(20);
        expect(sanitizeZipEntryName(dots + '/f.txt')).toBe('f.txt');
        expect(sanitizeFileName(dots)).toBe('received_file');
    });

    it('comes out the same when it is cleaned twice', () => {
        for (const name of [a + '.' + b, 'con' + gap + 'x', 'con' + gap + 'x.txt', 'con.' + 'x'.repeat(20) + ' '.repeat(175) + 'y']) {
            const once = sanitizeZipEntryName(name);
            expect(sanitizeZipEntryName(once)).toBe(once);
        }
    });

    it('is numbered beside a file that has the cut name already', () => {
        const blob = new Blob(['x']);
        expect(buildZipEntries([{ fileName: a + '.' + b, blob }, { fileName: a, blob }]).map((e) => e.name)).toEqual([a, a + ' (1)']);
    });

    // Passes on main too: the first trim has to stay ahead of the cap.
    it('keeps its extension when the name also ended in spaces', () => {
        expect(sanitizeFileName('a'.repeat(250) + '.txt' + ' '.repeat(60))).toBe('a'.repeat(196) + '.txt');
    });
});

describe('sanitizeDisplayText', () => {
    it('removes the text-direction override and control characters', () => {
        expect(sanitizeDisplayText('photo\u202egnp.exe')).toBe('photognp.exe');
        expect(sanitizeDisplayText('\u001b[2Kfake.txt')).toBe('[2Kfake.txt');
        expect(sanitizeDisplayText('a\rb')).toBe('ab');
        expect(sanitizeDisplayText('a\u2028b\u2029c')).toBe('abc');
    });

    it('keeps characters that are only a problem for a file system', () => {
        // Text in a banner is not a file name: the Windows rules do not apply,
        // and right-to-left script needs no control character.
        expect(sanitizeDisplayText('a:b?c.txt')).toBe('a:b?c.txt');
        expect(sanitizeDisplayText('تقرير.pdf')).toBe('تقرير.pdf');
    });

    it('caps a long string with an ellipsis', () => {
        const got = sanitizeDisplayText('x'.repeat(5000));
        expect(got.length).toBe(200);
        expect(got.endsWith('…')).toBe(true);
    });

    it('never splits a surrogate pair', () => {
        const got = sanitizeDisplayText('\u{1F600}'.repeat(300));
        expect(got.length).toBeLessThanOrEqual(200);
        expect(got.endsWith('…')).toBe(true);
        // A lone high surrogate before the ellipsis would be unrenderable.
        expect(/[\uD800-\uDBFF]…$/.test(got)).toBe(false);
    });

    it('keeps a short extension when capping, so a long name cannot hide what it is', () => {
        const got = sanitizeDisplayText('n'.repeat(250) + '.txt');
        expect(got).toBe('n'.repeat(195) + '….txt');
        expect(got.length).toBe(200);
        // The spoof the cap would otherwise introduce: a long stem in front
        // of .exe must still end in .exe on screen.
        expect(sanitizeDisplayText('a'.repeat(251) + '.exe').endsWith('….exe')).toBe(true);
    });

    it('does not treat a long tail or a leading dot as an extension', () => {
        const longTail = sanitizeDisplayText('n'.repeat(250) + '.' + 'e'.repeat(20));
        expect(longTail.length).toBe(200);
        expect(longTail.endsWith('…')).toBe(true);
        const dotfile = sanitizeDisplayText('.' + 'n'.repeat(250));
        expect(dotfile.length).toBe(200);
        expect(dotfile.endsWith('…')).toBe(true);
    });

    it('keeps the extension without splitting a surrogate pair', () => {
        const got = sanitizeDisplayText('\u{1F600}'.repeat(150) + '.png');
        expect(got.endsWith('….png')).toBe(true);
        expect(got.length).toBeLessThanOrEqual(200);
        const beforeEllipsis = got.charCodeAt(got.length - 6);
        expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
    });

    it('honors a custom cap', () => {
        expect(sanitizeDisplayText('abcdefgh', 4)).toBe('abc…');
        expect(sanitizeDisplayText('abcd', 4)).toBe('abcd');
    });

    it('returns an empty string for a non-string, which the wire format allows', () => {
        for (const bad of [undefined, null, 42, {}, []]) {
            expect(sanitizeDisplayText(bad)).toBe('');
        }
    });
});

describe('buildZipEntries', () => {
    it('numbers a name that differs from an earlier one only in letter case, as Windows and macOS see one name', () => {
        const b = new Blob(['x']);
        expect(buildZipEntries([
            { fileName: 'A.txt', blob: b },
            { fileName: 'a.txt', blob: b },
            { fileName: 'DIR/Notes.md', blob: b },
            { fileName: 'dir/notes.MD', blob: b },
        ]).map((e) => e.name)).toEqual(['A.txt', 'a (1).txt', 'DIR/Notes.md', 'dir/notes (1).MD']);
    });

    it('numbers an accented name written in another Unicode form', () => {
        const b = new Blob(['x']);
        const composed = 'café.txt';
        const decomposed = 'café.txt';
        const names = buildZipEntries([{ fileName: composed, blob: b }, { fileName: decomposed, blob: b }]).map((e) => e.name);
        expect(names[0]).toBe(composed);
        expect(names[1]).toBe('café (1).txt');
    });

    const blob = (n: number) => new Blob([new Uint8Array(n).fill(7)]);
    const names = (items: { fileName: unknown; blob: Blob }[]) => buildZipEntries(items).map((e) => e.name);
    const readBack = async (items: { fileName: unknown; blob: Blob }[]) => {
        const { archive } = await writeZip(buildZipEntries(items));
        return Object.keys(unzipSync(new Uint8Array(await archive.arrayBuffer()))).sort();
    };

    it('names one entry per file, in the order given, and keeps each file', () => {
        const b = blob(2);
        const out = buildZipEntries([
            { fileName: 'z.txt', blob: blob(1) },
            { fileName: 'a.txt', blob: b },
        ]);
        expect(out.map((e) => e.name)).toEqual(['z.txt', 'a.txt']);
        expect(out[1].blob).toBe(b);
    });

    it('keeps a file named __proto__ instead of losing it', () => {
        expect(names([
            { fileName: 'a.txt', blob: blob(3) },
            { fileName: '__proto__', blob: blob(3) },
        ])).toEqual(['a.txt', '_proto_']);
    });

    it('keeps a file named "__proto__ " with a trailing space', async () => {
        // Round-trip rather than key-count: this exact case produced a
        // plausible-looking archive that was quietly missing a file.
        expect(await readBack([
            { fileName: 'other.txt', blob: blob(3) },
            { fileName: '__proto__ ', blob: blob(3) },
        ])).toEqual(['_proto_', 'other.txt']);
    });

    it('does not pollute Object.prototype', () => {
        buildZipEntries([{ fileName: '__proto__', blob: blob(3) }]);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        expect(Object.keys({}).length).toBe(0);
    });

    it('keeps both files when two names sanitize to the same thing', () => {
        expect(names([
            { fileName: 'a:b.txt', blob: blob(1) },
            { fileName: 'a?b.txt', blob: blob(2) },
        ])).toEqual(['a_b.txt', 'a_b (1).txt']);
    });

    it('numbers a renamed device stem that meets the name it became', () => {
        expect(names([
            { fileName: 'aux.h', blob: blob(1) },
            { fileName: '_aux.h', blob: blob(2) },
        ])).toEqual(['_aux.h', '_aux (1).h']);
    });

    it('de-duplicates the file, never the directory', () => {
        expect(names([
            { fileName: 'dir.v2/README', blob: blob(1) },
            { fileName: 'dir.v2/README', blob: blob(1) },
        ])).toEqual(['dir.v2/README', 'dir.v2/README (1)']);
    });

    it('numbers a second dotfile at its end inside the archive too', async () => {
        expect(await readBack([
            { fileName: '.env', blob: blob(1) },
            { fileName: '.env', blob: blob(2) },
            { fileName: 'cfg/.gitignore', blob: blob(1) },
            { fileName: 'cfg/.gitignore', blob: blob(1) },
        ])).toEqual(['.env', '.env (1)', 'cfg/.gitignore', 'cfg/.gitignore (1)']);
    });

    it('produces an archive fflate can read back, with no junk entries', async () => {
        // A bare {} in the old zip() path yielded one bogus directory entry
        // per payload byte.
        expect(await readBack([
            { fileName: 'a.txt', blob: blob(5) },
            { fileName: '__proto__', blob: blob(5) },
            { fileName: 'f/nested.bin', blob: blob(5) },
        ])).toEqual(['_proto_', 'a.txt', 'f/nested.bin']);
    });
});

// No unpacker keeps a file and a folder of one name in one place, so a file
// whose whole path is a folder of another entry is numbered like any other
// taken name, and the folder stays as the sender named it. Which of the two
// comes first makes no difference.
describe('buildZipEntries, a file beside a folder of its name', () => {
    const text = (s: string) => new Blob([s]);
    const names = (...fileNames: unknown[]) =>
        buildZipEntries(fileNames.map((fileName) => ({ fileName, blob: text('x') }))).map((e) => e.name);
    const fold = (name: string) => name.normalize('NFC').toLowerCase();
    // Every folder of a path: a and a/b for a/b/c.txt.
    const foldersOf = (name: string) => name.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
    // A path without its last segment: a/b/ for a/b/c.txt, nothing for c.txt.
    const folderPart = (name: string) => name.slice(0, name.lastIndexOf('/') + 1);

    it('numbers the file and keeps the folder, whichever comes first', () => {
        expect(names('notes', 'notes/todo.txt')).toEqual(['notes (1)', 'notes/todo.txt']);
        expect(names('notes/todo.txt', 'notes')).toEqual(['notes/todo.txt', 'notes (1)']);
    });

    it('numbers it when the two differ only in letter case', () => {
        expect(names('Notes', 'notes/todo.txt')).toEqual(['Notes (1)', 'notes/todo.txt']);
        expect(names('NOTES/todo.txt', 'notes')).toEqual(['NOTES/todo.txt', 'notes (1)']);
    });

    it('numbers it when the two differ only in how an accent is written', () => {
        const composed = 'caf\u00e9';
        const decomposed = 'cafe\u0301';
        expect(names(composed, `${decomposed}/menu.txt`)).toEqual([`${composed} (1)`, `${decomposed}/menu.txt`]);
        expect(names(`${composed}/menu.txt`, decomposed)).toEqual([`${composed}/menu.txt`, `${decomposed} (1)`]);
    });

    it('counts every folder of a path, the first, the last and those between', () => {
        expect(names('a/b', 'a/b/c.txt')).toEqual(['a/b (1)', 'a/b/c.txt']);
        expect(names('a/b/c/d.txt', 'a')).toEqual(['a/b/c/d.txt', 'a (1)']);
        expect(names('a/b/c/d.txt', 'a/b')).toEqual(['a/b/c/d.txt', 'a/b (1)']);
        expect(names('a/b/c/d.txt', 'a/b/c')).toEqual(['a/b/c/d.txt', 'a/b/c (1)']);
        // A file can be inside one folder and named as another.
        expect(names('a', 'a/b', 'a/b/c')).toEqual(['a (1)', 'a/b (1)', 'a/b/c']);
        // However deep the folder is: 30 folders down here.
        const deep = Array.from({ length: 30 }, (_, i) => `d${i}`).join('/');
        expect(names(deep, `${deep}/f.txt`)).toEqual([`${deep} (1)`, `${deep}/f.txt`]);
    });

    it('numbers before the extension, and a dotfile at its end, as for any taken name', () => {
        expect(names('notes.d', 'notes.d/x.txt')).toEqual(['notes (1).d', 'notes.d/x.txt']);
        expect(names('.config', '.config/app.toml')).toEqual(['.config (1)', '.config/app.toml']);
        expect(names('src/v1.2', 'src/v1.2/main.go')).toEqual(['src/v1 (1).2', 'src/v1.2/main.go']);
    });

    it('never numbers it onto another folder or another file', () => {
        expect(names('notes', 'notes/a.txt', 'notes (1)/b.txt')).toEqual(['notes (2)', 'notes/a.txt', 'notes (1)/b.txt']);
        expect(names('notes (1)', 'notes', 'notes/a.txt')).toEqual(['notes (1)', 'notes (2)', 'notes/a.txt']);
        // A second a.txt is numbered past a folder named "a (1).txt" too.
        expect(names('a.txt', 'a.txt', 'a (1).txt/b.txt')).toEqual(['a.txt', 'a (2).txt', 'a (1).txt/b.txt']);
    });

    it('numbers each of two files that meet one folder', () => {
        // The folder's name is taken before any entry is named, so the two
        // files take their numbers in the order given.
        expect(names('notes', 'Notes', 'notes/a.txt')).toEqual(['notes (1)', 'Notes (2)', 'notes/a.txt']);
    });

    it('finds the folder whatever else is in the list', () => {
        // Names that sort on either side of "notes/": a space, "(", "-" and
        // "." come before the slash; digits, "_", letters and accents after.
        const around = [
            'notes (2)', 'notes-old', 'notes.txt', 'notes0', 'notes_1', 'notes_2', 'notes_3', 'notes_4',
            'notes\u00e9', 'n\u00f4tes', 'notesz',
        ];
        expect(names('notes', ...around, 'notes/todo.txt')).toEqual(['notes (1)', ...around, 'notes/todo.txt']);
        const plain = ['b.txt', 'z1.txt', 'z2.txt', 'z3.txt', 'z4.txt', 'z5.txt'];
        expect(names('\u00e9t\u00e9', '\u00e9t\u00e9/menu.txt', ...plain)).toEqual(['\u00e9t\u00e9 (1)', '\u00e9t\u00e9/menu.txt', ...plain]);
        // A folder that differs by an accent is another folder, and a
        // dictionary would put its files between those of this one.
        expect(names('notes', 'n\u00f4tes/a.txt', 'notes/b.txt')).toEqual(['notes (1)', 'n\u00f4tes/a.txt', 'notes/b.txt']);
    });

    it('compares the names as the archive will hold them, not as the sender wrote them', () => {
        expect(names('a:b', 'a?b/c.txt')).toEqual(['a_b (1)', 'a_b/c.txt']);
        expect(names('notes', 'notes\\todo.txt')).toEqual(['notes (1)', 'notes/todo.txt']);
        expect(names('notes.', 'notes /todo.txt')).toEqual(['notes (1)', 'notes/todo.txt']);
        expect(names('../notes', './notes/todo.txt')).toEqual(['notes (1)', 'notes/todo.txt']);
        expect(names('aux', '_aux/driver.sys')).toEqual(['_aux (1)', '_aux/driver.sys']);
        expect(names('__proto__', '_proto_/a.txt')).toEqual(['_proto_ (1)', '_proto_/a.txt']);
        expect(names(42, 'received_file/a.txt')).toEqual(['received_file (1)', 'received_file/a.txt']);
    });

    it('writes both into the archive, each with its own bytes', async () => {
        const { archive } = await writeZip(buildZipEntries([
            { fileName: 'notes', blob: text('the file') },
            { fileName: 'notes/todo.txt', blob: text('inside the folder') },
        ]));
        const unzipped = unzipSync(new Uint8Array(await archive.arrayBuffer()));
        expect(Object.keys(unzipped).sort()).toEqual(['notes (1)', 'notes/todo.txt']);
        expect(new TextDecoder().decode(unzipped['notes (1)'])).toBe('the file');
        expect(new TextDecoder().decode(unzipped['notes/todo.txt'])).toBe('inside the folder');
    });

    it('leaves no entry named as a folder of another, in any order of a mixed list', () => {
        const mixed = [
            'notes', 'notes/todo.txt', 'Notes', 'notes (1)/x', 'a/b', 'a/b/c.txt', 'A', 'a/B/C/d',
            'readme.md', 'notes/todo.txt', 'x/y/z', 'X/Y',
        ];
        for (const list of [mixed, [...mixed].reverse(), [...mixed].sort()]) {
            const out = names(...list);
            // One entry per file, each folder as the sender named it.
            expect(out.map(folderPart)).toEqual(list.map(folderPart));
            const folded = out.map(fold);
            expect(new Set(folded).size).toBe(folded.length);
            const folders = new Set(folded.flatMap(foldersOf));
            expect(folded.filter((name) => folders.has(name))).toEqual([]);
        }
    });

    it('finds the folder among 50,000 files, without going through the list for each of them', () => {
        const blob = text('x');
        // The list grows, so a walk of it for each name fails within seconds.
        for (const size of [5_000, 10_000, 25_000, 50_000]) {
            // Each folder holds two files sent as cover.jpg, so half of the
            // names are numbered, and one file is named as a folder.
            const covers = Array.from({ length: size }, (_, i) => `photos/album-${i % (size / 2)}/cover.jpg`);
            const list = ['photos/album-7', ...covers];
            const wanted = ['photos/album-7 (1)', ...covers.map((name, i) => (i < size / 2 ? name : name.replace('.jpg', ' (1).jpg')))];
            // Processor time, not the clock: other programs do not add to it.
            const before = process.cpuUsage();
            const out = buildZipEntries(list.map((fileName) => ({ fileName, blob })));
            const { user, system } = process.cpuUsage(before);
            expect(out[0].name).toBe(wanted[0]);
            expect(out.findIndex((entry, i) => entry.name !== wanted[i])).toBe(-1);
            // 50,000 names took 140 to 520 ms before the change and with it.
            // A walk of the list for each name took 4.9 s or more (Node 22,
            // 2026-12-21).
            expect((user + system) / 1_000, `milliseconds for ${size} names`).toBeLessThan(3_000);
        }
    }, 60_000);

    // The five below pass before the change too.
    it('leaves a tree with no such pair exactly as it is', () => {
        const tree = [
            // Files that only begin like a folder, or share a name with a
            // folder that is somewhere else.
            'notes.txt', 'notes/todo.txt', 'notes/sub/a.txt', 'note', 'notes-old', 'notes (1)', 'Notes.TXT.bak',
            'docs/notes', 'docs/notes.d/x', 'a/b/c.txt', 'a/b/d.txt', 'a/e.txt', 'b', 'sub',
            // Names a pattern would read as more than their letters.
            'v1.2', 'v1x2/readme.txt', 'c++', '[draft', 'a (b', 'x$', '^y',
            // Names that are one only under a wider fold than the page's: an
            // accent dropped, a sharp s read as ss, a raised 2 read as 2.
            'cafe', 'caf\u00e9/menu.txt', 'strasse', 'stra\u00dfe/haus.txt', 'm2', 'm\u00b2/plan.txt',
        ];
        expect(names(...tree)).toEqual(tree);
        // A folder of that name inside another folder is another folder.
        expect(names('todo', 'work/todo/list.txt')).toEqual(['todo', 'work/todo/list.txt']);
        // A name is a folder only when another entry is inside it: a slash
        // at its own end, or a path part that sanitizing drops, makes none.
        expect(names('docs/', './readme.md', '/abs/x.txt', 42)).toEqual(['docs', 'readme.md', 'abs/x.txt', 'received_file']);
    });

    it('keeps one name for each entry, not one for each folder of each entry', () => {
        // 40 files, each 30 folders deep in folders of its own.
        const tree = Array.from({ length: 40 }, (_, i) => `set-${i}/${'d/'.repeat(29)}f.bin`);
        const blob = text('x');
        // Count what the naming puts into any Set or Map.
        const setAdd = Set.prototype.add;
        const mapSet = Map.prototype.set;
        let kept = 0;
        Set.prototype.add = function (this: Set<unknown>, value: unknown) {
            kept++;
            return setAdd.call(this, value);
        };
        Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
            kept++;
            return mapSet.call(this, key, value);
        };
        let out: { name: string }[] = [];
        try {
            out = buildZipEntries(tree.map((fileName) => ({ fileName, blob })));
        } finally {
            Set.prototype.add = setAdd;
            Map.prototype.set = mapSet;
        }
        expect(out.map((entry) => entry.name)).toEqual(tree);
        // 40 before the change and with it, each entry's own name; the limit
        // leaves room for a set or two more. A set of every folder of every
        // entry puts 1,240 in.
        expect(kept).toBeLessThanOrEqual(3 * tree.length);
    });

    it('still numbers every name it numbered before', () => {
        expect(names(
            'a.txt', 'A.TXT', 'caf\u00e9.txt', 'cafe\u0301.txt', 'a:b.txt', 'a?b.txt', 'con', '_con',
            '.env', '.env', 'dir.v2/README', 'dir.v2/README',
        )).toEqual([
            'a.txt', 'A (1).TXT', 'caf\u00e9.txt', 'cafe\u0301 (1).txt', 'a_b.txt', 'a_b (1).txt', '_con', '_con (1)',
            '.env', '.env (1)', 'dir.v2/README', 'dir.v2/README (1)',
        ]);
        // A number is not kept free for a file that comes later in the list.
        expect(names('a.txt', 'a.txt', 'a (1).txt')).toEqual(['a.txt', 'a (1).txt', 'a (1) (1).txt']);
    });

    it('still takes folders that differ only in letter case as one folder', () => {
        expect(names('Docs/a.txt', 'docs/b.txt', 'DOCS/a.txt')).toEqual(['Docs/a.txt', 'docs/b.txt', 'DOCS/a (1).txt']);
    });

    it('takes no name as a folder only because every object has a property of that name', () => {
        const plain = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'd/constructor', 'd/e/toString'];
        expect(names(...plain)).toEqual(plain);
    });
});
