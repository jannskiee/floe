// When the sender's and the receiver's file lists become scroll boxes.
//
// Each row carries a tooltip with the whole file name, placed under the name
// and transparent until hover. Inside a scroll box a transparent box still
// counts toward the scrollable height, so a list that fit had something to
// scroll: measured with one file, scrollHeight 89 against clientHeight 66 on
// the receiving page and 83 against 58 on the sending page. The receiving page
// scrolls its list to the bottom after each file lands, which cut 23 px off
// the top of the first row, and both lists drew a scrollbar beside one row.
//
// Hiding the tooltip with display: none fixed that and broke the tooltip: on
// hover the last row's box opened below the list's edge, clipped to a sliver,
// and the scrollbar popped in under the pointer. So the tooltip stays as it
// was, and the list is not a scroll box at all until it needs to be. Without
// one there is nothing to scroll and nothing to clip, and the tooltip of the
// last row shows whole.
//
// Four rows fit in the 300 px the lists are capped at: rows are 66 px on the
// receiving page and 58 px on the sending page, 12 px apart. A count and not a
// measurement, because measuring the box is what the tooltip made unreliable.
// If type or zoom makes rows taller, a list of four is a little over 300 px
// before it scrolls at five, which is harmless.

const FILE_LIST_ROWS_BEFORE_SCROLL = 4;

export function fileListScrolls(rows: number): boolean {
    return rows > FILE_LIST_ROWS_BEFORE_SCROLL;
}

// How the receiving list moves to the file that just landed: smoothly, or at
// once when the system asks for reduced motion, as the page's own scrolling
// does (motion-safe:scroll-smooth in app/layout.tsx, #858). A behavior passed
// to scrollTo outranks the list's CSS, which is why it is chosen here; 'auto'
// defers to that CSS, which sets none, so the list jumps.
export function newestFileScroll(reducedMotion: boolean): ScrollBehavior {
    return reducedMotion ? 'auto' : 'smooth';
}

// How far short of its end the received list may stand and still count as at
// it. The last row's hidden tooltip leaves 23 px of nothing under the row (see
// the top of this file), so a list within 24 px shows its last row whole. One
// press of an arrow key scrolls 40 px, and that is scrolling up.
const AT_END_PX = 24;

/**
 * Whether the received list follows the next file. Asked at each scroll of the
 * list, with the answer at the scroll before (true at the start) and where the
 * list stood then.
 *
 * Not asked as a file lands: its row is in the list by then, and a list that
 * stood at its end stands a row short of the new one. A row that is added
 * fires no scroll event, so the last answer still holds.
 *
 * At its end the list follows, however it came to be there. Short of its end
 * it goes on following while it moves down, because the page's own smooth
 * scroll passes through there, and it stops once it moves up: only a person
 * does that.
 */
export function followsNewestFile(
    list: Pick<Element, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
    before: { following: boolean; top: number }
): boolean {
    const short = list.scrollHeight - list.clientHeight - list.scrollTop;
    return short <= AT_END_PX || (before.following && list.scrollTop >= before.top);
}
