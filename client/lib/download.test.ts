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
