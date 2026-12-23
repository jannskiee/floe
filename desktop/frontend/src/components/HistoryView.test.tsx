// @vitest-environment jsdom
/**
 * HistoryView is controlled from App.tsx, so the harness below owns the same
 * three pieces of state App does and passes them through the same six props.
 * These cases cover what the view does on its own: the empty state, the list,
 * expanding a row, Remove, and the inline Clear confirm. What they cannot see
 * is whether App keeps the view mounted across its own re-renders; that is
 * the node-identity case in test/app.test.tsx, and it stays there on purpose.
 */
import {act, useState} from 'react';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import HistoryView from './HistoryView';
import type {HistEntry} from '../history';

// A top-level component, not one declared inside a test body: the same rule
// the view itself follows, so the harness cannot remount what it is testing.
function Harness({initial, asking = false}: {initial: HistEntry[]; asking?: boolean}) {
    const [history, setHistory] = useState<HistEntry[]>(initial);
    const [confirmClear, setConfirmClear] = useState(asking);
    const [expandedRow, setExpandedRow] = useState<string | null>(null);
    return (
        <HistoryView
            history={history}
            setHistory={setHistory}
            confirmClear={confirmClear}
            setConfirmClear={setConfirmClear}
            expandedRow={expandedRow}
            setExpandedRow={setExpandedRow}
        />
    );
}

const DIR = 'C:\\Users\\test\\Downloads';

// Distinct `at` values, so the rows have distinct keys.
const received: HistEntry = {kind: 'recv', names: ['report.pdf'], count: 1, dir: DIR, at: 1_700_000_000_000, bytes: 1024};
const receivedMany: HistEntry = {kind: 'recv', names: ['a.txt', 'b.txt'], count: 2, dir: DIR, at: 1_700_000_001_000, bytes: 2048};
const sent: HistEntry = {kind: 'send', names: ['photo.jpg'], count: 1, at: 1_700_000_002_000, bytes: 4096};

const mount = (initial: HistEntry[]) => render(<Harness initial={initial} />);

const rowButton = (title: RegExp) => screen.getByRole('button', {name: title});

describe('the empty state', () => {
    it('says so and offers nothing to clear', () => {
        mount([]);
        expect(screen.getByText('No transfers yet')).toBeTruthy();
        expect(screen.queryByRole('button', {name: 'Clear'})).toBeNull();
        expect(screen.queryByRole('list')).toBeNull();
    });
});

describe('the list', () => {
    it('shows one collapsed row per entry with its direction', () => {
        mount([received, receivedMany, sent]);
        expect(screen.queryByText('No transfers yet')).toBeNull();
        expect(screen.getAllByRole('listitem')).toHaveLength(3);

        // Single-file rows are titled by the name, multi-file rows by the count.
        expect(rowButton(/report\.pdf/).getAttribute('aria-expanded')).toBe('false');
        expect(rowButton(/2 files/).getAttribute('aria-expanded')).toBe('false');
        expect(rowButton(/photo\.jpg/).getAttribute('aria-expanded')).toBe('false');
        expect(screen.getAllByText('Received')).toHaveLength(2);
        expect(screen.getAllByText('Sent')).toHaveLength(1);

        // Nothing is expanded, so the panel actions are not on screen.
        expect(screen.queryByRole('button', {name: 'Remove'})).toBeNull();
        expect(screen.getByRole('button', {name: 'Clear'})).toBeTruthy();
    });
});

describe('expanding a row', () => {
    it('opens one panel at a time and reveals the file from it', async () => {
        const user = userEvent.setup();
        mount([received, receivedMany, sent]);

        await user.click(rowButton(/report\.pdf/));
        expect(rowButton(/report\.pdf/).getAttribute('aria-expanded')).toBe('true');
        const panel = document.getElementById(rowButton(/report\.pdf/).getAttribute('aria-controls')!)!;
        expect(within(panel).getByRole('button', {name: 'Remove'})).toBeTruthy();
        expect(within(panel).getByText(DIR)).toBeTruthy();

        // A single received file reveals that file; the name is the row's own.
        await user.click(within(panel).getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.RevealFile).toHaveBeenCalledWith(DIR, 'report.pdf');
        expect(wails.go.OpenFolder).not.toHaveBeenCalled();

        // Opening another row closes the first: expandedRow is one key.
        await user.click(rowButton(/2 files/));
        expect(rowButton(/report\.pdf/).getAttribute('aria-expanded')).toBe('false');
        expect(rowButton(/2 files/).getAttribute('aria-expanded')).toBe('true');
        expect(screen.getAllByRole('button', {name: 'Remove'})).toHaveLength(1);

        // A multi-file receive lists every name and opens the folder instead.
        expect(screen.getByText('a.txt')).toBeTruthy();
        expect(screen.getByText('b.txt')).toBeTruthy();
        await user.click(screen.getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.OpenFolder).toHaveBeenCalledWith(DIR);

        // A sent row has no folder to show, and a second click collapses it.
        await user.click(rowButton(/photo\.jpg/));
        expect(screen.queryByRole('button', {name: 'Show in folder'})).toBeNull();
        await user.click(rowButton(/photo\.jpg/));
        expect(rowButton(/photo\.jpg/).getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByRole('button', {name: 'Remove'})).toBeNull();
    });
});

describe('Remove', () => {
    it('drops only that row and collapses the panel', async () => {
        const user = userEvent.setup();
        mount([received, sent]);

        await user.click(rowButton(/report\.pdf/));
        await user.click(screen.getByRole('button', {name: 'Remove'}));

        expect(screen.queryByText('report.pdf')).toBeNull();
        expect(screen.getAllByRole('listitem')).toHaveLength(1);
        expect(rowButton(/photo\.jpg/).getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByRole('button', {name: 'Remove'})).toBeNull();
    });

    // Remove unmounts with its row and its panel, so focus goes to the row
    // that took its place, else the row before, else the empty line Yes lands
    // on, and only when it fell to the page.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const pressRemove = async (user: ReturnType<typeof userEvent.setup>, title: RegExp) => {
        await user.click(rowButton(title));
        act(() => screen.getByRole('button', {name: 'Remove'}).focus());
        await user.keyboard('{Enter}');
    };

    it('Enter on Remove lands on the row that took its place', async () => {
        const user = userEvent.setup();
        mount([received, receivedMany, sent]);
        await pressRemove(user, /2 files/);
        expect(screen.getAllByRole('listitem')).toHaveLength(2);
        await waitFor(() => expect(document.activeElement).toBe(rowButton(/photo\.jpg/)));
    });

    it('Enter on the last row\'s Remove lands on the row before', async () => {
        const user = userEvent.setup();
        mount([received, sent]);
        await pressRemove(user, /photo\.jpg/);
        expect(screen.getAllByRole('listitem')).toHaveLength(1);
        await waitFor(() => expect(document.activeElement).toBe(rowButton(/report\.pdf/)));
    });

    it('Enter on the only row\'s Remove lands on the empty line, which is not a Tab stop', async () => {
        const user = userEvent.setup();
        mount([received]);
        await pressRemove(user, /report\.pdf/);
        const empty = screen.getByText('No transfers yet');
        await waitFor(() => expect(document.activeElement).toBe(empty));
        expect(empty.getAttribute('tabindex')).toBe('-1');
    });

    it('moves nothing when focus is somewhere else', async () => {
        const user = userEvent.setup();
        mount([received, receivedMany, sent]);
        await user.click(rowButton(/2 files/));
        // A stand-in for the title bar keeps focus, and the click moves none,
        // as a screen reader's click can.
        const gear = document.body.appendChild(document.createElement('button'));
        try {
            gear.focus();
            fireEvent.click(screen.getByRole('button', {name: 'Remove'}));
            expect(screen.getAllByRole('listitem')).toHaveLength(2);
            await frames();
            expect(document.activeElement).toBe(gear);
        } finally {
            gear.remove();
        }
    });
});

describe('Clear', () => {
    it('asks first, keeps everything on No, and empties the list on Yes', async () => {
        const user = userEvent.setup();
        mount([received, sent]);

        await user.click(screen.getByRole('button', {name: 'Clear'}));
        expect(screen.getByText('Clear all?')).toBeTruthy();
        expect(screen.queryByRole('button', {name: 'Clear'})).toBeNull();

        await user.click(screen.getByRole('button', {name: 'No'}));
        expect(screen.queryByText('Clear all?')).toBeNull();
        expect(screen.getAllByRole('listitem')).toHaveLength(2);

        await user.click(screen.getByRole('button', {name: 'Clear'}));
        await user.click(screen.getByRole('button', {name: 'Yes'}));
        expect(screen.getByText('No transfers yet')).toBeTruthy();
        expect(screen.queryByText('Clear all?')).toBeNull();
        expect(screen.queryByRole('button', {name: 'Clear'})).toBeNull();
    });

    // issue #728: each of the three buttons unmounts on press, so focus must
    // follow the question instead of falling to the body.
    it('moves focus with the question: to No when it opens, back to Clear after No', async () => {
        const user = userEvent.setup();
        mount([received, sent]);

        await user.click(screen.getByRole('button', {name: 'Clear'}));
        expect(screen.getByRole('group', {name: 'Clear all?'})).toBeTruthy();
        expect(document.activeElement).toBe(screen.getByRole('button', {name: 'No'}));

        await user.click(screen.getByRole('button', {name: 'No'}));
        expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Clear'}));
    });

    it('after Yes, focus lands on the empty line, which is not a Tab stop', async () => {
        const user = userEvent.setup();
        mount([received, sent]);

        await user.click(screen.getByRole('button', {name: 'Clear'}));
        await user.click(screen.getByRole('button', {name: 'Yes'}));
        const empty = screen.getByText('No transfers yet');
        expect(document.activeElement).toBe(empty);
        expect(empty.getAttribute('tabindex')).toBe('-1');
    });

    it('mounting with the question already showing moves no focus', () => {
        render(<Harness initial={[received, sent]} asking />);
        expect(screen.getByRole('group', {name: 'Clear all?'})).toBeTruthy();
        expect(document.activeElement).toBe(document.body);
    });

    it('keeps keyboard focus with the question: No when it opens, Clear after No, the empty line after Yes', async () => {
        const user = userEvent.setup();
        mount([received, sent]);

        await user.tab();
        expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Clear'}));
        await user.keyboard('{Enter}');
        // The safe answer takes focus, inside a group the question names.
        expect(document.activeElement).toBe(screen.getByRole('button', {name: 'No'}));
        expect(screen.getByRole('group', {name: 'Clear all?'}).contains(document.activeElement)).toBe(true);

        await user.keyboard('{Enter}');
        expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Clear'}));
        expect(screen.getAllByRole('listitem')).toHaveLength(2);

        await user.keyboard('{Enter}');
        await user.tab({shift: true});
        expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Yes'}));
        await user.keyboard('{Enter}');
        const empty = screen.getByText('No transfers yet');
        expect(document.activeElement).toBe(empty);
        expect(empty.getAttribute('tabindex')).toBe('-1');
    });

    it('moves nothing when the view mounts with the question already up', () => {
        // Settings unmounts History and keeps confirmClear, so closing Settings
        // mounts this view with the question showing. A stand-in for the title
        // bar's Settings button keeps focus.
        const gear = document.body.appendChild(document.createElement('button'));
        gear.focus();
        render(<Harness initial={[received, sent]} asking />);
        expect(screen.getByText('Clear all?')).toBeTruthy();
        expect(document.activeElement).toBe(gear);
    });
});

/**
 * A request drop's row (S1-DSK-09): the owner's label as its title, the lines
 * its result card had, and a Show in folder that opens only the folder, asking
 * first after renames.
 */
describe('request rows', () => {
    const FOLDER = 'D:\\Footage\\Floe requests\\Acme footage 2026-09-14 1405';
    const request = (over: Partial<HistEntry> = {}): HistEntry => ({
        kind: 'recv', names: ['shoot/A001_C001.mov', 'shoot/A001_C002.mov'], count: 2, dir: FOLDER, at: 1_700_000_003_000,
        bytes: 2048, via: 'request', label: 'Acme footage', verified: 2, renamed: 0, offered: 2, ...over,
    });
    const openRow = async (title = 'Acme footage') => {
        await userEvent.click(rowButton(new RegExp(title)));
    };

    it('request row Show in folder opens the folder directly when nothing was renamed', async () => {
        mount([request()]);
        await openRow();
        // Words for screen readers only; the green check is what is drawn.
        expect(screen.getByText('SHA-256 matched').className).toBe('sr-only');
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.OpenFolder).toHaveBeenCalledTimes(1);
        expect(wails.go.OpenFolder).toHaveBeenCalledWith(FOLDER);
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('a verified request row hangs a green check in the gutter of its folder line, and says nothing in words (D-161)', async () => {
        const {container} = mount([request()]);
        await openRow();
        const glyph = container.querySelector('svg.lucide-circle-check')!;
        expect(glyph).not.toBeNull();
        expect(glyph.getAttribute('aria-hidden')).toBe('true');
        expect(glyph.getAttribute('class')!.split(' ')).toEqual(expect.arrayContaining(['absolute', 'left-0', 'size-3.5', 'text-green-500']));
        const sr = screen.getByText('SHA-256 matched');
        expect(sr.className).toBe('sr-only');
        // Beside the folder line, in its 28 px gutter, and not a line of its own.
        const folder = screen.getByTitle(FOLDER);
        expect(folder.className.split(' ')).toContain('pl-7');
        expect(glyph.parentElement).toBe(folder.parentElement);
        expect(sr.parentElement).toBe(folder.parentElement);
        expect(folder.parentElement!.className.split(' ')).toContain('relative');
    });

    it('no check on a request row that was not fully verified, on a stopped row, or on a plain receive', async () => {
        const {container, unmount} = mount([request({verified: 1})]);
        await openRow();
        expect(container.querySelector('svg.lucide-circle-check')).toBeNull();
        expect(screen.queryByText(/SHA-256/)).toBeNull();
        unmount();
        const stopped = mount([request({stopped: 'disk-full', count: 2, offered: 2, verified: 2})]);
        await openRow();
        expect(stopped.container.querySelector('svg.lucide-circle-check')).toBeNull();
        stopped.unmount();
        const plain = mount([received]);
        await userEvent.click(rowButton(/report\.pdf/));
        expect(plain.container.querySelector('svg.lucide-circle-check')).toBeNull();
    });

    it('request row Show in folder asks first when files were renamed', async () => {
        mount([request({renamed: 2, names: ['a.url.floe-blocked', 'b.lnk.floe-blocked']})]);
        await openRow();
        // No warning line in History (D-172): it belongs to the finished card.
        // The names still end in .floe-blocked, and the folder still asks first.
        expect(screen.queryByText(/now ends? in \.floe-blocked/)).toBeNull();
        expect(screen.getByText('a.url.floe-blocked')).toBeTruthy();
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        const dialog = screen.getByRole('dialog');
        expect(within(dialog).getByText('This drop has renamed files')).toBeTruthy();
        expect(document.activeElement).toBe(within(dialog).getByRole('button', {name: 'Cancel'}));
        expect(wails.go.OpenFolder).not.toHaveBeenCalled();
        await userEvent.click(within(dialog).getByRole('button', {name: 'Cancel'}));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(wails.go.OpenFolder).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.OpenFolder).toHaveBeenCalledWith(FOLDER);
    });

    // Cancel, Escape and the question's own Show in folder each take away the
    // button the keyboard is on: focus goes back to the row's Show in folder,
    // which asked, and only when it fell to the page.
    type User = ReturnType<typeof userEvent.setup>;
    const exits: [string, (user: User) => Promise<void>][] = [
        ['Escape', (user) => user.keyboard('{Escape}')],
        ['Cancel', (user) => user.keyboard('{Enter}')],
        ['its own Show in folder', async (user) => { await user.tab(); await user.keyboard('{Enter}'); }],
    ];

    it.each(exits)('the renamed-files question closed by %s puts focus back on the row\'s Show in folder', async (exit, close) => {
        const user = userEvent.setup();
        mount([request({renamed: 2, names: ['a.url.floe-blocked', 'b.lnk.floe-blocked']})]);
        await openRow();
        const opener = screen.getByRole('button', {name: 'Show in folder'});
        act(() => opener.focus());
        await user.keyboard('{Enter}');
        const dialog = screen.getByRole('dialog');
        expect(document.activeElement).toBe(within(dialog).getByRole('button', {name: 'Cancel'}));
        await close(user);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(wails.go.OpenFolder).toHaveBeenCalledTimes(exit === 'its own Show in folder' ? 1 : 0);
        await waitFor(() => expect(document.activeElement).toBe(opener));
    });

    it('the renamed-files question moves nothing when focus is somewhere else as it closes', async () => {
        mount([request({renamed: 2, names: ['a.url.floe-blocked', 'b.lnk.floe-blocked']})]);
        await openRow();
        const opener = screen.getByRole('button', {name: 'Show in folder'});
        act(() => opener.focus());
        fireEvent.click(opener);
        const cancel = within(screen.getByRole('dialog')).getByRole('button', {name: 'Cancel'});
        // A stand-in for the title bar keeps focus, and the click moves none,
        // as a screen reader's click can.
        const gear = document.body.appendChild(document.createElement('button'));
        try {
            act(() => gear.focus());
            fireEvent.click(cancel);
            expect(screen.queryByRole('dialog')).toBeNull();
            await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
            expect(document.activeElement).toBe(gear);
        } finally {
            gear.remove();
        }
    });

    it('request rows never call RevealFile or OpenFile', async () => {
        // A one-file request row: the path a plain receive row would take to
        // RevealFile. A request row opens the folder instead, every time.
        mount([request({names: ['only.mov'], count: 1, offered: 1, verified: 1})]);
        await openRow();
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.RevealFile).not.toHaveBeenCalled();
        expect(wails.go.OpenFile).not.toHaveBeenCalled();
        expect(wails.go.OpenFolder).toHaveBeenCalledWith(FOLDER);
    });

    it('no Open button on request rows', async () => {
        mount([request(), request({at: 1_700_000_004_000, label: 'Second', stopped: 'disk-full', count: 1, offered: 5})]);
        // One row expands at a time: check each.
        for (const title of ['Acme footage', 'Second']) {
            await openRow(title);
            const buttons = screen.getAllByRole('button').map((b) => b.textContent?.trim());
            expect(buttons, title).not.toContain('Open');
            expect(buttons.filter((t) => t === 'Show in folder'), title).toHaveLength(1);
        }
    });

    it('shows the History form of a stop and no SHA-256 line with it', async () => {
        mount([request({label: 'Acme footage', stopped: 'disk-full', count: 4, offered: 12, verified: 4})]);
        await openRow();
        const stop = screen.getByText('Drop stopped: the drive ran out of space · 4 of 12 files saved');
        // A record of how it ended, in the row's gray, not a warning (D-172).
        expect(stop.className.split(' ')).toContain('text-zinc-500');
        expect(stop.className).not.toMatch(/amber/);
        expect(screen.queryByText(/SHA-256/)).toBeNull();
    });

    it('a relay stop row never says the drop stopped before any file (ST6)', async () => {
        // History keeps a stopped drop only when a file was saved, so a row
        // exists exactly when "before any file" would be untrue.
        mount([request({stopped: 'relay-cap', count: 2, offered: 5, verified: 2})]);
        await openRow();
        expect(screen.getByText('Drop stopped: over the 2 GB relay limit')).toBeTruthy();
        expect(document.body.textContent).not.toMatch(/before any file/);
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.OpenFolder).toHaveBeenCalledWith(FOLDER);
    });

    it("says Accepted automatically, in the row's gray, only on a drop the link took by itself (HA1, D-173)", async () => {
        const {container, unmount} = mount([request({auto: true})]);
        await openRow();
        const line = screen.getByText('Accepted automatically');
        // A record, not a warning (D-172): the stop line's gray, under the folder.
        expect(line.className.split(' ')).toEqual(expect.arrayContaining(['pl-7', 'text-xs', 'text-zinc-500']));
        expect(line.className).not.toMatch(/amber/);
        const folder = screen.getByTitle(FOLDER);
        expect(folder.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(container.querySelector('svg.lucide-circle-check')).not.toBeNull();
        unmount();
        // A stopped automatic drop keeps the mark beside its stop sentence.
        const stopped = mount([request({auto: true, stopped: 'stopped', count: 1, offered: 2, verified: 1})]);
        await openRow();
        expect(screen.getByText('Accepted automatically')).toBeTruthy();
        stopped.unmount();
        // Not on a prompted request row, and not on a plain receive.
        mount([request(), {...received, at: 1_700_000_005_000}]);
        await openRow();
        expect(screen.queryByText('Accepted automatically')).toBeNull();
        await userEvent.click(rowButton(/report\.pdf/));
        expect(screen.queryByText('Accepted automatically')).toBeNull();
    });

    it('a save-blocked row with nothing saved points at the kept file (D-128)', async () => {
        mount([request({stopped: 'save-blocked', names: [], count: 0, offered: 1, verified: 0, bytes: undefined})]);
        await openRow();
        expect(screen.getByText('Drop stopped: Windows blocked a save')).toBeTruthy();
        expect(screen.getByText('The complete file was kept with a .part ending')).toBeTruthy();
        expect(screen.queryByText(/SHA-256/)).toBeNull();
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.OpenFolder).toHaveBeenCalledWith(FOLDER);
    });

    it('falls back to the count when the owner gave no label', () => {
        mount([request({label: undefined})]);
        expect(screen.getByText('2 files')).toBeTruthy();
    });

    it('titles an unlabeled drop that saved nothing Nothing saved, never 0 files (deep QA A5-14)', () => {
        mount([request({label: undefined, stopped: 'save-blocked', names: [], count: 0, offered: 1, verified: 0, bytes: undefined})]);
        expect(rowButton(/^Nothing saved/)).toBeTruthy();
        expect(screen.queryByText('0 files')).toBeNull();
    });

    it('keeps the label as the title of a labeled drop that saved nothing', () => {
        mount([request({stopped: 'save-blocked', names: [], count: 0, offered: 1, verified: 0, bytes: undefined})]);
        expect(screen.queryByText('Nothing saved')).toBeNull();
        expect(screen.queryByText('0 files')).toBeNull();
    });

    it('shows a drop Floe closed during with ST13 (deep QA A5-09)', async () => {
        mount([request({stopped: 'app-closed', count: 2, offered: 12, verified: 2})]);
        await openRow();
        expect(screen.getByText('Drop stopped: Floe was closed · 2 of 12 files saved')).toBeTruthy();
        expect(screen.queryByText(/\.part ending/)).toBeNull();
    });

    it('hostile names in a request row render as text', async () => {
        const hostile = ['<img src=x onerror=alert(1)>', '$(calc)', ']]><', '\u202Eevil.exe'];
        const {container} = mount([request({names: hostile, count: 4, offered: 4, verified: 4})]);
        await openRow();
        expect(container.querySelector('img')).toBeNull();
        for (const name of hostile) expect(screen.getByText(name, {exact: true}).textContent).toBe(name);
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        const calls = JSON.stringify(Object.values(wails.go).map((f) => f.mock.calls));
        for (const name of hostile) expect(calls.includes(JSON.stringify(name).slice(1, -1))).toBe(false);
    });

    it('a long folder is cut in the middle, keeping its end, with the full path as its title (D-136)', async () => {
        const long = `D:\\Footage\\Floe requests\\${'A'.repeat(40)} 2026-09-14 1405`;
        mount([request({dir: long})]);
        await openRow();
        const line = screen.getByTitle(long);
        expect(line.textContent).toContain('...');
        expect(line.textContent!.startsWith('D:\\')).toBe(true);
        expect(line.textContent!.endsWith(' 2026-09-14 1405')).toBe(true);
        expect(line.textContent!.length).toBeLessThanOrEqual(47);
        // Show in folder still gets the whole path.
        await userEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        expect(wails.go.OpenFolder).toHaveBeenCalledWith(long);
    });

    it('the cap is 47 characters, what the expanded row holds while the list scrolls (FU-38)', async () => {
        // Once the list outgrows its 320 px it scrolls, and its 6 px scrollbar
        // leaves the folder line 342 px of its 348: room for 47 characters of
        // 12 px mono at 7.2 px, not 48 (FU-04 saw the 48th cut).
        const fits = 'D:\\Floe requests\\Acme footage I 2026-09-14 1405';
        const over = 'D:\\Floe requests\\Acme footage II 2026-09-14 1405';
        expect([fits.length, over.length]).toEqual([47, 48]);
        const first = mount([request({dir: fits})]);
        await openRow();
        expect(screen.getByText(fits).getAttribute('title')).toBeNull();
        first.unmount();
        mount([request({dir: over})]);
        await openRow();
        const line = screen.getByTitle(over);
        expect(line.textContent).not.toBe(over);
        expect(line.textContent!.length).toBeLessThanOrEqual(47);
        expect(line.textContent!.endsWith('Acme footage II 2026-09-14 1405')).toBe(true);
    });

    it('a folder that fits shows whole, with no title', async () => {
        const short = 'D:\\Floe requests\\Acme 2026-09-14 1405';
        mount([request({dir: short})]);
        await openRow();
        const line = screen.getByText(short);
        expect(line.getAttribute('title')).toBeNull();
    });
});

// Floe can stay open for days, and nothing draws History again while nobody
// touches it. The clock starts at 11:53:20 PM: off the full minutes, so that a
// check every five or ten minutes comes too late here.
describe('the day on a row while Floe stays open past midnight', () => {
    const MIN = 60_000;
    const evening = () => new Date(2026, 8, 14, 19, 55).getTime();
    beforeEach(() => {
        vi.stubEnv('TZ', 'Asia/Tokyo'); // CI runs on UTC, where a day in UTC would pass for the local one
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']});
        vi.setSystemTime(new Date(2026, 8, 14, 23, 53, 20));
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
    });

    it('Today reads Yesterday a minute after midnight, and the date a day later', () => {
        mount([{...sent, at: evening()}]);
        act(() => { vi.advanceTimersByTime(6 * MIN + 39_000); }); // 11:59:59 PM
        expect(screen.getByText('Today, 19:55')).toBeTruthy();
        act(() => { vi.advanceTimersByTime(MIN + 1000); }); // 12:01 AM
        expect(screen.getByText('Yesterday, 19:55')).toBeTruthy();
        act(() => { vi.advanceTimersByTime(24 * 60 * MIN); });
        expect(screen.getByText('Sep 14, 19:55')).toBeTruthy();
    });

    it('a clock that jumps ahead, as after a sleep, shows within a minute', () => {
        mount([{...sent, at: evening()}]);
        vi.setSystemTime(new Date(2026, 11, 14, 8, 0)); // a Monday and a 14th again: the whole date has to count
        act(() => { vi.advanceTimersByTime(MIN); });
        expect(screen.getByText('Sep 14, 19:55')).toBeTruthy();
    });

    it('midnight closes nothing: the open row, its question and keyboard focus stay', () => {
        mount([{...received, via: 'request', renamed: 1, at: evening()}]);
        const row = rowButton(/report\.pdf/);
        fireEvent.click(row);
        fireEvent.click(screen.getByRole('button', {name: 'Show in folder'}));
        act(() => row.focus());
        act(() => { vi.advanceTimersByTime(8 * MIN); });
        expect(document.activeElement).toBe(row);
        expect(row.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByRole('dialog')).toBeTruthy();
    });

    it('leaves no timer behind', () => {
        const {unmount} = mount([{...sent, at: evening()}]);
        unmount();
        expect(vi.getTimerCount()).toBe(0);
    });
});
