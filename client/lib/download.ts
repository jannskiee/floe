/**
 * File name hygiene for received files.
 *
 * Every name here is peer-supplied and arrives unvalidated: `classifyControl`
 * in lib/transfer/protocol.ts casts the metadata JSON straight to its interface,
 * so `fileName` is whatever the other side chose to send.
 *
 * Three sanitized forms, because the three consumers need different things:
 *
 *  - `sanitizeFileName` is flat, for the `download` attribute of an anchor. It
 *    keeps only the last path segment, so a name like `../../etc/passwd` can
 *    only ever suggest `passwd`.
 *  - `sanitizeZipEntryName` keeps the directory structure, because a CLI folder
 *    send legitimately puts `project/src/main.go` on the wire and flattening it
 *    would break a working feature. It drops the segments that could escape.
 *  - `sanitizeDisplayText` is for text a person reads (an error banner, a
 *    status line): the same invisible characters go and the length is capped,
 *    and none of the file-system rules apply.
 *
 * The two file-name forms apply the Windows rules unconditionally, unlike the Go receiver, which
 * only applies them when it is running on Windows. The difference is deliberate:
 * the Go receiver writes to a disk whose OS it knows, while a ZIP built here is
 * portable and may be extracted on Windows no matter where it was downloaded, so
 * entry names have to satisfy the strictest target.
 *
 * That includes the Windows 10 device stem rule, which the Go receiver applies
 * only below Windows 11: a name whose part before the first dot is a device
 * name, such as `aux.h`, opens the device there instead of a file. A ZIP can be
 * extracted on any Windows, and the browser's own rule for a single download
 * does not cover it either: Chromium on Windows saves `aux.h` as `_aux.h`, but
 * saves `nul .txt` and `COM¹.txt` unchanged.
 */

/** Characters Win32 reserves in a file name. */
const WINDOWS_RESERVED = /[<>:"|?*]/g;

/**
 * The C0 and C1 control characters, DEL, the Unicode line and paragraph
 * separators (U+2028 and U+2029), and all four Unicode bidi controls.
 *
 * The bidi ones are the file name spoof: photo + U+202E + gnp.exe renders as
 * `photoexe.png` in Explorer, Finder and GNOME Files alike. Right-to-left
 * scripts carry their own directionality and use none of these, so Arabic and
 * Hebrew names pass through untouched. U+061C is easy to miss: it is the fourth
 * `Bidi_Control` character and reorders exactly like the RLM beside it.
 */
const INVISIBLE =
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

/**
 * Win32 device names, the same list as `reservedDeviceNames` in
 * cli/engine/transfer/sanitize.go. Matched case-insensitively against the
 * whole segment and against its stem, the part before the first dot less
 * trailing spaces (`deviceStem`, as in the Go file), so `CON`, `aux.h` and
 * `nul .txt` all match while `CONTRACT.pdf` and `COM10.txt` do not.
 */
const DEVICE_NAMES = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'COM¹', 'COM²', 'COM³',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
    'LPT¹', 'LPT²', 'LPT³',
    'CONIN$', 'CONOUT$',
]);

/** The name used when a peer supplies nothing usable. Matches the Go receiver. */
const FALLBACK = 'received_file';

/** Longest single path segment we will emit, in UTF-16 units. */
const MAX_SEGMENT = 200;

/** Longest peer-supplied string shown to a person, in UTF-16 units. */
const MAX_DISPLAY = 200;

/**
 * Makes a peer-supplied string safe to put in front of a person: the same
 * invisible characters `sanitizeSegment` removes (controls and the four bidi
 * controls) are removed, and the length is capped with an ellipsis. Display
 * only: a name that will touch a disk or a ZIP goes through `sanitizeFileName`
 * or `sanitizeZipEntryName`, which also apply the Windows rules; text in an
 * error banner is not a file name and keeps its `:` and `?`. React escapes
 * HTML, not this: a bidi override in a rendered string reorders the glyphs
 * around it exactly as it would in a file manager.
 *
 * When the cap bites, the stem is shortened and the extension is kept: a plain
 * cut at the end would hide what a long name is (251 a's plus `.exe` would show
 * as a's and an ellipsis), which is the disguise this exists to close. Same
 * 16-unit tail rule as `sanitizeSegment`; a leading dot is a dotfile, not an
 * extension. Never splits a surrogate pair.
 */
export function sanitizeDisplayText(text: unknown, max = MAX_DISPLAY): string {
    if (typeof text !== 'string') return '';
    const out = text.replace(INVISIBLE, '');
    if (out.length <= max) return out;
    const dot = out.lastIndexOf('.');
    const ext = dot > 0 && out.length - dot <= 16 ? out.slice(dot) : '';
    let stem = out.slice(0, max - 1 - ext.length);
    const last = stem.charCodeAt(stem.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) stem = stem.slice(0, -1);
    return stem + '…' + ext;
}

/** Whether `s` is one of DEVICE_NAMES, in any case. */
function isDeviceName(s: string): boolean {
    return DEVICE_NAMES.has(s.toUpperCase());
}

/**
 * The part of a trimmed segment that Windows 10 compares with the device
 * names: everything before the first dot, less trailing spaces. A colon, the
 * other character Windows ends it at, is already `_` by then.
 */
function deviceStem(trimmed: string): string {
    return trimmed.split('.', 1)[0].replace(/ +$/, '');
}

/**
 * Cleans one path segment. Returns '' when nothing survives; callers decide
 * whether that means "drop it" or "use the fallback".
 */
function sanitizeSegment(segment: string): string {
    let out = segment.replace(INVISIBLE, '').replace(WINDOWS_RESERVED, '_');

    // Win32 drops trailing dots and spaces while resolving a path, so a name
    // ending in one does not refer to the file it appears to. In the Go receiver
    // that is what silently detached the Mark of the Web from a saved file.
    out = out.replace(/[. ]+$/, '');
    if (out === '') return '';

    // A device name, as the whole segment or as its stem, gets `_` in front.
    // Prefix, then cap: an early return here would let `con.` plus 70,000
    // characters skip the cap below, and the whole ZIP would be refused. The
    // cap can also leave a device name behind, so the check repeats there.
    if (isDeviceName(out) || isDeviceName(deviceStem(out))) out = `_${out}`;

    // Cap the length. An archive refuses an entry name too long for its header
    // (planZip in lib/zipWriter.ts), so without this a single hostile name
    // denies the ZIP to every other file in the transfer. Keep the extension,
    // cut the stem, and never split a surrogate pair.
    if (out.length > MAX_SEGMENT) {
        const dot = out.lastIndexOf('.');
        const ext = dot > 0 && out.length - dot <= 16 ? out.slice(dot) : '';
        let stem = out.slice(0, MAX_SEGMENT - ext.length);
        if (/[\uD800-\uDBFF]$/.test(stem)) stem = stem.slice(0, -1);
        // The cut can land right after a dot or space, or dropping half a
        // surrogate pair can leave one last, recreating the trailing dot or
        // space trimmed above. Windows drops it while resolving, so two ZIP
        // entries that look distinct here would collide when extracted there.
        // Trim the cut stem before the extension goes back on, so a name does
        // not keep a dot or space in front of its extension either.
        stem = stem.replace(/[. ]+$/, '');
        // That trim can also leave a bare device name the check above could
        // not see: `con`, 250 spaces and an `x` is cut to `con` and spaces,
        // and trimming alone would turn it into `con`. Prefix it again. The
        // trimmed stem is then only the device name, so the result, second
        // `_` included, stays within the cap.
        if (isDeviceName(stem) || isDeviceName(deviceStem(stem))) stem = `_${stem}`;
        out = stem + ext;
    }
    return out;
}

/**
 * Resolves a peer-supplied name to a single safe file name, with no directory
 * part. Use for anything that names a file on the user's own disk.
 */
export function sanitizeFileName(name: unknown): string {
    if (typeof name !== 'string') return FALLBACK;

    // Both separators, so a Windows-style name cannot smuggle a path through a
    // browser that only treats '/' as one.
    const segments = name.split(/[/\\]/);
    const leaf = sanitizeSegment(segments[segments.length - 1] ?? '');
    return leaf === '' || leaf === '.' || leaf === '..' ? FALLBACK : leaf;
}

/**
 * Resolves a peer-supplied name to a ZIP entry path, preserving directories.
 *
 * `__proto__` is rewritten here and nowhere else. It is a perfectly legal file
 * name, so `sanitizeFileName` leaves it alone; the constraint belonged to
 * fflate's zip(), which took its entries as a plain object. Assigning that key
 * set the object's prototype instead of adding an entry, and the file
 * disappeared from the archive. Measured with a 5-byte payload: a bare `{}`
 * produced a 525-byte archive containing the other file plus one junk
 * directory entry per payload byte (`0/`, `1/`, ...), which scales to roughly
 * 90x amplification and freezes the tab. The streaming writer that replaced
 * zip() takes names as strings in a list, and the rename stays so an archive
 * names a file as it always has, and so a name can never become that key again.
 */
export function sanitizeZipEntryName(name: unknown): string {
    if (typeof name !== 'string') return FALLBACK;

    // Sanitize BEFORE the __proto__ check, never after. sanitizeSegment trims
    // trailing dots and spaces and strips invisible characters, so checking
    // first lets any decorated spelling rebuild the exact key afterwards:
    // "__proto__ " sanitized to "__proto__" and the file vanished from the
    // archive again, with no error and a plausible-looking ZIP.
    const parts = name
        .split(/[/\\]/)
        .filter((p) => p !== '' && p !== '.' && p !== '..')
        .map(sanitizeSegment)
        .map((p) => (p === '__proto__' ? '_proto_' : p))
        .filter((p) => p !== '');

    return parts.length === 0 ? FALLBACK : parts.join('/');
}

/**
 * Resolves a collision-free name for a ZIP entry.
 * If `name` is already in `used`, appends " (N)" before the extension
 * until a free slot is found, then adds the result to `used`.
 */
export function dedupeFileName(name: string, used: NameSet): string {
    if (!used.has(name)) {
        used.add(name);
        return name;
    }

    // Split the directory off first. Without this the extension search runs over
    // the whole path, so `dir.v2/README` de-duplicates to `dir (1).v2/README`,
    // renaming the directory instead of the file.
    const slash = name.lastIndexOf('/');
    const dir = slash === -1 ? '' : name.slice(0, slash + 1);
    const leaf = slash === -1 ? name : name.slice(slash + 1);

    // A name whose only dot is its first character (`.env`) has no extension,
    // so the number goes at its end, as the Go engine's candidatePath numbers
    // it. Read as an extension, it came out as ` (1).env`.
    const dot = leaf.lastIndexOf('.');
    const hasExt = dot > 0;
    const stem = hasExt ? leaf.slice(0, dot) : leaf;
    const ext = hasExt ? leaf.slice(dot) : '';

    let counter = 1;
    let finalName = `${dir}${stem} (${counter})${ext}`;
    while (used.has(finalName)) {
        counter++;
        finalName = `${dir}${stem} (${counter})${ext}`;
    }
    used.add(finalName);
    return finalName;
}

/** What dedupeFileName needs of the names already taken: a Set, or a set
 *  that decides what counts as the same name (foldedNames). */
export interface NameSet {
    has(name: string): boolean;
    add(name: string): unknown;
}

/**
 * A name set that treats names differing only in letter case, or in how an
 * accented letter is encoded, as one. Windows and macOS save them as one file,
 * so a ZIP holding `A.txt` and `a.txt` unpacked only one of them there: on
 * Windows, Expand-Archive stopped at the second with "already exists" (the
 * review of the streamed ZIP, 2026-10-16). Names keep their own case; only
 * the comparison folds.
 *
 * A path is also taken when it is a folder of another path. Keep the folded
 * paths sorted, then binary-search for the first path at or after
 * `name + '/'`; any descendant must be at that position or later. This finds
 * folders without storing every intermediate folder, so stored names grow
 * with the number of entries rather than their total path depth.
 */
function foldedNames(paths: readonly string[] = []): NameSet {
    const taken = new Set<string>();
    const fold = (name: string) => name.normalize('NFC').toLowerCase();
    const sorted = paths.map(fold).sort();
    const isFolder = (folded: string) => {
        const inside = `${folded}/`;
        let low = 0;
        let high = sorted.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (sorted[mid] < inside) low = mid + 1;
            else high = mid;
        }
        return low < sorted.length && sorted[low].startsWith(inside);
    };
    return {
        has: (name) => {
            const folded = fold(name);
            return taken.has(folded) || isFolder(folded);
        },
        add: (name) => taken.add(fold(name)),
    };
}

/**
 * Names the entries handed to the ZIP writer (lib/zipWriter.ts), in the order
 * given, one entry per item.
 *
 * Names that differ only in letter case count as one (foldedNames), so the
 * second is numbered. All paths are sanitized before naming starts, allowing
 * foldedNames to detect a file whose name is another entry's folder no matter
 * which entry comes first. Entries are still named in the original order.
 * Sanitizing comes BEFORE de-duplicating, and that order is load-bearing.
 * Reversed, `a:b.txt` and `a?b.txt` are blessed as distinct and then both
 * collapse to `a_b.txt`, so the archive holds two entries of one name and
 * extracting it keeps only one of them.
 *
 * A list, not an object keyed by name: the streaming writer takes each name as
 * a string, so no peer name ever becomes a property key. The object fflate's
 * zip() needed is why a `__proto__` entry once disappeared (see
 * sanitizeZipEntryName).
 */
export function buildZipEntries(
    items: readonly { fileName: unknown; blob: Blob }[]
): { name: string; blob: Blob }[] {
    const names = items.map((item) => sanitizeZipEntryName(item.fileName));
    const used = foldedNames(names);
    return items.map((item, i) => ({
        name: dedupeFileName(names[i], used),
        blob: item.blob,
    }));
}
