// Where a path row splits so its end always shows (the 2026-10-08 /r QA, D4).
//
// displayPath (C-91) shortens a path in the middle so both ends stay readable,
// at 56 characters, which is what fits the card at its full width. On a phone
// the row is far narrower than that, and the row's CSS truncation then cut the
// END: the file name and its extension. A folder of camera files read as eight
// identical rows at 390 px ("Wedding photos June 2026 fu...and r"). A row now
// draws a head that CSS may shorten with an ellipsis and a tail it never
// shortens unless the tail alone is wider than the row, so CSS eats the middle.
//
// Rows ask displayPath for PATH_TEXT_MAX rather than its default. The card's
// row holds about 58 characters of ordinary text, the tail included, so
// displayPath's own "..." (at character 59 of a shortened path) stays past the
// visible head; a name made mostly of narrow letters (l, i) can show both. The
// cap still keeps a deep path from putting kilobytes of text in every row.

/** The text a path row asks displayPath for. */
export const PATH_TEXT_MAX = 120;

/** The characters a path row always shows at its end: a camera name and its
 *  extension ("DSC_4000.NEF"), or a version and its extension ("FINAL_v12.docx"). */
export const PATH_TAIL = 14;

/** C-91: a path or a file name, shortened in the middle so both its start and its
 *  end stay readable: for a path, the folder it starts in and the file name. */
export function displayPath(path: string, max = 56): string {
    const chars = Array.from(path);
    if (chars.length <= max) return path;
    const room = Math.max(2, max - 3);
    const head = Math.ceil(room / 2);
    const tail = Math.floor(room / 2);
    return `${chars.slice(0, head).join('')}...${chars.slice(chars.length - tail).join('')}`;
}

let segmenter: Intl.Segmenter | null | undefined;

/** One grapheme segmenter for the page, or null where there is none (no
 *  browser /r supports). Made once: a new one per row cost 143 to 187 ms per
 *  10,000 rows, every time the ARRIVED list re-rendered. */
function graphemes(): Intl.Segmenter | null {
    if (segmenter === undefined) {
        segmenter =
            typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
                ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
                : null;
    }
    return segmenter;
}

/** Split `text` into a head and its last `tail` user-perceived characters.
 *  Counted in grapheme clusters, so an emoji sequence or a letter and its
 *  accent are never drawn half in each span (a split ZWJ sequence renders as
 *  its separate parts). Walks back from the end, so a long head costs nothing.
 *  The head is '' when the whole text fits the tail. */
export function splitTail(text: string, tail = PATH_TAIL): [string, string] {
    const seg = graphemes();
    if (seg) {
        const segments = seg.segment(text);
        let cut = text.length;
        for (let k = 0; k < tail && cut > 0; k++) cut = segments.containing(cut - 1)?.index ?? 0;
        return cut === 0 ? ['', text] : [text.slice(0, cut), text.slice(cut)];
    }
    // Code points: never splits a surrogate pair.
    const parts = Array.from(text);
    if (parts.length <= tail) return ['', text];
    const cut = parts.length - tail;
    return [parts.slice(0, cut).join(''), parts.slice(cut).join('')];
}

// Hebrew, Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic and the Arabic
// extensions and presentation forms: the scripts a name can be written in
// right to left.
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
// Those blocks hold more than letters: digits, points, punctuation, the
// tatweel and, as their last code point, the invisible U+FEFF. Only a letter
// proper (Lo) turns a row. A row drawn from the right has the end of its name,
// the extension, at the left, so one of the others in front of a Latin name
// would move "Scan.pdf" to where the extension is looked for.
const LETTER = /\p{Lo}/u;
// A letter of a left-to-right script (Latin, Greek, Cyrillic, Armenian,
// Indic, Thai, CJK, Hangul and the rest), the other kind of strong character.
const LTR = /[A-Za-z\u00C0-\u02AF\u0370-\u058F\u0900-\u1FFF\u2C00-\uD7FF\uF900-\uFB1C]/;

/** Whether `text` reads right to left: the first letter in it that settles a
 *  direction is one of a right-to-left script. That is the rule dir="auto"
 *  applies, with fewer characters counted as strong: digits, spaces,
 *  punctuation and marks are passed over whatever their script, so
 *  "2026 \u062A\u0642\u0631\u064A\u0631.pdf" is right to left and "\u0661\u0662\u0663 report.pdf" is not. */
export function isRtl(text: string): boolean {
    for (const ch of text) {
        if (RTL.test(ch) && LETTER.test(ch)) return true;
        if (LTR.test(ch)) return false;
    }
    return false;
}

/** Whether `text` holds a character of a right-to-left block anywhere, a
 *  letter or not. A row that may not turn (PathText without `own`) draws such
 *  a name in one piece: its two halves side by side would each read from the
 *  right and so stand in the wrong order. Nothing here decides a direction.
 *  The right-to-left scripts beyond U+FFFF are not counted; a name in one of
 *  them is drawn in two halves, and its row does not turn either. */
export function holdsRtl(text: string): boolean {
    return RTL.test(text);
}

// Every character that ends a line or a bidi paragraph, or parts two bidi
// segments: the tab, the line breaks of ASCII, the four information
// separators, the next-line control, and the Unicode line and paragraph
// separators. That is all of the bidi classes B and S, with the two other
// characters a browser breaks a line at (U+000C and U+2028).
const BREAKS = /[\t\n\v\f\r\u001C-\u001F\u0085\u2028\u2029]/g;

/** `text` for one row: each character that would end the row's line, or the
 *  bidi paragraph the name is in, becomes a space. PathText draws a name in a
 *  left-to-right <bdi> inside a box that runs from the right, and a paragraph
 *  separator ends the <bdi>'s say over what comes after it, so the box drew
 *  the rest from the right: "a.pdf", U+2029 and ".exe" read "exe. a.pdf" in
 *  Chromium 159. The cleaner of received names (sanitizeFileName) now takes
 *  U+2028 and U+2029 out too; a person's own names still come here as they
 *  are, so PathText folds them into spaces. One space for each, so no length
 *  changes. */
export function oneLine(text: string): string {
    return text.replace(BREAKS, ' ');
}

// The characters that open and close a bidi isolate inside a text: U+2066,
// U+2067 and U+2068 open one, and U+2069 closes the nearest one still open.
const ISOLATES = /[\u2066-\u2069]/g;

/** `text` for the inside of a <bdi>: without each U+2069 that closes nothing
 *  in `text` itself. A <bdi> is an isolate too, and a U+2069 that no U+2066,
 *  U+2067 or U+2068 before it opened closes the <bdi>'s own. What follows is
 *  then laid out by the box around the <bdi>, and the box of PathText's tail
 *  runs from the right: "a.pdf", U+2069 and ".exe" read "exe.a.pdf" in
 *  Chromium, Firefox and WebKit. Real names hold one, files named from text
 *  that was copied with its isolates around a name or a number. Leaving it
 *  out draws the name as it reads without the character. That is not always
 *  what a plain line of text draws: there such a U+2069 closes nothing, but
 *  it still parts what stands on its two sides, and a date written around
 *  one in a right-to-left name reads "25-12". A pair that belongs together
 *  stays, and so does an opener that nothing closes: it changes what follows
 *  it as it does anywhere, and nothing follows the <bdi> in its box. Counted
 *  in the piece that is drawn, because a pair parted by the split leaves its
 *  U+2069 alone in the tail. */
export function oneIsolate(text: string): string {
    let open = 0;
    return text.replace(ISOLATES, (ch) => {
        if (ch !== '\u2069') {
            open++;
            return ch;
        }
        if (open === 0) return '';
        open--;
        return ch;
    });
}
