// @vitest-environment jsdom
/**
 * FileSummary is controlled from App.tsx, so the harness below owns `open` the
 * way App owns filesOpen and passes the same three props. These cases cover what
 * a screen reader is told about the summary row: that it expands, whether it is
 * open, and which list it opens.
 */
import {useState} from 'react';
import {render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {describe, expect, it, vi} from 'vitest';
import {FileList, FileSummary, ProgressRow, StatusLine} from './TransferBits';

// A top-level component, not one declared inside a test body, so the harness
// cannot remount what it is testing.
function Harness({files}: {files: string[]}) {
    const [open, setOpen] = useState(false);
    return <FileSummary files={files} open={open} onToggle={() => setOpen((o) => !o)}/>;
}

const THREE = ['C:\\x\\a.txt', 'C:\\x\\b.png', 'C:\\x\\c.zip'];

describe('FileSummary', () => {
    it('tells assistive technology whether the file list is open', async () => {
        const user = userEvent.setup();
        render(<Harness files={THREE}/>);

        const row = screen.getByRole('button', {name: '3 items'});
        expect(row.getAttribute('aria-expanded')).toBe('false');
        expect(row.hasAttribute('aria-controls')).toBe(false);
        expect(screen.queryByRole('list')).toBeNull();

        await user.click(row);
        expect(row.getAttribute('aria-expanded')).toBe('true');
        const list = document.getElementById(row.getAttribute('aria-controls')!)!;
        expect(list.tagName).toBe('UL');
        expect(within(list).getAllByRole('listitem')).toHaveLength(3);
        for (const name of ['a.txt', 'b.png', 'c.zip']) {
            expect(within(list).getByText(name)).toBeTruthy();
        }

        await user.click(row);
        expect(row.getAttribute('aria-expanded')).toBe('false');
        expect(row.hasAttribute('aria-controls')).toBe(false);
        expect(screen.queryByRole('list')).toBeNull();
    });

    it('keeps the row\'s name, in the singular for one item', () => {
        render(<Harness files={['C:\\x\\a.txt']}/>);

        const row = screen.getByRole('button', {name: '1 item'});
        expect(row.getAttribute('type')).toBe('button');
        expect(row.getAttribute('aria-expanded')).toBe('false');
    });

    // The chevron turns as the list opens and closes. With reduced motion on
    // (Windows: Animation effects off) it flips at once, as the History row's
    // chevron and the Settings Advanced chevron do. jsdom evaluates no media
    // query, so the classes are the assertion.
    it('turns its chevron at once under reduced motion, opening and closing', async () => {
        const user = userEvent.setup();
        render(<Harness files={THREE}/>);
        const row = screen.getByRole('button', {name: '3 items'});
        const chevron = () => row.querySelector('svg.lucide-chevron-down')!;
        const classes = () => [...chevron().classList].sort();
        const closed = ['lucide', 'lucide-chevron-down', 'size-4', 'text-zinc-500', 'transition-transform', 'motion-reduce:transition-none'];

        expect(classes()).toEqual([...closed].sort());
        await user.click(row);
        expect(classes()).toEqual([...closed, 'rotate-180'].sort());
        await user.click(row);
        expect(classes()).toEqual([...closed].sort());
        // A hover fill is not motion: the row keeps its color fade for everyone.
        expect(row.classList).toContain('transition-colors');
        expect(row.className).not.toMatch(/motion-/);
    });
});

// ProgressRow is the send and receive bar; App.tsx passes it what track() built.
describe('ProgressRow', () => {
    it('reports its value and takes its name from the file name and the numbers', () => {
        render(<ProgressRow prog={{pct: 42, name: '[2/3] b.png', numbers: '4.2 MB / 10.0 MB, 1.5 MB/s, ETA 4s'}}/>);

        const bar = screen.getByRole('progressbar', {name: '[2/3] b.png 4.2 MB / 10.0 MB, 1.5 MB/s, ETA 4s'});
        expect(bar.getAttribute('aria-valuemin')).toBe('0');
        expect(bar.getAttribute('aria-valuemax')).toBe('100');
        expect(bar.getAttribute('aria-valuenow')).toBe('42');
        expect(bar.getAttribute('aria-valuetext')).toBeNull(); // the percent is the value
    });

    it('names each bar by its own label when two rows are on screen', () => {
        render(
            <>
                <ProgressRow prog={{pct: 0, name: 'a.txt', numbers: '0 B / 5 B'}}/>
                <ProgressRow prog={{pct: 100, name: 'b.png', numbers: '9 B / 9 B'}}/>
            </>
        );

        expect(screen.getByRole('progressbar', {name: 'a.txt 0 B / 5 B'}).getAttribute('aria-valuenow')).toBe('0');
        expect(screen.getByRole('progressbar', {name: 'b.png 9 B / 9 B'}).getAttribute('aria-valuenow')).toBe('100');
    });

    // The fill glides to each new width over 150 ms. With reduced motion on
    // (Windows: Animation effects off) it jumps there instead, as the /r
    // page's bar does. jsdom evaluates no media query, so the classes are the
    // assertion.
    it('moves its fill at once under reduced motion', () => {
        render(<ProgressRow prog={{pct: 42, name: 'a.txt', numbers: '42 B / 100 B'}}/>);
        const bar = screen.getByRole('progressbar', {name: 'a.txt 42 B / 100 B'});
        const fill = bar.firstElementChild as HTMLElement;
        expect(fill.style.width).toBe('42%');
        expect([...fill.classList].sort()).toEqual(['h-full', 'rounded-full', 'bg-white', 'transition-[width]', 'duration-150', 'motion-reduce:transition-none'].sort());
        // The track does not move.
        expect(bar.className).not.toMatch(/motion-|transition/);
    });

    // CSS cuts a long name at the end of its line, so the text and the title
    // hold the whole of it. It never takes a second line, which would change the
    // card's height from file to file, and its part of the line can shrink, or
    // the percent beside it would leave the card.
    it('keeps a long name whole, on one line that leaves room for the percent', () => {
        const name = '[2/3] Holiday/' + 'a day at the sea, '.repeat(9) + 'IMG_2.jpg';
        render(<ProgressRow prog={{pct: 42, name, numbers: '4.2 MB / 10.0 MB'}}/>);
        const text = screen.getByText(name);
        expect(text.closest('[title]')?.getAttribute('title')).toBe(name);
        expect(text.closest('.truncate, .line-clamp-1, [class*="nowrap"]')).not.toBeNull();

        let part = text;
        while (!part.parentElement!.contains(screen.getByText('42%'))) part = part.parentElement!;
        expect(part.className).toMatch(/\b(truncate|line-clamp-1|overflow-hidden|min-w-0)\b/);
    });

    it('draws the numbers like the name, and the percent one gray darker', () => {
        render(<ProgressRow prog={{pct: 42, name: 'a.txt', numbers: '42 B / 100 B'}}/>);
        // The nearest class of a kind, on the text or around it.
        const nearest = (kind: RegExp, el: Element | null): string | undefined =>
            el ? [...el.classList].find((c) => kind.test(c)) ?? nearest(kind, el.parentElement) : undefined;
        const look = (text: string) => [/^text-(white|[a-z]+-\d)/, /^text-(\[|xs|sm|base)/, /^font-(mono|sans)/]
            .map((kind) => nearest(kind, screen.getByText(text)));
        expect(['a.txt', '42%', '42 B / 100 B'].map(look)).toEqual([
            ['text-zinc-400', 'text-[11px]', 'font-mono'],
            ['text-zinc-500', 'text-[11px]', 'font-mono'],
            ['text-zinc-400', 'text-[11px]', 'font-mono'],
        ]);
    });
});

// StatusLine is the line under the send and receive cards. friendlyError
// (errors.ts) starts every failure with 'Error: ', which is what makes a line
// an error; this is the one it returns when the other person never connects.
const FAILED = 'Error: Both people need Floe open at the same time';

describe('StatusLine', () => {
    it('announces a failed send or receive as an alert', () => {
        render(<StatusLine text={FAILED} busy={false}/>);

        expect(screen.getByRole('alert').textContent).toBe(FAILED);
    });

    it('mounts a new alert when a busy line turns into an error', () => {
        const {container, rerender} = render(<StatusLine text="Setting up..." busy/>);
        const busyLine = container.querySelector('p');
        expect(screen.queryByRole('alert')).toBeNull();

        rerender(<StatusLine text={FAILED} busy={false}/>);
        const errorLine = screen.getByRole('alert');
        expect(errorLine.textContent).toBe(FAILED);
        expect(errorLine).not.toBe(busyLine);
    });

    it('gives a line that is not an error no role', () => {
        render(<StatusLine text="Sending..." busy/>);

        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('keeps the Settings test line one polite status region, an error included', () => {
        const {rerender} = render(<StatusLine text="" busy={false} live/>);
        const region = screen.getByRole('status');

        rerender(<StatusLine text={FAILED} busy={false} live/>);
        expect(screen.getByRole('status')).toBe(region);
        expect(region.getAttribute('aria-live')).toBe('polite');
        expect(region.textContent).toBe(FAILED);
        expect(screen.queryByRole('alert')).toBeNull();
    });
});

// The Send tab draws a staged file's name in two lists: FileList, while the
// files are staged, and the list FileSummary opens under "N items" while a
// send runs. A name of more than 38 display columns is cut in its middle
// (shortPath), so its end and its extension show and two parts of one export
// read differently, and its title has the whole name. jsdom has no layout, so
// the text, the title and the classes are the assertion.
describe('a long name in the Send list', () => {
    // The columns a name gets before it is cut.
    const MAX = 38;
    const PART_1 = 'Quarterly_Board_Pack_FINAL_reviewed_by_legal_and_the_finance_team_part_1.pdf';
    const PART_2 = PART_1.replace('part_1', 'part_2');
    // Eighteen Chinese characters, each two columns wide, and an extension: 41
    // columns in 23 characters, and what a cut leaves of it is 23 characters too.
    const WIDE = '\u6d77'.repeat(18) + '.xlsx';
    // One column more than fits, and exactly as many as fit.
    const ONE_MORE = 'x'.repeat(MAX - 3) + '.pdf';
    const FITS = 'x'.repeat(MAX - 4) + '.pdf';
    // A name that fits and has three full stops of its own.
    const DOTS = 'wait...what.txt';
    const LONG = [PART_1, PART_2, WIDE, ONE_MORE];
    const CUT = [
        'Quarterly_Board_P...ce_team_part_1.pdf',
        'Quarterly_Board_P...ce_team_part_2.pdf',
        '\u6d77'.repeat(8) + '...' + '\u6d77'.repeat(7) + '.xlsx',
        'x'.repeat(17) + '...' + 'x'.repeat(14) + '.pdf',
    ];
    // Each list, with the classes its names have today, sorted.
    const LISTS = [
        ['FileList', 'flex-1 min-w-0 text-sm text-zinc-300 truncate'],
        ['the list under N items', 'min-w-0 text-sm text-zinc-300 truncate'],
    ];
    // A Windows path and a POSIX path in turn.
    const staged = (names: string[]) => names.map((name, i) => (i % 2 ? '/home/x/' : 'C:\\x\\') + name);

    // The element of each name on screen: the one part of its row that has text.
    const onScreen = () => screen.getAllByRole('listitem').map((row) => {
        const parts = [...row.children].filter((part) => part.textContent);
        expect(parts).toHaveLength(1);
        return parts[0] as HTMLElement;
    });

    // Draws the names in one of the two lists and returns the element of each.
    async function draw(list: string, names: string[]) {
        if (list === 'FileList') render(<FileList files={staged(names)} onRemove={() => {}}/>);
        else {
            render(<Harness files={staged(names)}/>);
            await userEvent.setup().click(screen.getByRole('button', {name: `${names.length} items`}));
        }
        return onScreen();
    }

    it.each(LISTS)('%s cuts a long name in its middle, and its title has the whole name', async (list) => {
        const drawn = await draw(list, LONG);
        expect(drawn.map((name) => name.textContent)).toEqual(CUT);
        expect(drawn.map((name) => name.getAttribute('title'))).toEqual(LONG);
    });

    // Guards: the tests below pass before the change too.
    it.each(LISTS)('%s draws a name that fits whole, with no title', async (list) => {
        const drawn = await draw(list, [FITS, 'a.txt', DOTS]);
        expect(drawn.map((name) => name.textContent)).toEqual([FITS, 'a.txt', DOTS]);
        expect(drawn.map((name) => name.getAttribute('title'))).toEqual([null, null, null]);
    });

    // truncate stays: CSS still cuts a name whose letters are wider than a column.
    // The span stays: the stylesheet underlines an abbr that has a title.
    it.each(LISTS)('%s keeps the classes of a name, cut or not, and adds no attribute but the title', async (list, classes) => {
        for (const name of await draw(list, [PART_1, 'a.txt'])) {
            expect(name.tagName).toBe('SPAN');
            expect([...name.classList].sort().join(' ')).toBe(classes);
            expect(name.getAttributeNames().filter((attr) => attr !== 'title')).toEqual(['class']);
        }
    });

    it('Remove still names the whole file and is handed its whole path', async () => {
        const removed: string[] = [];
        render(<FileList files={staged(LONG)} onRemove={(path) => removed.push(path)}/>);
        await userEvent.setup().click(screen.getByRole('button', {name: `Remove ${PART_2}`}));
        expect(removed).toEqual([staged(LONG)[1]]);
    });

    // One name in two folders, drawn twice in both lists. A row's key stays the
    // whole path, or React reports two rows with one key. The helper is declared
    // once at the top level, or every name's element is made again at each draw,
    // which a running send does at every progress report.
    it('two files of one name get a row each, and a name keeps its element when it is drawn again', () => {
        const errors = vi.spyOn(console, 'error');
        const files = staged([PART_1, PART_1]);
        const lists = () => <><FileList files={files} onRemove={() => {}}/><FileSummary files={files} open onToggle={() => {}}/></>;
        const view = render(lists());
        const first = onScreen();
        view.rerender(lists());
        expect(onScreen().map((name, i) => name === first[i])).toEqual([true, true, true, true]);
        expect(errors).not.toHaveBeenCalled();
    });
});
