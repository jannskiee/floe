import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { followsNewestFile, newestFileScroll } from './fileListScroll';

// The receiving page scrolls its list to the bottom each time a file lands
// (components/P2PTransfer.tsx). A behavior passed to scrollTo outranks the
// list's CSS, so that value is the one place the page can honor a system
// that asks for reduced motion, as its own scrolling does since #858.
describe('the scroll to the newest received file', () => {
    it('is smooth, and at once when the system asks for reduced motion', () => {
        expect(newestFileScroll(false)).toBe('smooth');
        expect(newestFileScroll(true)).toBe('auto');
    });
});

// The page cannot be mounted here (vitest runs in node, with no DOM), so its
// wiring is read as text, as refusalBanner.test.ts reads it.
describe('how P2PTransfer scrolls the received list', () => {
    const page = readFileSync(fileURLToPath(new URL('../components/P2PTransfer.tsx', import.meta.url)), 'utf8');

    it('asks about reduced motion each time it scrolls, and still scrolls', () => {
        // The page's one scroll to the end of the list. When it runs is for a
        // browser to show (e2e/file-list-scroll.spec.ts).
        const scrolls = page.replace(/\s+/g, ' ').match(/\.scrollTo\(\{.*?\}\)/g) ?? [];
        const toTheEnd = scrolls.filter((scroll) => /\btop: [\w.]+\.scrollHeight\b/.test(scroll));
        expect(toTheEnd).toHaveLength(1);
        expect(toTheEnd[0]).toContain("behavior: newestFileScroll(window.matchMedia('(prefers-reduced-motion: reduce)').matches)");
    });

    it('takes the answer from lib/fileListScroll', () => {
        const imported = /^import \{[^}]*\bnewestFileScroll\b[^}]*\} from '@\/lib\/fileListScroll';\r?$/m.test(page);
        expect(imported, 'P2PTransfer imports newestFileScroll from lib/fileListScroll').toBe(true);
    });

    it('passes no fixed smooth behavior to any scroll', () => {
        expect(page.match(/behavior:\s*['"]smooth['"]/g) ?? []).toEqual([]);
    });
});

// Whether it scrolls there at all is asked at each scroll of the list, and not
// as a file lands: by then the new row is in the list, and every list stands
// short of its end. Ten rows are 791 px tall in a box of 300, so the end of
// the list is at 491 (read in Chromium).
describe('when the received list follows the newest file', () => {
    const at = (scrollTop: number) => ({ scrollTop, scrollHeight: 791, clientHeight: 300 });

    it('does at its end, however it came to stand there', () => {
        for (const before of [
            { following: true, top: 413 },
            { following: false, top: 0 },
            // Up by a few pixels, as a touchpad can move it.
            { following: true, top: 491 },
        ]) {
            expect(followsNewestFile(at(491), before)).toBe(true);
            // A scaled screen can leave a fraction of a pixel.
            expect(followsNewestFile(at(490.4), before)).toBe(true);
            // 23 px short, the last row still shows whole.
            expect(followsNewestFile(at(468), before)).toBe(true);
        }
    });

    it('goes on doing so while it moves down to its end', () => {
        expect(followsNewestFile(at(415), { following: true, top: 413 })).toBe(true);
        expect(followsNewestFile(at(415), { following: true, top: 415 })).toBe(true);
    });

    it('stops once it is scrolled up, by as little as one press of an arrow key', () => {
        expect(followsNewestFile(at(451), { following: true, top: 491 })).toBe(false);
        expect(followsNewestFile(at(0), { following: true, top: 491 })).toBe(false);
    });

    it('starts again at its end, and not on the way there', () => {
        expect(followsNewestFile(at(440), { following: false, top: 400 })).toBe(false);
        expect(followsNewestFile(at(491), { following: false, top: 440 })).toBe(true);
    });
});
