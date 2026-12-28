// @vitest-environment jsdom
/**
 * Characterization tests for App.tsx, written against the file as it stands
 * before it is decomposed. That order is the point: a test written after a
 * move tests whatever the move produced, while one written before it is what
 * turns "I think I preserved the behavior" into something CI can arbitrate.
 *
 * Every case here is a regression detector for a hazard that is invisible to
 * tsc: effect ordering, listener balance, focus handoff, component identity.
 * None of them is a coverage exercise.
 */
import {StrictMode, act} from 'react';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {describe, expect, it, vi} from 'vitest';
import App from '../App';
// The generated declarations as text, through Vite's raw import (the frontend
// carries no Node types, so no fs).
import appDts from '../../wailsjs/go/main/App.d.ts?raw';
// App.tsx as text, the same way.
import appSource from '../App.tsx?raw';
import {PASSTHROUGH, RULES, friendlyError} from '../errors';
import {AnswerRequest, GetRequestLink, MakeRequestLink, RequestLinkSupport} from '../../wailsjs/go/main/App';
import {REQUEST_BINDINGS, offSnapshot} from './requestFixtures';
import {closingPeriods} from './punctuation';

// App is drawn again for every key a test types, so a test that types a whole
// link takes up to 3 s on CI's Windows runner and can go past vitest's 5 s on a
// busy computer. A test that hangs still fails, only later.
vi.setConfig({testTimeout: 20_000});

// main.tsx wraps App in StrictMode, so the tests do too. Not ceremony:
// StrictMode double-invokes effects, which is what turns the balance assertion
// below from "counts 11" into "catches a handler registered twice and torn
// down once".
const mount = () => render(<StrictMode><App /></StrictMode>);

const settled = () => waitFor(() => expect(wails.listeners.size).toBe(15));

// A done row's words, as drawn: a live span at the root repeats them for screen
// readers (the completion announcement, at the end of this file).
const shown = {ignore: 'script, style, .sr-only'};

describe('the mount effect', () => {
    it('registers every Go listener and tears down every one', async () => {
        const {unmount} = mount();
        await settled();

        // Not a hand-copied list for its own sake: the assertion is that OFF
        // mirrors ON, whatever ON turns out to be.
        // The verification pair and the request pair belong to effects that sit
        // after this one, each with its own teardown; the balance assertion
        // below covers all of them.
        expect([...wails.listeners.keys()].sort()).toEqual([
            'close:blocked',
            'files:open',
            'recv:file-done',
            'recv:incoming',
            'recv:progress',
            'recv:route',
            'request:progress',
            'request:state',
            'send:code',
            'send:delivered',
            'send:done',
            'send:error',
            'send:progress',
            'send:route',
            'send:status',
        ]);
        expect(wails.drop).not.toBeNull();

        unmount();

        // The real assertion. Under StrictMode the effect has already run
        // mount / cleanup / mount, so a handler registered twice and torn down
        // once survives here with a non-empty set.
        expect([...wails.listeners.keys()]).toEqual([]);
        expect(wails.drop).toBeNull();

        const ons = wails.calls.filter((c) => c.startsWith('on:'));
        const offs = wails.calls.filter((c) => c.startsWith('off:'));
        expect(offs.length).toBe(ons.length);
    });

    // FT-03b (H7 S-1): no switch, so the lane's two events and the
    // GetRequestLink pull register at launch. They are Wails events and a call
    // into Go, not network traffic: nothing asks a server before Make link.
    it('launch registers request listeners and pulls GetRequestLink but asks no server (FT-03b)', async () => {
        mount();
        await settled();
        await waitFor(() => expect(wails.go.GetSettings).toHaveBeenCalled());
        await waitFor(() => expect(wails.go.GetRequestLink).toHaveBeenCalled());
        // Let the GetSettings promise and every effect it schedules settle.
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });

        expect([...wails.listeners.keys()].filter((k) => k.startsWith('request:')).sort()).toEqual(['request:progress', 'request:state']);
        for (const name of REQUEST_BINDINGS) {
            if (name === 'GetRequestLink') continue;
            expect(wails.go[name], name).not.toHaveBeenCalled();
        }
        // Nor does it write anything of its own to storage (review F4).
        expect(Object.keys(localStorage).filter((k) => k.startsWith('floe:request'))).toEqual([]);
    });

    it('the Request link tab shows at launch, with no Beta tag', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);

        const tab = await screen.findByRole('button', {name: 'Request link'});
        expect(tab.getAttribute('aria-pressed')).toBe('false');
        // desktop-v1.0.0 dropped the Beta label: no tag beside the word, and
        // the button is named by its word alone, like Code.
        expect(tab.getAttribute('aria-label')).toBeNull();
        expect(document.body.textContent).not.toMatch(/\bbeta\b/i);
        // Seeing the tab asked no server anything.
        expect(wails.go.RequestLinkSupport).not.toHaveBeenCalled();
    });

    // The default stub answers Make link the way a server with its kill switch
    // on does (disabled). Make link is the authority: the sentence shows under
    // the button, the tab stays, and the form stays usable.
    it('a server that lists no request-1: Make link shows E1 under the button and the tab stays', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        const make = screen.getByRole('button', {name: 'Make link'});
        await user.click(make);

        const alert = await screen.findByRole('alert');
        expect(alert.textContent).toBe('Request links are off on this server');
        expect(make.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Request link'}).getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByRole('button', {name: 'Make link'})).toBeTruthy();
        expect(screen.queryByRole('button', {name: 'Copy link'})).toBeNull();
        expect(wails.go.RequestLinkSupport).not.toHaveBeenCalled();
    });

    it('an unreachable server: Make link shows E4 and the tab stays', async () => {
        wails.go.MakeRequestLink.mockImplementation(async () => ({...offSnapshot, gen: 1, seq: 1, state: 'error', code: 'unknown'}));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        await user.click(screen.getByRole('button', {name: 'Make link'}));

        expect((await screen.findByRole('alert')).textContent).toBe("Couldn't make a link");
        expect(screen.getByRole('button', {name: 'Request link'})).toBeTruthy();
    });

    it('remembers the request save folder only when the owner chooses one', async () => {
        wails.go.SelectFolder.mockImplementation(async () => 'D:\\Footage\\Floe requests');
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        expect(localStorage.getItem('floe:requestSaveDir')).toBeNull();
        await user.click(screen.getByRole('button', {name: /Browse/}));
        await waitFor(() => expect(localStorage.getItem('floe:requestSaveDir')).toBe('D:\\Footage\\Floe requests'));
        // Emptying the field forgets it.
        await user.clear(screen.getByLabelText('Save to'));
        expect(localStorage.getItem('floe:requestSaveDir')).toBeNull();
    });

    it('asks for pending files only after files:open is listening', async () => {
        mount();
        await waitFor(() => expect(wails.calls).toContain('GetPendingFiles'));

        // A second launch that forwards paths in the window between these two
        // calls is dropped if they ever swap, and nothing else would notice.
        expect(wails.calls.indexOf('on:files:open')).toBeLessThan(
            wails.calls.indexOf('GetPendingFiles')
        );
    });
});

describe('the settings screen', () => {
    it('keeps one input alive across a whole typed address', async () => {
        const user = userEvent.setup();
        mount();
        await settled();

        await user.click(screen.getByRole('button', {name: 'Settings'}));

        const field = await screen.findByLabelText('Server address');
        field.focus();
        await user.type(field, 'http://localhost:3001');

        // If the settings screen ever becomes a component DECLARED INSIDE
        // App(), its type identity changes on every render, React unmounts the
        // subtree and mounts a fresh one, and this reference is stale after the
        // first keystroke. Caret-to-end is the visible symptom; node identity
        // is the cause, and it is the thing a remount cannot fake.
        expect(screen.getByLabelText('Server address')).toBe(field);
        expect(document.activeElement).toBe(field);
        expect((field as HTMLInputElement).value).toBe('http://localhost:3001');

        // The share-link field re-renders on every server keystroke, because
        // its placeholder is derived from the server address. It is the more
        // likely of the two to be remounted, so it is asserted separately.
        const web = screen.getByLabelText('Share link address');
        web.focus();
        await user.type(web, 'https://x.test');
        expect(screen.getByLabelText('Share link address')).toBe(web);
        expect(document.activeElement).toBe(web);
    });

    // An address holds Advanced open, so emptying the only one set, to type
    // another or to go back to Floe's server, closed it over the field being
    // typed in. An edit of either field counts as opening Advanced, until
    // Settings closes.
    const ADDRESS = 'https://floe.example.com';
    const serverRow = () => screen.getByRole('button', {name: /^Server/});
    const advanced = () => serverRow().getAttribute('aria-expanded');
    // Opens Settings with one address saved, which opens Advanced by itself.
    async function withSaved(which: string) {
        wails.go.GetSettings.mockImplementation(async () => ({
            server: '', web: '', hideIP: false, reportStats: true, noUpdateCheck: false, noToasts: false, silentToasts: false, migrated: true,
            [which]: ADDRESS,
        }));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        await waitFor(() => expect(advanced()).toBe('true'));
        return user;
    }

    it.each([
        ['Delete', 'Server address', 'server', '{Delete}'],
        ['a space', 'Server address', 'server', ' '],
        ['Cut', 'Share link address', 'web', ''], // from its menu, with no key pressed
    ])('%s over the only address set, in %s, leaves Advanced open', async (_what, label, which, key) => {
        const user = await withSaved(which);
        const field = screen.getByLabelText(label) as HTMLInputElement;
        await user.tripleClick(field); // selects the whole address
        await (key ? user.keyboard(key) : user.cut());
        expect(field.value.trim()).toBe('');
        expect(advanced(), 'is Advanced open').toBe('true');
        // Nor does leaving the field close it, or using the control after it.
        await user.keyboard('{Tab}{Enter}');
        expect(document.activeElement).not.toBe(field);
        expect(advanced(), 'is Advanced open').toBe('true');
    });

    // An edit counts however it was made: user-event's clear presses no key
    // and cuts nothing.
    it('an edit that presses no key leaves Advanced open', async () => {
        const user = await withSaved('server');
        await user.clear(screen.getByLabelText('Server address'));
        expect(advanced(), 'is Advanced open').toBe('true');
    });

    it('Use default server still closes Advanced when no address was edited', async () => {
        const user = await withSaved('server');
        // Focus in the field is not an edit, nor is a key that changes nothing.
        await user.click(screen.getByLabelText('Server address'));
        await user.keyboard('{Home}');
        // Nor is a Test.
        await user.click(screen.getByRole('button', {name: 'Test'}));
        await screen.findByText('Connected');
        await user.click(screen.getByRole('button', {name: 'Use default server'}));
        expect(advanced()).toBe('false');
    });

    it('an edit holds Advanced open for this visit only, and the Server row still closes it', async () => {
        const user = await withSaved('server');
        await user.clear(screen.getByLabelText('Server address'));
        await user.keyboard('{Control>},{/Control}'); // closes Settings
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        await user.click(screen.getByRole('checkbox', {name: /^Hide my IP address/})); // not an address
        expect(advanced()).toBe('false');
        await user.click(serverRow());
        await user.type(screen.getByLabelText('Server address'), ADDRESS);
        expect(advanced()).toBe('true');
        await user.click(serverRow());
        expect(advanced()).toBe('false');
    });

    // Escape, Back, the gear and Ctrl+, are not the only ways out: Start over,
    // Ctrl+O and files that arrive close Settings too.
    it('Start over closes Settings and forgets an edit too', async () => {
        const user = await withSaved('server');
        await user.clear(screen.getByLabelText('Server address'));
        await user.click(screen.getByRole('button', {name: 'Start over'}));
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        expect(advanced()).toBe('false');
    });

    it('an edit of Server address still clears the last Test result', async () => {
        const user = await withSaved('server');
        await user.click(screen.getByRole('button', {name: 'Test'}));
        await screen.findByText('Connected');
        await user.type(screen.getByLabelText('Server address'), '/');
        expect(screen.queryByText('Connected')).toBeNull();
    });

    // Copied lasts 1.5 s from the copy that set it, as Copy link on a request
    // link does: a second copy inside the window keeps its own 1.5 s.
    it('About Copy: a second copy keeps Copied for 1.5 s', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        const copy = await screen.findByRole('button', {name: 'Copy'});
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
        try {
            await act(async () => { copy.click(); });
            expect(copy.textContent).toBe('Copied');
            act(() => { vi.advanceTimersByTime(1000); });
            await act(async () => { copy.click(); });
            act(() => { vi.advanceTimersByTime(600); });
            expect(copy.textContent).toBe('Copied');
            act(() => { vi.advanceTimersByTime(900); });
            expect(copy.textContent).toBe('Copy');
        } finally {
            vi.useRealTimers();
        }
    });

    // The safe choice takes focus, as Keep going and Keep open do. Without
    // it focus stays on Reset behind the scrim, and Enter presses Reset again.
    it('Reset all settings? opens with focus on Cancel, and Enter there resets nothing', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        const reset = await screen.findByRole('button', {name: 'Reset'});
        await user.click(reset);
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Reset all settings?')).toBeTruthy();
        expect(document.activeElement?.textContent).toBe('Cancel');
        expect(document.activeElement).toBe(within(dialog).getByRole('button', {name: 'Cancel'}));

        await user.keyboard('{Enter}');
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(wails.go.SetSettings).not.toHaveBeenCalled();
        await waitFor(() => expect(document.activeElement).toBe(reset));
    });
});

/**
 * Use default server clears a custom server, and its row goes with the
 * address, so the button the keyboard pressed unmounts; when the server was
 * what held Advanced open, Advanced closes too. Focus goes to the Server
 * disclosure, which stays on screen and now names Floe's server, and only when
 * it fell to the page.
 */
describe('focus after Use default server', () => {
    const SERVER = 'http://localhost:3001';
    const gear = () => screen.getByRole('button', {name: 'Settings'});
    // The disclosure is named by its label and the summary under it.
    const disclosure = () => screen.getByRole('button', {name: /^Server/});
    const gone = () => waitFor(() => expect(screen.queryByRole('button', {name: 'Use default server'})).toBeNull());
    // A few animation frames, so a focus move the click scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const onDisclosure = () => waitFor(() => {
        expect(document.activeElement, 'focus fell to the page').not.toBe(document.body);
        expect(document.activeElement).toBe(disclosure());
    });
    // Opens Settings with the gear and a custom server in effect: one saved
    // before Floe started, which opens Advanced by itself, or one typed after
    // opening Advanced by hand.
    async function withServer(how: 'saved' | 'typed') {
        if (how === 'saved') {
            wails.go.GetSettings.mockImplementation(async () => ({
                server: SERVER, web: '', hideIP: false, reportStats: true, noUpdateCheck: false, noToasts: false, silentToasts: false, migrated: true,
            }));
        }
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(gear());
        // Settings' own frame has run: it moves focus to the heading when focus
        // fell to the page, so it can't take the focus a test loses after this.
        await frames();
        if (how === 'typed') {
            await user.click(disclosure());
            await user.type(screen.getByLabelText('Server address'), SERVER);
        }
        const button = await screen.findByRole('button', {name: 'Use default server'});
        expect(disclosure().getAttribute('aria-expanded')).toBe('true');
        return {user, button};
    }

    it('Enter on Use default server with a saved server lands on the disclosure, which closes', async () => {
        const {user, button} = await withServer('saved');
        // Go has not answered the save yet: the move does not wait for it.
        wails.go.SetSettings.mockImplementation(() => new Promise(() => {}));
        act(() => button.focus());
        await user.keyboard('{Enter}');
        await gone();
        await onDisclosure();
        expect(disclosure().getAttribute('aria-expanded')).toBe('false');
        expect(disclosure().textContent).toContain("Uses Floe's server unless you set your own");
    });

    it('a mouse click on Use default server with Advanced opened by hand lands on the disclosure, which stays open', async () => {
        const {user, button} = await withServer('typed');
        await user.click(button);
        await gone();
        await onDisclosure();
        expect(disclosure().getAttribute('aria-expanded')).toBe('true');
        expect(disclosure().textContent).toContain("Uses Floe's server unless you set your own");
    });

    it('a save Go refuses still leaves focus on a control, not on the page', async () => {
        const {user, button} = await withServer('saved');
        wails.go.SetSettings.mockRejectedValueOnce(new Error('disk full'));
        act(() => button.focus());
        await user.keyboard('{Enter}');
        expect(await screen.findByText('Error: could not save settings. Error: disk full')).toBeTruthy();
        await frames();
        expect(document.activeElement, 'focus fell to the page').not.toBe(document.body);
    });

    it('a click on the gear keeps focus on the gear', async () => {
        await withServer('saved');
        await frames();
        expect(document.activeElement).toBe(gear());
    });

    it("a click on Use default server that moves no focus, as a screen reader's can be, leaves focus in Server address", async () => {
        const {button} = await withServer('typed');
        const field = screen.getByLabelText('Server address');
        expect(document.activeElement).toBe(field);
        fireEvent.click(button);
        await gone();
        await frames();
        expect(document.activeElement).toBe(field);
    });

    it('a control that takes focus before the next frame keeps it', async () => {
        const {button} = await withServer('saved');
        act(() => button.focus());
        // Use default server and then, inside the frame the move waits for, a
        // click on a switch.
        fireEvent.click(button);
        const hideIP = screen.getByRole('checkbox', {name: /^Hide my IP address/});
        act(() => hideIP.focus());
        await frames();
        expect(document.activeElement).toBe(hideIP);
    });
});

/**
 * Settings takes the whole window, so every way out of it (Back, Escape,
 * Ctrl+, again, Ctrl+H, files arriving) unmounts the control that had focus.
 * Focus goes back to the gear that opens Settings, as the Reset dialog hands
 * it back to Reset, and only when it fell to the page: a control that takes
 * focus itself, or a handoff of its own, wins.
 */
describe('focus leaving Settings', () => {
    const FILE = 'C:\\Users\\test\\a.txt';
    const gear = () => screen.getByRole('button', {name: 'Settings'});
    const hideIP = () => screen.findByRole('checkbox', {name: /^Hide my IP address/});
    const closed = () => waitFor(() => expect(screen.queryByRole('button', {name: 'Back'})).toBeNull());
    // A few animation frames, so a focus move the close scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const onGear = () => waitFor(() => {
        expect(document.activeElement, 'focus fell to the page').not.toBe(document.body);
        expect(document.activeElement).toBe(gear());
    });
    // Opens Settings with the gear, then puts focus on one of its controls.
    async function focusIn(find: () => Promise<HTMLElement>) {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(gear());
        const el = await find();
        act(() => el.focus());
        return user;
    }

    it('Enter on Back lands on the gear, which ignores a held key', async () => {
        const user = await focusIn(() => screen.findByRole('button', {name: 'Back'}));
        await user.keyboard('{Enter}');
        await closed();
        await onGear();
        expect(gear().getAttribute('aria-pressed')).toBe('false');
        // The Enter that pressed Back may still be held: its repeats land on
        // the gear and must not open Settings again. A first press still does.
        expect(fireEvent.keyDown(gear(), {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(gear(), {key: 'Enter'})).toBe(true);
    });

    it('Escape in a Settings field lands on the gear', async () => {
        const user = await focusIn(() => screen.findByLabelText('Save received files to'));
        await user.keyboard('{Escape}');
        await closed();
        await onGear();
    });

    it('Ctrl+, from a switch lands on the gear', async () => {
        const user = await focusIn(hideIP);
        await user.keyboard('{Control>},{/Control}');
        await closed();
        await onGear();
    });

    it('Ctrl+H from a switch shows History and lands on the gear', async () => {
        const user = await focusIn(hideIP);
        await user.keyboard('{Control>}h{/Control}');
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        await onGear();
    });

    it('files that arrive while a switch has focus land on the gear', async () => {
        await focusIn(hideIP);
        act(() => { wails.emit('files:open', [FILE]); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await onGear();
    });

    it('Back to Receive leaves focus in the Code field, which takes it itself', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(gear());
        act(() => screen.getByRole('button', {name: 'Back'}).focus());
        await user.keyboard('{Enter}');
        await closed();
        await frames();
        expect(document.activeElement).toBe(screen.getByLabelText('Code or link'));
    });

    it('Back to Receive > Request link lands on the gear: that view takes no focus', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        await user.click(gear());
        act(() => screen.getByRole('button', {name: 'Back'}).focus());
        await user.keyboard('{Enter}');
        await closed();
        expect(screen.getByRole('button', {name: 'Make link'})).toBeTruthy();
        await onGear();
    });

    it('moves nothing when focus is somewhere else', async () => {
        const user = await focusIn(async () => document.getElementById('floe-lockup')!);
        await user.keyboard('{Escape}');
        await closed();
        await frames();
        expect(document.activeElement).toBe(document.getElementById('floe-lockup'));
    });

    it('Start over from Settings still hands focus to the lockup', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        // A note in the box is what makes Start over ask first.
        await user.click(screen.getByRole('button', {name: 'Text'}));
        await user.type(screen.getByPlaceholderText('Type or paste text to send'), 'a note nobody has received yet');
        await user.click(gear());
        expect(await screen.findByRole('button', {name: 'Back'})).toBeTruthy();
        await user.keyboard('{Control>}r{/Control}');
        const dialog = await screen.findByRole('dialog');
        await user.click(within(dialog).getByRole('button', {name: 'Start over'}));
        await closed();
        await frames();
        expect(document.activeElement).toBe(document.getElementById('floe-lockup'));
    });
});

/**
 * Ctrl+, opens Settings from wherever focus is, a field included, and
 * Settings takes the whole window, so the control that had focus unmounts
 * with the card. Focus goes to the Settings heading, as Review's prompt
 * heading takes it, and only when it fell to the page: the gear keeps the
 * focus a click gave it, and the lockup keeps its own.
 */
describe('focus entering Settings', () => {
    const gear = () => screen.getByRole('button', {name: 'Settings'});
    const heading = () => screen.getByRole('heading', {level: 2, name: 'Settings'});
    const opened = () => screen.findByRole('button', {name: 'Back'});
    const closed = () => waitFor(() => expect(screen.queryByRole('button', {name: 'Back'})).toBeNull());
    // A few animation frames, so a focus move the open scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    // The heading has focus. Like Review's prompt heading, it is not a Tab
    // stop and draws no focus ring.
    const onHeading = () => waitFor(() => {
        expect(document.activeElement, 'focus fell to the page').not.toBe(document.body);
        expect(document.activeElement).toBe(heading());
        expect(heading().getAttribute('tabindex')).toBe('-1');
        expect([...heading().classList]).toContain('outline-none');
    });
    // Puts focus on the control `find` returns, then presses Ctrl+,.
    async function ctrlCommaFrom(find: (user: ReturnType<typeof userEvent.setup>) => Promise<HTMLElement>) {
        const user = userEvent.setup();
        mount();
        await settled();
        const el = await find(user);
        act(() => el.focus());
        expect(document.activeElement).toBe(el);
        await user.keyboard('{Control>},{/Control}');
        await opened();
        return user;
    }

    it('Ctrl+, from the Files tab lands on the heading, and Ctrl+, again on the gear', async () => {
        const user = await ctrlCommaFrom(async () => screen.getByRole('button', {name: 'Files', pressed: true}));
        await onHeading();
        await user.keyboard('{Control>},{/Control}');
        await closed();
        await waitFor(() => expect(document.activeElement).toBe(gear()));
    });

    it('Ctrl+, from the Code or link field lands on the heading, and Ctrl+, again in the field', async () => {
        const user = await ctrlCommaFrom(async (u) => {
            await u.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
            return screen.getByLabelText('Code or link');
        });
        await onHeading();
        await user.keyboard('{Control>},{/Control}');
        await closed();
        await frames();
        expect(document.activeElement).toBe(screen.getByLabelText('Code or link'));
    });

    it("Ctrl+, from History's Clear lands on the heading, and Ctrl+, again on the gear", async () => {
        localStorage.setItem('floe:history', JSON.stringify([{kind: 'recv', names: ['a.txt'], count: 1, at: 1_700_000_000_000}]));
        const user = await ctrlCommaFrom(async (u) => {
            await u.click(screen.getByRole('button', {name: 'History'}));
            return screen.findByRole('button', {name: 'Clear'});
        });
        await onHeading();
        await user.keyboard('{Control>},{/Control}');
        expect(await screen.findByRole('button', {name: 'Clear'})).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(gear()));
    });

    it("a click on the gear that moves no focus, as a screen reader's can be, lands on the heading", async () => {
        mount();
        await settled();
        act(() => screen.getByRole('button', {name: 'Files', pressed: true}).focus());
        fireEvent.click(gear());
        await opened();
        await onHeading();
    });

    it('a click on the gear keeps focus on the gear', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(gear());
        await opened();
        await frames();
        expect(document.activeElement).toBe(gear());
    });

    it('Ctrl+, from the lockup leaves focus there', async () => {
        await ctrlCommaFrom(async () => document.getElementById('floe-lockup')!);
        await frames();
        expect(document.activeElement).toBe(document.getElementById('floe-lockup'));
    });

    it('a control that takes focus before the next frame keeps it', async () => {
        mount();
        await settled();
        act(() => screen.getByRole('button', {name: 'Files', pressed: true}).focus());
        // Ctrl+, and then, inside the frame the move waits for, a click on a
        // switch.
        fireEvent.keyDown(document.activeElement!, {key: ',', ctrlKey: true});
        const hideIP = screen.getByRole('checkbox', {name: /^Hide my IP address/});
        act(() => hideIP.focus());
        await frames();
        expect(document.activeElement).toBe(hideIP);
    });
});

/**
 * Ctrl+H (Cmd+Y on a Mac) and a click on History swap the card's body for
 * History and back, so the control that had focus unmounts with it. Focus
 * goes to the History button, which stays in the header both ways and says by
 * its pressed state which one is showing, and only when it fell to the page:
 * the button keeps the focus a click gave it, the Code field takes it itself,
 * and the lockup keeps its own.
 */
describe('focus across History', () => {
    const history = () => screen.getByRole('button', {name: 'History'});
    const ROW = JSON.stringify([{kind: 'recv', names: ['a.txt'], count: 1, at: 1_700_000_000_000}]);
    // A few animation frames, so a focus move the toggle scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const onHistory = () => waitFor(() => {
        expect(document.activeElement, 'focus fell to the page').not.toBe(document.body);
        expect(document.activeElement).toBe(history());
    });
    // Puts focus on the control `find` returns, then presses Ctrl+H.
    async function ctrlHFrom(find: (user: ReturnType<typeof userEvent.setup>) => Promise<HTMLElement>) {
        const user = userEvent.setup();
        mount();
        await settled();
        const el = await find(user);
        act(() => el.focus());
        expect(document.activeElement).toBe(el);
        await user.keyboard('{Control>}h{/Control}');
        return user;
    }

    it('Ctrl+H from the Files tab lands on History', async () => {
        await ctrlHFrom(async () => screen.getByRole('button', {name: 'Files', pressed: true}));
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        await onHistory();
        expect(history().getAttribute('aria-pressed')).toBe('true');
    });

    it("Ctrl+H from History's Clear lands on History", async () => {
        localStorage.setItem('floe:history', ROW);
        await ctrlHFrom(async (u) => {
            await u.click(history());
            return screen.findByRole('button', {name: 'Clear'});
        });
        expect(await screen.findByRole('button', {name: 'Files', pressed: true})).toBeTruthy();
        await onHistory();
        expect(history().getAttribute('aria-pressed')).toBe('false');
    });

    it("Ctrl+H from Receive's Browse lands on History", async () => {
        await ctrlHFrom(async (u) => {
            await u.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
            return screen.getByRole('button', {name: 'Browse'});
        });
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        await onHistory();
    });

    it("a click on History that moves no focus, as a screen reader's can be, lands on History", async () => {
        mount();
        await settled();
        act(() => screen.getByRole('button', {name: 'Files', pressed: true}).focus());
        fireEvent.click(history());
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        await onHistory();
    });

    it('a click on History keeps focus on it', async () => {
        localStorage.setItem('floe:history', ROW);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(history());
        expect(await screen.findByRole('button', {name: 'Clear'})).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(history());
    });

    it('a click on History and then on empty space moves nothing', async () => {
        mount();
        await settled();
        // The mouse press puts focus on the button and its click shows
        // History. A click on empty space then leaves focus on no control,
        // before the next frame.
        act(() => history().focus());
        fireEvent.click(history());
        act(() => history().blur());
        expect(document.activeElement).toBe(document.body);
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    it("Ctrl+H from History's Clear back to Receive and then a click on empty space moves nothing", async () => {
        localStorage.setItem('floe:history', ROW);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(history());
        const clear = await screen.findByRole('button', {name: 'Clear'});
        act(() => clear.focus());
        // Clear goes, and the Code or link field takes focus as it mounts. A
        // click on empty space then leaves focus on no control, before the
        // next frame.
        fireEvent.keyDown(clear, {key: 'h', ctrlKey: true});
        const field = screen.getByLabelText('Code or link');
        expect(document.activeElement).toBe(field);
        act(() => field.blur());
        expect(document.activeElement).toBe(document.body);
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    it('Ctrl+H from the lockup leaves focus there', async () => {
        await ctrlHFrom(async () => document.getElementById('floe-lockup')!);
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(document.getElementById('floe-lockup'));
    });

    it('Ctrl+H back to Receive leaves focus in the Code or link field, which takes it itself', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(history());
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        expect(document.activeElement).toBe(history());
        await user.keyboard('{Control>}h{/Control}');
        await frames();
        expect(document.activeElement).toBe(screen.getByLabelText('Code or link'));
    });

    it('a control that takes focus before the next frame keeps it', async () => {
        mount();
        await settled();
        act(() => screen.getByRole('button', {name: 'Files', pressed: true}).focus());
        // Ctrl+H and then, inside the frame the move waits for, a click on
        // the lockup.
        fireEvent.keyDown(document.activeElement!, {key: 'h', ctrlKey: true});
        expect(screen.getByText('No transfers yet')).toBeTruthy();
        const lockup = document.getElementById('floe-lockup')!;
        act(() => lockup.focus());
        await frames();
        expect(document.activeElement).toBe(lockup);
    });

    // Leaving Settings by Ctrl+H hands focus to the gear in the frame, and
    // the move to History has to wait for that frame and come after it. The
    // frames are held here, so a move made sooner shows.
    it('Ctrl+H from a Settings switch moves nothing before the frame, then lands on the gear', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        const hideIP = await screen.findByRole('checkbox', {name: /^Hide my IP address/});
        act(() => hideIP.focus());
        const held: FrameRequestCallback[] = [];
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => held.push(cb));
        await user.keyboard('{Control>}h{/Control}');
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        expect(document.activeElement, 'focus moved before the frame').toBe(document.body);
        act(() => { for (const frame of held.splice(0)) frame(performance.now()); });
        expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Settings'}));
    });

    // A clear puts focus on Undo, and Ctrl+H takes the bar away with it. The
    // bar's own move sends focus to the lockup in its frame, whatever has
    // focus by then, so the move to History has to come after that frame or
    // focus stops on History on the way. The frames run one at a time here.
    it('Ctrl+H from Undo lands on the lockup and never stops on History', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        await user.click(await screen.findByRole('button', {name: 'Clear 1 item'}));
        const undo = await screen.findByRole('button', {name: 'Undo clearing 1 item'});
        await waitFor(() => expect(document.activeElement).toBe(undo));
        const held: FrameRequestCallback[] = [];
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => held.push(cb));
        await user.keyboard('{Control>}h{/Control}');
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        for (const frame of held.splice(0)) {
            act(() => frame(performance.now()));
            expect(document.activeElement, 'focus stopped on History').not.toBe(history());
        }
        expect(document.activeElement).toBe(document.getElementById('floe-lockup'));
    });

    // Ctrl+O drops focus to the page too, and that route is not this one's:
    // nothing here may send it to History, even after a visit there.
    it("Ctrl+O from Receive's Browse, after a visit to History, does not send focus to History", async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(history());
        await user.click(history());
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        const browse = screen.getByRole('button', {name: 'Browse'});
        act(() => browse.focus());
        await user.keyboard('{Control>}o{/Control}');
        await waitFor(() => expect(wails.go.SelectFiles).toHaveBeenCalledTimes(1));
        expect(screen.getByRole('button', {name: 'Files', pressed: true})).toBeTruthy();
        await frames();
        expect(document.activeElement).not.toBe(history());
    });

    // So do files that arrive while History has focus (a drop, or files
    // handed to a second launch): they send nothing to History either.
    it("files that arrive while History's Clear has focus do not send it to History", async () => {
        localStorage.setItem('floe:history', ROW);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(history());
        const clear = await screen.findByRole('button', {name: 'Clear'});
        act(() => clear.focus());
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await frames();
        expect(document.activeElement).not.toBe(history());
    });
});

/**
 * The update notice's X, Get update and Escape inside it each close it, which
 * unmounts the button the keyboard is on. Focus goes to the active Files or
 * Text tab, else the title bar's Settings button, by the undo bar's rule:
 * only when it fell to the page.
 */
describe('focus leaving the update notice', () => {
    const notice = () => screen.findByRole('group', {name: 'Update available'});
    // A few animation frames, so a focus move the close scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    // Mounts with an update waiting.
    async function withUpdate() {
        wails.go.GetVersion.mockImplementation(async () => 'desktop-v0.3.0');
        wails.go.CheckForUpdate.mockImplementation(async () => ({version: 'desktop-v0.3.1'}));
        const user = userEvent.setup();
        mount();
        await settled();
        // It takes no focus when it appears: each test puts focus in it.
        expect((await notice()).contains(document.activeElement)).toBe(false);
        return user;
    }
    async function focusIn(name: 'Dismiss update notice' | 'Get update') {
        const button = within(await notice()).getByRole('button', {name});
        act(() => button.focus());
    }
    const landsOn = (id: string) => waitFor(() => {
        expect(screen.queryByRole('group', {name: 'Update available'})).toBeNull();
        expect(document.activeElement, 'focus fell to the page').not.toBe(document.body);
        expect(document.activeElement).toBe(document.getElementById(id));
    });

    it('Enter on its X lands on the Files tab', async () => {
        const user = await withUpdate();
        await focusIn('Dismiss update notice');
        await user.keyboard('{Enter}');
        await landsOn('floe-send-kind');
        expect(document.activeElement?.textContent).toBe('Files');
    });

    it('Enter on Get update lands on the Files tab', async () => {
        const user = await withUpdate();
        await focusIn('Get update');
        await user.keyboard('{Enter}');
        const open = (window as unknown as {runtime: {BrowserOpenURL: ReturnType<typeof vi.fn>}}).runtime.BrowserOpenURL;
        expect(open).toHaveBeenCalledTimes(1);
        await landsOn('floe-send-kind');
    });

    it('Escape inside it lands on the Files tab', async () => {
        const user = await withUpdate();
        await focusIn('Dismiss update notice');
        await user.keyboard('{Escape}');
        await landsOn('floe-send-kind');
    });

    it('on Settings, where the Files tab is not drawn, it lands on the gear, which ignores a held key', async () => {
        const user = await withUpdate();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        expect(await screen.findByRole('button', {name: 'Back'})).toBeTruthy();
        // Settings' own frame, as in withServer above.
        await frames();
        await focusIn('Dismiss update notice');
        await user.keyboard('{Enter}');
        await landsOn('floe-settings-trigger');
        // The Enter that pressed the X may still be held: its repeats land
        // here and must not close Settings. The lockup would start over.
        expect(fireEvent.keyDown(document.activeElement!, {key: 'Enter', repeat: true})).toBe(false);
        expect(screen.getByRole('button', {name: 'Back'})).toBeTruthy();
    });

    it('moves nothing when it steps aside for a dialog, which keeps its own focus', async () => {
        await withUpdate();
        await focusIn('Dismiss update notice');
        act(() => { wails.emit('close:blocked'); });
        const dialog = await screen.findByRole('dialog');
        expect(screen.queryByRole('group', {name: 'Update available'})).toBeNull();
        await frames();
        expect(document.activeElement).toBe(within(dialog).getByRole('button', {name: 'Keep open'}));
    });
});

describe('the close guard', () => {
    it('raises on close:blocked and does not dismiss itself on confirm', async () => {
        const user = userEvent.setup();
        mount();
        await settled();

        act(() => {
            wails.emit('close:blocked');
        });
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Close Floe?')).toBeTruthy();

        await user.click(within(dialog).getByRole('button', {name: 'Close'}));
        expect(wails.go.ConfirmClose).toHaveBeenCalledTimes(1);

        // The dialog stays up. Go owns the exit, and clearing it here would
        // show the live UI for the duration of teardown.
        expect(screen.getByRole('dialog')).toBeTruthy();

        // A second event cannot stack dialogs.
        act(() => {
            wails.emit('close:blocked');
        });
        expect(screen.getAllByRole('dialog')).toHaveLength(1);

        // Keep open is the only local dismissal, and it hands focus off.
        await user.click(within(dialog).getByRole('button', {name: 'Keep open'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await waitFor(() =>
            expect(document.activeElement).toBe(document.getElementById('floe-lockup'))
        );
    });

    // Close Floe? also goes by itself once nothing is running: a code receive
    // that ends, a request link that ends. Keep open has focus while it is up
    // (autoFocus), so focus goes where the update notice sends it: the active
    // Files or Text tab, else the gear, never the lockup, whose Start over an
    // Enter meant for Keep open would press. Only when it fell to the page.
    const FILE = 'C:\\Users\\test\\a.txt';
    const LINK = 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f';
    // A few animation frames, so a focus move the change scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const gear = () => document.getElementById('floe-settings-trigger');
    const filesTab = () => document.getElementById('floe-send-kind');
    // The Receive tab's action slot, one button that reads Receive or Cancel.
    const slot = () => screen.getAllByRole('button', {name: /^(Receive|Cancel)$/}).find((b) => b.className.includes('w-full'))!;
    // A code receive that runs until the test ends it.
    async function receiving() {
        let end!: {resolve: (dir: string) => void; reject: (e: Error) => void};
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>((resolve, reject) => { end = {resolve, reject}; }));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(await screen.findByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(slot());
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        expect(slot().textContent?.trim()).toBe('Cancel');
        // The start's own frame has run: it hands focus to Cancel when focus
        // fell to the page, so a test that blurs after this is not undone by it.
        await frames();
        return {
            finish: () => act(async () => { end.resolve('C:\\dl'); }),
            fail: () => act(async () => { end.reject(new Error('connection closed')); }),
        };
    }
    // Go blocks a close: the dialog comes up with focus on Keep open.
    const raise = async () => {
        act(() => { wails.emit('close:blocked'); });
        const dialog = await screen.findByRole('dialog');
        expect(document.activeElement).toBe(within(dialog).getByRole('button', {name: 'Keep open'}));
    };
    const gone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const landsOn = (target: () => HTMLElement | null) => waitFor(() => {
        expect(document.activeElement, 'focus fell to the page').not.toBe(document.body);
        expect(target()).not.toBeNull();
        expect(document.activeElement).toBe(target());
    });

    // The Receive view draws no Files or Text tab, so the gear.
    it.each(['finishes', 'fails'] as const)('a receive that %s under it hands focus to the gear', async (how) => {
        const receive = await receiving();
        await raise();
        await (how === 'finishes' ? receive.finish() : receive.fail());
        await gone();
        await landsOn(gear);
        expect(document.activeElement).not.toBe(document.getElementById('floe-lockup'));
    });

    it('a request link that ends under it hands focus to the Files tab', async () => {
        mount();
        await settled();
        act(() => { wails.emit('request:state', {...offSnapshot, state: 'waiting', gen: 1, seq: 1, link: LINK, expiresAt: Date.now() + 3600_000}); });
        await raise();
        expect(within(screen.getByRole('dialog')).getByText('Your request link stops working')).toBeTruthy();
        act(() => { wails.emit('request:state', {...offSnapshot, state: 'ended', gen: 1, seq: 2, code: 'closed'}); });
        await gone();
        await landsOn(filesTab);
        expect(document.activeElement?.textContent).toBe('Files');
    });

    it('a send that ends under it still lands on the Files tab', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        await frames();
        await raise();
        act(() => { wails.emit('send:done'); });
        await gone();
        await frames();
        expect(document.activeElement).toBe(document.getElementById('floe-send-kind'));
        expect(document.activeElement?.textContent).toBe('Files');
    });

    it('focus on the title bar stays there when it goes by itself', async () => {
        const receive = await receiving();
        await raise();
        // Not the gear, which is where focus goes when it fell to the page.
        const minimize = screen.getByRole('button', {name: 'Minimize'});
        act(() => minimize.focus());
        await receive.finish();
        await gone();
        await frames();
        expect(document.activeElement).toBe(minimize);
    });

    it('a receive that ends with no dialog up moves no focus', async () => {
        const receive = await receiving();
        // The slot keeps its node from Receive to Cancel and back, and the
        // click that started the receive left focus on it.
        const button = slot();
        expect(document.activeElement).toBe(button);
        await receive.finish();
        await waitFor(() => expect(slot().textContent?.trim()).toBe('Receive'));
        await frames();
        expect(document.activeElement).toBe(button);
    });

    it('a receive that ends with no dialog up and focus on no control moves nothing', async () => {
        const receive = await receiving();
        // A click on empty space: focus on no control, as a mouse leaves it.
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await receive.finish();
        await waitFor(() => expect(slot().textContent?.trim()).toBe('Receive'));
        await frames();
        expect(document.activeElement).toBe(document.body);
    });
});

describe('the once-registered handlers', () => {
    it('send:error still reads the current server address', async () => {
        const user = userEvent.setup();
        mount();
        await settled();

        await user.click(screen.getByRole('button', {name: 'Settings'}));
        const field = await screen.findByLabelText('Server address');
        field.focus();
        await user.type(field, 'http://localhost:3001');
        await user.click(screen.getByRole('button', {name: 'Back'}));

        act(() => {
            wails.emit('send:error', 'failed to connect to signaling server: connection refused');
        });

        // serverNote reads serverAddrRef.current precisely because this handler
        // was registered once, at mount, with the first render's closure. A
        // decomposition that reads the serverAddr STATE under an empty
        // dependency array loses the sentence with no crash and no type error,
        // and this is the only thing that would notice.
        expect(
            await screen.findByText(/ · Both people must use localhost:3001$/)
        ).toBeTruthy();
    });

    it('send:status reaches the send view through its frozen closure', async () => {
        mount();
        await settled();

        act(() => {
            wails.emit('send:status', 'Sending...');
        });

        // The handler is registered once, at mount. It reads sendCancel.current
        // and calls only stable setters, which is the discipline that makes the
        // whole mount effect correct; a decomposition that reads state here
        // under an empty dependency array sees a value frozen at first render.
        expect(await screen.findByText('Sending...')).toBeTruthy();
    });
});

// While a Server address is set, a failed send or receive ends in " · Both
// people must use <host>" only after the lines two different servers can be the
// reason for (serverMatters in errors.ts). After any other line the note
// pointed at the server setting, which had no part in the failure.
describe('the server note', () => {
    const NOTE = ' · Both people must use files.example.com';
    // Starts Floe with a Server address saved, as Go hands it over.
    async function start(server = 'https://files.example.com') {
        wails.go.GetSettings.mockImplementation(async () => ({
            server, web: '', hideIP: false, reportStats: true, noUpdateCheck: false, noToasts: false, silentToasts: false, migrated: true,
        }));
        mount();
        await settled();
        // Settings shows the address once Floe has read it.
        await userEvent.click(screen.getByRole('button', {name: 'Settings'}));
        await waitFor(() => expect((screen.getByLabelText('Server address') as HTMLInputElement).value).toBe(server));
        await userEvent.click(screen.getByRole('button', {name: 'Back'}));
    }
    // The error line of a send that Go ends with `raw`, or of a receive that it
    // refuses with it.
    const line = async () => (await screen.findByRole('alert')).textContent;
    const failed: Record<string, (raw: string) => Promise<string | null>> = {
        Send: async (raw) => {
            act(() => { wails.emit('send:error', raw); });
            return line();
        },
        Receive: async (raw) => {
            wails.go.ReceiveByCode.mockRejectedValue(raw);
            // One test can fail several receives: the tab is opened and the code typed once.
            const field = () => document.getElementById('floe-receive-code') as HTMLInputElement | null;
            if (!field()) await userEvent.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
            if (!field()!.value) await userEvent.type(field()!, 'amber-otter-cloud');
            fireEvent.click(document.getElementById('floe-receive-action')!);
            return line();
        },
    };

    it.each([
        ['a full drive', 'Receive', 'transfer failed: write error: the drive ran out of space, so the file was not kept', 'Error: The drive ran out of space'],
        ['a folder that takes no file', 'Receive', 'cannot create output directory: mkdir D:\\locked: Access is denied.', "Error: Can't write to the save folder"],
        ['a room that is full', 'Receive', 'room is full (someone else may already be receiving)', 'Error: room is full (someone else may already be receiving)'],
        ['a lookup the server limits', 'Receive', 'could not resolve: server returned 429 when resolving code', 'Error: The server is limiting requests from this network. Wait a minute and try again'],
        ['a link for floe.one', 'Receive', 'That link is for floe.one, but Floe is set to use another server. Clear Server address in Settings, then try again', 'Error: That link is for floe.one, but Floe is set to use another server. Clear Server address in Settings, then try again'],
        ['a dropped connection', 'Send', 'transfer failed: error sending a.txt: connection closed mid-transfer (65536 bytes still buffered)', 'Error: The connection dropped before the transfer finished'],
        ['a receiver who stops', 'Send', 'They stopped this drop.', 'Error: They stopped the transfer'],
        ['a failure with no sentence of its own', 'Send', 'transfer failed: error sending a.txt: open D:\\a.txt: Access is denied.', 'Error: transfer failed: error sending a.txt: open D:\\a.txt: Access is denied'],
    ])('%s ends in its own line, with no note', async (_what, tab, raw, shown) => {
        await start();
        expect(await failed[tab](raw)).toBe(shown);
    });

    it.each([
        ['a code this server does not know', 'Receive', 'could not resolve: code "amber-otter-cloud" not found: it was already used, the sender left, or it expired (a code lasts 10 minutes at most)', "Error: That code wasn't recognized"],
        ['a link whose room is not on this server', 'Receive', 'this code or link is no longer active; ask the sender for a new one', 'Error: this code or link is no longer active; ask the sender for a new one'],
        ['a lookup that cannot reach the server', 'Receive', 'could not resolve: could not reach signaling server: Get "https://files.example.com/api/code/amber-otter-cloud": dial tcp: lookup files.example.com: no such host', "Error: Can't reach the server"],
        ['a server that cannot be reached', 'Send', 'failed to connect to signaling server: connection refused', "Error: Can't reach the server"],
    ])('%s keeps the note', async (_what, tab, raw, shown) => {
        await start();
        expect(await failed[tab](raw)).toBe(shown + NOTE);
    });

    it('no line has the note while no Server address is set', async () => {
        mount();
        await settled();
        expect(await failed.Send('failed to connect to signaling server: connection refused')).toBe("Error: Can't reach the server");
        expect(await failed.Receive('could not resolve: code "amber-otter-cloud" not found: it was already used, the sender left, or it expired (a code lasts 10 minutes at most)')).toBe("Error: That code wasn't recognized");
    });

    // The same on both tabs for every text errors.ts knows, each pattern of
    // RULES and each entry of PASSTHROUGH, and for three about the server that
    // it does not know: the line is friendlyError's, and the note follows the
    // three lines and no other.
    it.each(['Send', 'Receive'])('on %s, every text errors.ts knows ends in its own line, and only three keep the note', async (tab) => {
        const NOT_ACTIVE = 'this code or link is no longer active; ask the sender for a new one';
        const kept = ["Error: Can't reach the server", "Error: That code wasn't recognized", 'Error: ' + NOT_ACTIVE];
        const raws = [
            ...RULES.map(([pattern]) => pattern),
            // The kept entry as Go words it, the others as they stand.
            ...PASSTHROUGH.map((entry) => NOT_ACTIVE.startsWith(entry) ? NOT_ACTIVE : entry),
            'expected sender role',
            'failed to join room: websocket: close sent',
            'the server answered with an error this version of Floe does not know',
        ];
        await start();
        for (const raw of raws) {
            const shown = friendlyError(raw);
            expect(await failed[tab](raw), raw).toBe(kept.includes(shown) ? shown + NOTE : shown);
        }
    });

    // What the note names stays as it is: the host of the saved address, with
    // its port and without its path, Floe's own address typed out included.
    it.each([
        ['https://api.floe.one', 'api.floe.one'],
        ['https://files.example.com:8443/floe/', 'files.example.com:8443'],
    ])('with %s saved, the note names %s', async (server, host) => {
        await start(server);
        expect(await failed.Send('failed to connect to signaling server: connection refused')).toBe(`Error: Can't reach the server · Both people must use ${host}`);
    });

    // Cancel closes the connection to the server, so the Go call that waited
    // on it fails after the click, here in the words of a line that keeps the
    // note (roleWaitEnd in transfer.go). The line stays "Canceled".
    it('a canceled receive stays Canceled, with no note', async () => {
        await start();
        let fail = (_raw: string) => {};
        wails.go.ReceiveByCode.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
        await userEvent.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await userEvent.type(document.getElementById('floe-receive-code')!, 'amber-otter-cloud');
        // One button: Receive, then Cancel.
        await userEvent.click(document.getElementById('floe-receive-action')!);
        await userEvent.click(document.getElementById('floe-receive-action')!);
        expect(wails.go.CancelTransfer).toHaveBeenCalledTimes(1);
        await act(async () => { fail('the connection to the server was lost before the peer connected'); });
        expect(screen.queryByRole('alert')?.textContent).toBeUndefined();
        expect(screen.getByText('Canceled')).toBeTruthy();
    });

    // Floe refuses a send as Send is clicked before it contacts any server, so
    // that line never has the note, whatever it says. Go refuses no send with
    // the last text today.
    it.each([
        ['a folder with no files in it', 'no files to send', 'Error: The folders you chose have no files to send'],
        ['a file that is gone', 'cannot read D:\\a.txt: CreateFile D:\\a.txt: The system cannot find the file specified.', 'Error: cannot read D:\\a.txt: CreateFile D:\\a.txt: The system cannot find the file specified'],
        ['words that keep the note once a send has started', 'failed to connect to signaling server: connection refused', "Error: Can't reach the server"],
    ])('a send refused at the click for %s has no note', async (_what, raw, shown) => {
        await start();
        wails.go.StartSend.mockRejectedValue(raw);
        act(() => { wails.emit('files:open', ['D:\\a.txt']); });
        await userEvent.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        expect(await line()).toBe(shown);
    });

    // The message list names App.tsx as the file that words the note
    // (messages.json, which docs-check holds to each release), and no check of
    // a pull request looks for the words there. So they stay in that file.
    it('is worded in App.tsx', () => {
        expect(appSource.includes(' · Both people must use '), "the note's words are in App.tsx").toBe(true);
    });
});

describe('the route badge', () => {
    it('goes back to green when a relayed send finishes', async () => {
        const {container} = mount();
        await settled();

        // StatusDot renders two spans; the solid one is h-1.5 w-1.5. Matching
        // on rounded-full alone also picks up the left rail's ambient glow.
        const dot = () => container.querySelector('span.h-1\\.5.w-1\\.5.rounded-full');
        act(() => {
            wails.emit('send:route', 'relay');
        });
        await waitFor(() => expect(dot()?.className).toContain('bg-amber-500'));

        act(() => {
            wails.emit('send:done');
        });

        // relayTone reads route while idle, so a finished relayed transfer used
        // to leave an amber dot beside the word Ready.
        await waitFor(() => expect(dot()?.className).toContain('bg-green-500'));
        expect(dot()?.className).not.toContain('bg-amber-500');
    });
});

/**
 * The verification effect. Its two listeners sit in their own effect after the
 * mount effect, and their counters are refs, so the handlers registered once at
 * mount keep counting correctly instead of reading a first-render value.
 */
describe('the verification line', () => {
    it('shows SHA-256 matched after send:delivered with every file verified, and nothing otherwise', async () => {
        mount();
        await settled();

        act(() => {
            wails.emit('send:done');
            wails.emit('send:delivered', {files: 2, verified: 2, hasVerified: true});
        });
        // The words are for screen readers now: a green circle-check sits
        // where the done row's plain check was, and no line says them (D-161).
        const sr = await screen.findByText('SHA-256 matched');
        expect(sr.className).toBe('sr-only');
        const row = sr.parentElement!;
        expect(row.textContent).toContain('Sent ');
        const glyph = row.querySelector('svg.lucide-circle-check')!;
        expect(glyph.getAttribute('aria-hidden')).toBe('true');
        expect(glyph.getAttribute('class')).toContain('text-green-500');
        expect(row.querySelector('svg.lucide-check')).toBeNull();
        // Reading order (RC-4): a screen reader hears "Sent 2 items" first and
        // the words after it, while the glyph still leads the row on screen.
        const sentText = screen.getByText(/^Sent \d+ items?$/, shown);
        expect(sentText.compareDocumentPosition(sr) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(glyph.getAttribute('class')).toContain('order-first');

        // A short count is not a match, and a count the validator refused
        // (hasVerified false) is absent, never "all matched": the row keeps
        // a plain, quiet check and nothing else.
        act(() => {
            wails.emit('send:delivered', {files: 2, verified: 1, hasVerified: true});
        });
        await waitFor(() => expect(screen.queryByText('SHA-256 matched')).toBeNull());
        const quiet = screen.getByText(/^Sent \d+ items?$/, shown).parentElement!;
        expect(quiet.querySelector('svg.lucide-circle-check')).toBeNull();
        expect(quiet.querySelector('svg.lucide-check')!.getAttribute('class')).toContain('text-zinc-500');
        expect(quiet.querySelector('svg.lucide-check')!.getAttribute('class')).toContain('order-first');

        act(() => {
            wails.emit('send:delivered', {files: 2, verified: 2, hasVerified: false});
        });
        await waitFor(() => expect(screen.queryByText('SHA-256 matched')).toBeNull());
        expect(document.querySelector('svg.lucide-circle-check')).toBeNull();
    });

    it('shows SHA-256 matched after a receive whose every recv:file-done was verified, and resets on the next receive', async () => {
        let finish!: (dir: string) => void;
        wails.go.ReceiveByCode.mockImplementation(
            () => new Promise<string>((resolve) => { finish = resolve; })
        );
        const user = userEvent.setup();
        mount();
        await settled();

        // Two buttons say Receive: the mode tab and the action below it. The
        // action is the full-width one.
        const named = () => screen.getAllByRole('button', {name: 'Receive'});
        const start = () => named().find((b) => b.className.includes('w-full'))!;
        await user.click(named()[0]);
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(start());

        act(() => {
            wails.emit('recv:file-done', {savedName: 'a.bin', bytes: 10, verified: true});
            wails.emit('recv:file-done', {savedName: 'b.bin', bytes: 20, verified: true});
        });
        await act(async () => { finish('C:\\dl'); });
        // Words for screen readers only; the saved row's check turns into the
        // green circle-check, and the line of words is gone (D-161).
        const sr = await screen.findByText('SHA-256 matched');
        expect(sr.className).toBe('sr-only');
        const row = sr.parentElement!;
        expect(row.textContent).toContain('Saved to C:\\dl');
        expect(row.querySelector('svg.lucide-circle-check')!.getAttribute('class')).toContain('text-green-500');
        expect(row.querySelector('svg.lucide-check')).toBeNull();
        // Reading order (RC-4): "Saved to ..." comes before the words, and the
        // glyph still leads the row on screen.
        const savedText = screen.getByText('Saved to C:\\dl', shown);
        expect(savedText.compareDocumentPosition(sr) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(row.querySelector('svg.lucide-circle-check')!.getAttribute('class')).toContain('order-first');

        // A second receive starts from nothing: the counters are reset in
        // receive(), so the previous transfer's verdict cannot carry over.
        await user.click(start());
        await waitFor(() => expect(screen.queryByText('SHA-256 matched')).toBeNull());
        expect(document.querySelector('svg.lucide-circle-check')).toBeNull();
    });

    it('keeps a quiet check on a receive that was not verified (a peer that sends no checksums)', async () => {
        let finish!: (dir: string) => void;
        wails.go.ReceiveByCode.mockImplementation(
            () => new Promise<string>((resolve) => { finish = resolve; })
        );
        const user = userEvent.setup();
        mount();
        await settled();
        const named = () => screen.getAllByRole('button', {name: 'Receive'});
        await user.click(named()[0]);
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(named().find((b) => b.className.includes('w-full'))!);
        act(() => {
            wails.emit('recv:file-done', {savedName: 'a.bin', bytes: 10, verified: true});
            wails.emit('recv:file-done', {savedName: 'b.bin', bytes: 20, verified: false});
        });
        await act(async () => { finish('C:\\dl'); });
        const saved = await screen.findByText('Saved to C:\\dl', shown);
        const row = saved.parentElement!;
        expect(screen.queryByText(/SHA-256/)).toBeNull();
        expect(row.querySelector('svg.lucide-circle-check')).toBeNull();
        expect(row.querySelector('svg.lucide-check')!.getAttribute('class')).toContain('text-zinc-500');
    });
});

describe('the history store', () => {
    it('does not overwrite a corrupt store on mount', async () => {
        localStorage.setItem('floe:history', '{not json');
        mount();
        await settled();
        // Let every mount effect, including the persist one, run.
        await waitFor(() => expect(wails.calls).toContain('GetPendingFiles'));

        // loadHistory swallows the parse error and returns [], and the persist
        // effect used to fire on mount and write that [] straight back over the
        // bytes. The store is documented as user-editable, so they were
        // recoverable right up until that ran.
        expect(localStorage.getItem('floe:history')).toBe('{not json');
    });

    // A store the origin's quota has filled: jsdom's is 5,000,000 code units
    // (jsdom/lib/api.js), the order of Chromium's. One old receive row fills
    // it, the state a few large folder receives leave behind, since a code
    // receive keeps every saved name. The next persist then threw
    // QuotaExceededError inside an effect, and with no error boundary React
    // unmounted the root: the window went blank, its title bar and Close
    // included.
    const QUOTA = 5_000_000;
    function fillStore(room: number) {
        // App writes floe:mode = 'send' and floe:saveDir = '' at mount.
        const mountKeys = 'floe:mode'.length + 'send'.length + 'floe:saveDir'.length;
        const row = (name: string) => [{kind: 'recv', names: [name], count: 1, dir: 'C:\\dl', at: 1_700_000_000_000, bytes: 1}];
        const base = 'floe:history'.length + JSON.stringify(row('')).length + mountKeys;
        localStorage.setItem('floe:history', JSON.stringify(row('x'.repeat(QUOTA - room - base))));
    }

    it('a finished code receive keeps the window up when floe:history has no room left', async () => {
        fillStore(40);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full'))!);
        expect(await screen.findByText('Saved to C:\\Users\\test\\Downloads', shown)).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Start over'})).toBeTruthy();
    });

    it('typing a Save to folder keeps the window up when floe:saveDir has no room left', async () => {
        fillStore(6);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(screen.getByPlaceholderText('Downloads (default)'), 'D:\\Floe\\inbox');
        expect((screen.getByPlaceholderText('Downloads (default)') as HTMLInputElement).value).toBe('D:\\Floe\\inbox');
        expect(screen.getByRole('button', {name: 'Start over'})).toBeTruthy();
    });

    it('switching to Receive keeps the window up when floe:mode has no room left', async () => {
        // 'receive' is three code units longer than 'send'.
        fillStore(2);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        expect(screen.getByPlaceholderText('amber-otter-cloud')).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Start over'})).toBeTruthy();
    });

    // A code receive's row keeps the first 200 names, as a request row does
    // (REQUEST_NAMES_CAP), and the real count: every name of a large folder
    // filled the one localStorage value the whole History shares.
    it('a 300-file code receive stores 200 names', async () => {
        let finish!: (dir: string) => void;
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full'))!);
        act(() => {
            for (let i = 1; i <= 300; i++) {
                wails.emit('recv:progress', {fileName: `f${i}.bin`, fileIndex: i, fileCount: 300, fileBytes: 1, fileSize: 1, totalBytes: i, grandTotal: 300, savedName: `f${i}.bin`});
            }
        });
        await act(async () => { finish('C:\\dl'); });
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(1));
        const [row] = JSON.parse(localStorage.getItem('floe:history')!);
        expect(row.names).toHaveLength(200);
        expect([row.names[0], row.names[199]]).toEqual(['f1.bin', 'f200.bin']);
        expect(row.count).toBe(300);
        // The row is still titled by the real count.
        await user.click(screen.getByRole('button', {name: 'History'}));
        expect(screen.getByText('300 files')).toBeTruthy();
    });

    // A send's row keeps the first 200 names too, and the real count. A sent
    // folder is one item with one name, so this stages 300 files. A row that
    // is already stored keeps every name it was stored with.
    it('a 300-file send stores 200 names', async () => {
        const older = Array.from({length: 250}, (_, i) => `old${i + 1}.bin`);
        localStorage.setItem('floe:history', JSON.stringify([{kind: 'send', names: older, count: 250, at: 1_700_000_000_000}]));
        const user = userEvent.setup();
        mount();
        await settled();
        const paths = Array.from({length: 300}, (_, i) => `C:\\Users\\test\\f${i + 1}.bin`);
        act(() => { wails.emit('files:open', paths); });
        await user.click(await screen.findByRole('button', {name: 'Send 300 items'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        act(() => { wails.emit('send:done'); });
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(2));
        const [row, stored] = JSON.parse(localStorage.getItem('floe:history')!);
        expect(row.kind).toBe('send');
        expect(row.names).toHaveLength(200);
        expect([row.names[0], row.names[199]]).toEqual(['f1.bin', 'f200.bin']);
        expect(row.count).toBe(300);
        // The row stored before it is left as it was.
        expect(stored.names).toEqual(older);
        // The row is still titled by the real count.
        await user.click(screen.getByRole('button', {name: 'History'}));
        expect(screen.getByText('300 files')).toBeTruthy();
    });

    // A send's row counts the files the engine sent, folders walked, which
    // every send:progress carries as fileCount, so a folder counts as the
    // files in it, as the receiver's row does. Its names are still what was
    // staged, a folder by its own name, and the done card still counts items.
    // A folder with no file in it sends nothing, so a row can count fewer
    // files than it has names: it still lists every name.
    const PHOTOS = 'C:\\Users\\test\\Photos';
    const NOTES = 'C:\\Users\\test\\notes.txt';
    const EMPTY = 'C:\\Users\\test\\Empty';
    it.each([
        ['a folder and a file', [PHOTOS, NOTES], 51, 'Sent 2 items', '51 files', ['Photos', 'notes.txt']],
        ['one folder', [PHOTOS], 50, 'Sent 1 item', '50 files', ['Photos']],
        ['one file', [NOTES], 1, 'Sent 1 item', 'notes.txt', ['notes.txt']],
        ['an empty folder and a file', [EMPTY, NOTES], 1, 'Sent 2 items', '1 file', ['Empty', 'notes.txt']],
    ] as const)('a send of %s counts the files sent and lists what was staged', async (_, paths, files, card, title, names) => {
        // A row an older build stored counted items: it stays as it was.
        localStorage.setItem('floe:history', JSON.stringify([{kind: 'send', names: ['Old', 'old.txt'], count: 2, at: 1_700_000_000_000}]));
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [...paths]); });
        await user.click(await screen.findByRole('button', {name: card.replace('Sent', 'Send')}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        // The first file's first event and the last file's last, named as the
        // engine names a file it found in a folder.
        const first = paths[0] === PHOTOS ? 'Photos/IMG_0001.jpg' : 'notes.txt';
        const last = paths[paths.length - 1] === NOTES ? 'notes.txt' : 'Photos/IMG_0050.jpg';
        act(() => {
            wails.emit('send:status', 'Sending...');
            wails.emit('send:progress', {fileName: first, fileIndex: 1, fileCount: files, fileBytes: 0, fileSize: 100, totalBytes: 0, grandTotal: 100 * files, savedName: ''});
            wails.emit('send:progress', {fileName: last, fileIndex: files, fileCount: files, fileBytes: 100, fileSize: 100, totalBytes: 100 * files, grandTotal: 100 * files, savedName: ''});
        });
        act(() => { wails.emit('send:done'); });
        expect(await screen.findByText(card, shown)).toBeTruthy();
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(2));
        const [row, stored] = JSON.parse(localStorage.getItem('floe:history')!);
        expect(row).toMatchObject({kind: 'send', names, count: files});
        expect(stored).toEqual({kind: 'send', names: ['Old', 'old.txt'], count: 2, at: 1_700_000_000_000});
        await user.click(screen.getByRole('button', {name: 'History'}));
        expect(screen.getByText('2 files')).toBeTruthy();
        const rowButton = screen.getByText(title).closest('button')!;
        await user.click(rowButton);
        const panel = document.getElementById(rowButton.getAttribute('aria-controls')!)!;
        for (const name of names) expect(within(panel).getByText(name)).toBeTruthy();
        // The names staged and nothing else: no file from inside the folder.
        expect(panel.textContent).not.toContain('IMG_');
    });

    // A second send of the folder, after two photos left it, counts the files
    // that went the second time: the count is the send's own, never the one
    // an earlier send left behind.
    it('a second send of a folder counts the files sent the second time', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [PHOTOS]); });
        for (const [i, files] of [50, 48].entries()) {
            await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
            await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(i + 1));
            act(() => {
                wails.emit('send:progress', {fileName: 'Photos/IMG_0001.jpg', fileIndex: 1, fileCount: files, fileBytes: 0, fileSize: 100, totalBytes: 0, grandTotal: 100 * files, savedName: ''});
                wails.emit('send:progress', {fileName: `Photos/IMG_00${files}.jpg`, fileIndex: files, fileCount: files, fileBytes: 100, fileSize: 100, totalBytes: 100 * files, grandTotal: 100 * files, savedName: ''});
            });
            act(() => { wails.emit('send:done'); });
            expect(await screen.findByText('Sent 1 item', shown)).toBeTruthy();
        }
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(2));
        const [second, first] = JSON.parse(localStorage.getItem('floe:history')!);
        expect([first.count, second.count]).toEqual([50, 48]);
    });

    // An empty file gets no recv:progress, only its recv:file-done.
    async function codeReceive(user: ReturnType<typeof userEvent.setup>, events: () => void) {
        let finish!: (dir: string) => void;
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full'))!);
        act(events);
        await act(async () => { finish('C:\\dl'); });
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(1));
        return JSON.parse(localStorage.getItem('floe:history')!)[0];
    }
    const saved = (savedName: string, bytes: number) => wails.emit('recv:file-done', {savedName, bytes, verified: true});

    it('a code receive keeps its empty files', async () => {
        const row = await codeReceive(userEvent.setup(), () => {
            saved('empty.txt', 0);
            wails.emit('recv:progress', {fileName: 'notes.txt', fileIndex: 2, fileCount: 2, fileBytes: 5, fileSize: 5, totalBytes: 5, grandTotal: 5, savedName: 'notes.txt'});
            saved('notes.txt', 5);
        });
        expect(row.names).toEqual(['empty.txt', 'notes.txt']);
        expect(row.count).toBe(2);
    });

    it('one empty file received by code is named', async () => {
        const user = userEvent.setup();
        const row = await codeReceive(user, () => saved('empty.txt', 0));
        expect(row.names).toEqual(['empty.txt']);
        await user.click(screen.getByRole('button', {name: 'Open'}));
        expect(wails.go.OpenFile).toHaveBeenCalledWith('C:\\dl', 'empty.txt');
    });

    it('an expanded stored 300-name receive row lists 200 names', async () => {
        // A row stored before the cap still holds every name. Expanded, it
        // shows the first 200, as a new row does, so an old 100,000-name row
        // cannot freeze the window; the stored row itself is left alone.
        const names = Array.from({length: 300}, (_, i) => `f${i + 1}.bin`);
        localStorage.setItem('floe:history', JSON.stringify([
            {kind: 'recv', names, count: 300, dir: 'C:\\dl', at: 1_700_000_000_000, bytes: 300},
        ]));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'History'}));
        await user.click(screen.getByText('300 files'));
        const listed = screen.getAllByRole('listitem').filter((li) => /^f\d+\.bin$/.test(li.textContent || ''));
        expect(listed).toHaveLength(200);
        expect([listed[0].textContent, listed[199].textContent]).toEqual(['f1.bin', 'f200.bin']);
        expect(JSON.parse(localStorage.getItem('floe:history')!)[0].names).toHaveLength(300);
    });
});

describe('the progress label', () => {
    // Drives the real send:progress path, so it covers track() as well as the
    // two formatters. Date.now is stubbed rather than the timers faked: track
    // derives speed from Date.now deltas, and faking timers would also stall
    // testing-library's waitFor.
    it('matches the web and CLI on sub-megabyte speed and multi-hour ETA', async () => {
        let now = 1_700_000_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            mount();
            await settled();

            const prog = (totalBytes: number) => ({
                fileName: 'big.bin',
                fileIndex: 1,
                fileCount: 1,
                fileBytes: totalBytes,
                fileSize: 20_000_000,
                totalBytes,
                grandTotal: 20_000_000,
                savedName: '',
            });

            // The first event sets the marker; no rate is known yet.
            act(() => wails.emit('send:progress', prog(0)));
            // 5000 bytes in 10s is 500 B/s, and the 19,995,000 left at that rate
            // is 39,990s.
            now += 10_000;
            act(() => wails.emit('send:progress', prog(5000)));

            const label = await screen.findByText(/KB\/s/);
            // toFixed(0) on the KB branch printed "0 KB/s" here, while bytes
            // were still moving. The web and the CLI both print one decimal.
            expect(label.textContent).toContain('0.5 KB/s');
            // Without the hours branch this read "666m 30s".
            expect(label.textContent).toContain('ETA 11h 6m');
        } finally {
            clock.mockRestore();
        }
    });

    // The row on screen, from top to bottom: each text a person can see, with
    // "…" if CSS may cut it, and the bar. jsdom has no layout, so what counts is a
    // class that cuts or hides, on the text's element or around it in the card.
    const CUTS = ['truncate', 'text-ellipsis', 'line-clamp-', 'overflow-hidden', 'overflow-x-hidden', 'overflow-clip']
        .map((name) => 'main [class*="' + name + '"]')
        .concat('main [style*="overflow"]')
        .join(', ');
    const HIDDEN = '.sr-only, .invisible, .hidden, .opacity-0, [aria-hidden="true"]';
    const row = () => {
        const bar = screen.getByRole('progressbar');
        return screen.getAllByText((text, el) => /IMG|%|MB/.test(text) || el === bar)
            .filter((el) => !el.closest(HIDDEN))
            .map((el) => el === bar ? 'the bar' : el.textContent + (el.closest(CUTS) ? '…' : ''));
    };

    // The numbers used to stand at the end of the name's line, where a name of
    // normal length pushed the time left and the speed out.
    it.each([
        ['Send', 'send:progress'],
        ['Receive', 'recv:progress'],
    ])('on %s the numbers have a line of their own that nothing cuts', async (tab, event) => {
        mount();
        await settled();
        await userEvent.click(screen.getAllByRole('button', {name: tab})[0]);
        const clock = vi.spyOn(Date, 'now');
        // 84 seconds at 12,000,000 bytes a second.
        const after = (seconds: number) => {
            clock.mockReturnValue(1_700_000_000_000 + seconds * 1000);
            act(() => wails.emit(event, {
                fileName: 'Holiday/IMG_20260512_142233.jpg',
                fileIndex: 57,
                fileCount: 312,
                fileBytes: 0,
                fileSize: 4_000_000,
                totalBytes: seconds * 12_000_000,
                grandTotal: 1_008_000_000,
                savedName: '',
            }));
            return row();
        };
        const name = '[57/312] Holiday/IMG_20260512_142233.jpg…';
        // The line is there from the first event, so the card grows once.
        expect([after(0), after(10), after(84)]).toEqual([
            [name, '0%', 'the bar', '0 B / 961.3 MB'],
            [name, '12%', 'the bar', '114.4 MB / 961.3 MB, 11.4 MB/s, ETA 1m 14s'],
            [name, '100%', 'the bar', '961.3 MB / 961.3 MB, 11.4 MB/s'],
        ]);
        // No live region holds any of it: a screen reader would read out each
        // change, about ten times a second.
        const live = [...document.querySelectorAll('[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"], output')];
        expect(live.map((el) => el.textContent).filter((text) => /IMG|%|MB/.test(text))).toEqual([]);
    });
});

/**
 * Smoke renders for the two views nothing has ever mounted.
 *
 * Every existing test in this file leaves `mode` at its 'send' default, so the
 * receive console and the history console have no render coverage of any kind.
 * That matters because they are next in line to be extracted into top-level
 * components, and a JSX move that silently dropped a branch would take the
 * whole suite green with it.
 *
 * These are deliberately shallow. They assert that each view mounts and shows
 * the controls that make it that view, which is what a bad extraction breaks;
 * they do not try to cover behavior the views do not have tests for today.
 * The receive cases also pin that each field is named by its caption and that
 * clicking a caption focuses its field (#705), which an extraction that
 * dropped a label or an id would break.
 */
describe('the views no other test mounts', () => {
    it('renders the receive console when the Receive tab is chosen', async () => {
        const user = userEvent.setup();
        mount();
        await settled();

        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);

        // Both fields are named by their visible captions.
        const code = screen.getByRole('textbox', {name: 'Code or link'});
        expect(code).toBe(screen.getByPlaceholderText('amber-otter-cloud'));

        const folder = screen.getByRole('textbox', {name: 'Save to'});
        expect(folder).toBe(screen.getByPlaceholderText('Downloads (default)'));
    });

    it('moves focus to the save folder when its caption is clicked', async () => {
        const user = userEvent.setup();
        mount();
        await settled();

        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);

        const folder = screen.getByRole('textbox', {name: 'Save to'});
        await user.click(screen.getByText('Save to'));

        expect(document.activeElement).toBe(folder);
    });

    it('renders the history console, empty and populated', async () => {
        localStorage.setItem(
            'floe:history',
            JSON.stringify([
                {kind: 'recv', names: ['report.pdf'], count: 1, at: Date.now(), bytes: 1024},
            ])
        );
        mount();
        await settled();

        await userEvent.click(screen.getByRole('button', {name: 'History'}));

        // A seeded row must actually reach the list. Asserting only the empty
        // state would pass against a view that renders nothing at all.
        expect(await screen.findByText('report.pdf')).toBeTruthy();
        expect(screen.queryByText('No transfers yet')).toBeNull();
    });

    it('shows the empty state when there is no history', async () => {
        mount();
        await settled();

        await userEvent.click(screen.getByRole('button', {name: 'History'}));

        expect(await screen.findByText('No transfers yet')).toBeTruthy();
    });
});

/**
 * Written before the history view left App.tsx, and kept because it is the
 * only detector of the one trap that move can fall into. A component DECLARED
 * INSIDE App() is a new type on every render, so React unmounts and remounts
 * the whole list on every unrelated state change, recv:progress included, and
 * the expanded row and any focus collapse with it. A standalone HistoryView
 * test cannot see that: it mounts the component once and never re-renders
 * App. Only App can, by holding a row across a tick that re-renders it.
 */
describe('the history view', () => {
    it('keeps its rows mounted across a recv:progress tick', async () => {
        localStorage.setItem(
            'floe:history',
            JSON.stringify([
                {kind: 'recv', names: ['report.pdf'], count: 1, at: Date.now(), bytes: 1024},
            ])
        );
        mount();
        await settled();

        await userEvent.click(screen.getByRole('button', {name: 'History'}));
        const row = await screen.findByText('report.pdf');
        const list = row.closest('ul');
        expect(list).not.toBeNull();

        // recv:progress sets recvProg, which re-renders App and with it the
        // history branch. It is the event that fires most often while this
        // view is on screen, so it is the one a remount would show up under.
        act(() => {
            wails.emit('recv:progress', {
                fileName: 'big.bin',
                fileIndex: 1,
                fileCount: 1,
                fileBytes: 0,
                fileSize: 20_000_000,
                totalBytes: 0,
                grandTotal: 20_000_000,
                savedName: '',
            });
        });

        // The same DOM nodes, not merely the same text: a remount renders
        // identical markup, and identity is the only thing that tells the two
        // apart.
        expect(screen.getByText('report.pdf')).toBe(row);
        expect(row.closest('ul')).toBe(list);
    });
});

/**
 * The Wails mock in setup.ts is hand-written, so it can fall behind the
 * generated bindings. A binding with no mock surfaces as an unrelated-looking
 * "Cannot read properties of undefined" inside whichever effect calls it first.
 */
describe('the Wails mock', () => {
    it('mocks every binding App.d.ts exports', () => {
        const exported = [...appDts.matchAll(/^export function (\w+)\(/gm)].map((m) => m[1]);
        expect(exported.length).toBeGreaterThan(0);
        expect(exported.filter((name) => !(name in wails.go))).toEqual([]);
        for (const name of REQUEST_BINDINGS) expect(exported).toContain(name);
    });

    // Through the generated shims, so the mock answers the way the Go stubs do
    // (requestlink.go) at the call sites App.tsx will use: nothing is
    // available and nothing reports a success.
    it('answers every request binding with a disabled or not-available result', async () => {
        await expect(MakeRequestLink('Acme footage', '', '24h', false)).resolves.toMatchObject({state: 'error', code: 'disabled'});
        await expect(GetRequestLink()).resolves.toMatchObject({state: 'off', link: ''});
        await expect(AnswerRequest(1, 'accept')).resolves.toMatchObject({state: 'off'});
        await expect(RequestLinkSupport()).resolves.toEqual({reachable: false, requestLinks: false, featureList: false});
    });
});

/**
 * Settings has no request-links switch (H7 S-1, D-160): the lane is always
 * there, and Make link is the authority about the server.
 */
describe('Settings has no Beta section (S-1)', () => {
    it('Settings has no Beta section', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));

        const headings = screen.getAllByRole('heading', {level: 3}).map((h) => h.textContent);
        expect(headings).toEqual(['Transfers', 'Notifications', 'Privacy', 'Windows', 'Advanced', 'About']);
        expect(screen.queryByRole('checkbox', {name: /^Request links/})).toBeNull();
        // Opening Settings asks no server about request links either.
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        expect(wails.go.RequestLinkSupport).not.toHaveBeenCalled();
    });
});

/**
 * Settings > Notifications (H7 S-11, D-162): Show notifications, Play sound
 * (dimmed while the first is off) and, on Windows, a row that opens Windows'
 * own notification settings. Each switch is Go-owned: set optimistically, call
 * the setter, put it back if the setter throws.
 */
describe('Settings > Notifications (S-11)', () => {
    const NS3 = 'For requests and transfers while Floe is in the background';
    const NS4 = 'Requests still flash Floe on the taskbar';
    const showSwitch = () => screen.getByRole('checkbox', {name: /^Show notifications/}) as HTMLInputElement;
    const soundSwitch = () => screen.getByRole('checkbox', {name: 'Play sound'}) as HTMLInputElement;
    const withToasts = (noToasts: boolean, silentToasts: boolean) => {
        wails.go.GetSettings.mockImplementation(async () => ({
            server: '', web: '', hideIP: false, reportStats: true, noUpdateCheck: false, noToasts, silentToasts, migrated: true,
        }));
    };
    async function openSettings() {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        return user;
    }

    it('Notifications sits after Transfers', async () => {
        await openSettings();
        const headings = screen.getAllByRole('heading', {level: 3}).map((h) => h.textContent);
        expect(headings).toEqual(['Transfers', 'Notifications', 'Privacy', 'Windows', 'Advanced', 'About']);
        expect(showSwitch().checked).toBe(true);
        expect(soundSwitch().checked).toBe(true);
        expect(screen.getByText(NS3)).toBeTruthy();
        expect(screen.queryByText(NS4)).toBeNull();
    });

    it('Show notifications off calls SetToasts(false), swaps the description and dims Play sound', async () => {
        const user = await openSettings();
        await user.click(showSwitch());

        await waitFor(() => expect(wails.go.SetToasts).toHaveBeenCalledWith(false));
        expect(showSwitch().checked).toBe(false);
        expect(screen.getByText(NS4)).toBeTruthy();
        expect(screen.queryByText(NS3)).toBeNull();
        // Dimmed, not hidden, and the sound keeps the value it had.
        expect(soundSwitch().disabled).toBe(true);
        expect(soundSwitch().checked).toBe(true);
        expect(soundSwitch().closest('label')?.getAttribute('aria-disabled')).toBe('true');
        // Nothing else was written: the whole-record save is not this switch's.
        expect(wails.go.SetSettings).not.toHaveBeenCalled();
        expect(wails.go.SetToastSound).not.toHaveBeenCalled();
    });

    it('a disabled Play sound ignores clicks', async () => {
        const user = await openSettings();
        await user.click(showSwitch());
        await waitFor(() => expect(showSwitch().checked).toBe(false));
        await user.click(soundSwitch());
        expect(wails.go.SetToastSound).not.toHaveBeenCalled();
        expect(soundSwitch().checked).toBe(true);
    });

    it('a refused SetToasts reverts the switch', async () => {
        wails.go.SetToasts.mockRejectedValueOnce(new Error('disk full'));
        const user = await openSettings();
        await user.click(showSwitch());

        await waitFor(() => expect(wails.go.SetToasts).toHaveBeenCalledWith(false));
        await waitFor(() => expect(showSwitch().checked).toBe(true));
        expect(soundSwitch().disabled).toBe(false);
        expect(screen.getByText(NS3)).toBeTruthy();
    });

    it('Play sound calls SetToastSound(false), and a refusal reverts it', async () => {
        const user = await openSettings();
        await user.click(soundSwitch());
        await waitFor(() => expect(wails.go.SetToastSound).toHaveBeenCalledWith(false));
        expect(soundSwitch().checked).toBe(false);
        expect(wails.go.SetToasts).not.toHaveBeenCalled();

        wails.go.SetToastSound.mockRejectedValueOnce(new Error('disk full'));
        await user.click(soundSwitch());
        await waitFor(() => expect(wails.go.SetToastSound).toHaveBeenCalledWith(true));
        await waitFor(() => expect(soundSwitch().checked).toBe(false));
    });

    it('Open passes ms-settings:notifications to BrowserOpenURL', async () => {
        const user = await openSettings();
        expect(screen.getByText('Windows notification settings')).toBeTruthy();
        expect(screen.getByText('Banners, Notification Center and lock screen')).toBeTruthy();
        const open = (window as unknown as {runtime: {BrowserOpenURL: ReturnType<typeof vi.fn>}}).runtime.BrowserOpenURL;
        const button = screen.getByRole('button', {name: 'Open Windows notification settings'});
        expect(button.textContent).toBe('Open');
        await user.click(button);
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledWith('ms-settings:notifications');
    });

    it('noToasts and silentToasts load into the switches', async () => {
        withToasts(true, true);
        await openSettings();
        await waitFor(() => expect(showSwitch().checked).toBe(false));
        expect(soundSwitch().checked).toBe(false);
        expect(soundSwitch().disabled).toBe(true);
        expect(screen.getByText(NS4)).toBeTruthy();
    });

    it('a silent-only config loads as notifications on and sound off', async () => {
        withToasts(false, true);
        await openSettings();
        await waitFor(() => expect(soundSwitch().checked).toBe(false));
        expect(showSwitch().checked).toBe(true);
        expect(soundSwitch().disabled).toBe(false);
    });

    it('Reset turns notifications and sound back on and the dialog names notifications', async () => {
        withToasts(true, true);
        const user = await openSettings();
        await waitFor(() => expect(showSwitch().checked).toBe(false));

        await user.click(screen.getByRole('button', {name: 'Reset'}));
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Save folder, notifications, privacy and server settings go back to defaults')).toBeTruthy();
        await user.click(within(dialog).getByRole('button', {name: 'Reset all settings'}));

        await waitFor(() => expect(wails.go.SetToasts).toHaveBeenCalledWith(true));
        expect(wails.go.SetToastSound).toHaveBeenCalledWith(true);
        await waitFor(() => expect(showSwitch().checked).toBe(true));
        expect(soundSwitch().checked).toBe(true);
        expect(soundSwitch().disabled).toBe(false);
    });

    it('a reset that fails part way re-pulls the notification switches', async () => {
        withToasts(true, true);
        const user = await openSettings();
        await waitFor(() => expect(showSwitch().checked).toBe(false));

        // SetToasts(true) lands and SetToastSound(true) is refused: the screen
        // must show what is on disk (notifications on, sound still off).
        wails.go.SetToastSound.mockRejectedValueOnce(new Error('disk full'));
        withToasts(false, true);
        await user.click(screen.getByRole('button', {name: 'Reset'}));
        await user.click(within(await screen.findByRole('dialog')).getByRole('button', {name: 'Reset all settings'}));

        await waitFor(() => expect(wails.go.SetToastSound).toHaveBeenCalledWith(true));
        await user.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Cancel'}));
        await waitFor(() => expect(showSwitch().checked).toBe(true));
        expect(soundSwitch().checked).toBe(false);
    });
});

// Check for updates is Go-owned like the two notification switches: set at
// once, its own setter called, and put back if the setter throws.
describe('Settings > Check for updates', () => {
    it('calls SetCheckUpdates(false), and a refusal flips the switch back', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        const box = () => screen.getByRole('checkbox', {name: /^Check for updates/}) as HTMLInputElement;
        expect(box().checked).toBe(true);
        await user.click(box());
        await waitFor(() => expect(wails.go.SetCheckUpdates).toHaveBeenCalledWith(false));
        expect(box().checked).toBe(false);

        wails.go.SetCheckUpdates.mockRejectedValueOnce(new Error('disk full'));
        await user.click(box());
        await waitFor(() => expect(wails.go.SetCheckUpdates).toHaveBeenCalledWith(true));
        await waitFor(() => expect(box().checked).toBe(false));
        // Its own setter only: the whole-record save is not this switch's.
        expect(wails.go.SetSettings).not.toHaveBeenCalled();
    });
});

// Hide my IP address and Contribute to global stats go through the whole-record
// save. A refused save puts the switch back, as a Go-owned switch's refusal does:
// a request link reads the saved record, not this screen.
describe('Settings > Hide my IP address and Contribute to global stats', () => {
    async function openSettings() {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        return user;
    }
    const box = (name: RegExp) => screen.getByRole('checkbox', {name}) as HTMLInputElement;

    it('a refused save puts Hide my IP address back', async () => {
        const user = await openSettings();
        expect(box(/^Hide my IP address/).checked).toBe(false);
        wails.go.SetSettings.mockRejectedValueOnce(new Error('disk full'));
        await user.click(box(/^Hide my IP address/));
        await waitFor(() => expect(wails.go.SetSettings).toHaveBeenCalledWith('', '', true, true));
        await waitFor(() => expect(box(/^Hide my IP address/).checked).toBe(false));
        expect(screen.getByText('Error: could not save settings. Error: disk full')).toBeTruthy();
    });

    it('a refused save puts Contribute to global stats back', async () => {
        const user = await openSettings();
        expect(box(/^Contribute to global stats/).checked).toBe(true);
        wails.go.SetSettings.mockRejectedValueOnce(new Error('disk full'));
        await user.click(box(/^Contribute to global stats/));
        await waitFor(() => expect(wails.go.SetSettings).toHaveBeenCalledWith('', '', false, false));
        await waitFor(() => expect(box(/^Contribute to global stats/).checked).toBe(true));
    });

    it('a save that lands keeps the new value', async () => {
        const user = await openSettings();
        await user.click(box(/^Hide my IP address/));
        await waitFor(() => expect(wails.go.SetSettings).toHaveBeenCalledWith('', '', true, true));
        await act(async () => { await Promise.resolve(); });
        expect(box(/^Hide my IP address/).checked).toBe(true);
    });
});

// Test asks Go about the address in Server address, and a check can take a
// while: 6 seconds for each HTTP stage, up to 45 for the realtime one. Its
// answer is about the address asked, so it shows only while the field still
// holds that address, and an address typed meanwhile can be tested at once.
// An edit empties the line until the next Test, as it always has, unless it
// ends on an address whose check still runs: that check's answer shows.
describe('Settings > Test', () => {
    const OLD = 'https://old.example.com';
    const NEW = 'https://new.example.com';
    const CONNECTED = {ok: true, message: 'Connected', relayAvailable: true};
    const NOT_FLOE = {ok: false, message: "That address isn't a Floe server", relayAvailable: false};
    type Answer = typeof CONNECTED;
    type User = ReturnType<typeof userEvent.setup>;
    const field = () => screen.getByLabelText('Server address') as HTMLInputElement;
    const testButton = () => screen.getByRole('button', {name: /^Test(ing)?$/});
    const line = (text: string) => screen.queryByText(text);
    // The checks Go was asked for, in order, each settled when a test says:
    // answered, or the call itself refused, which is what the catch in
    // testServer is there for.
    let checks: {addr: string; answer: (r: Answer) => void; refuse: (e: string) => void}[] = [];
    const answer = (n: number, r: Answer) => act(async () => { checks[n].answer(r); });
    const refuse = (n: number) => act(async () => { checks[n].refuse('the call failed'); });
    const settle: [string, (n: number) => Promise<void>, string][] = [
        ['passes', (n) => answer(n, CONNECTED), 'Connected'],
        ['fails', (n) => answer(n, NOT_FLOE), "Error: That address isn't a Floe server"],
        ['cannot run', refuse, 'Error: the call failed'],
    ];

    // Opens Settings with an address saved, which opens Advanced by itself.
    async function openSettings(saved = OLD) {
        checks = [];
        wails.go.TestServer.mockImplementation((addr: string) => new Promise((resolve, reject) => { checks.push({addr, answer: resolve, refuse: reject}); }));
        wails.go.GetSettings.mockImplementation(async () => ({
            server: saved, web: '', hideIP: false, reportStats: true, noUpdateCheck: false, noToasts: false, silentToasts: false, migrated: true,
        }));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        await waitFor(() => expect(field().value).toBe(saved));
        return user;
    }
    // Clicks Test and waits for check number n to reach Go.
    async function clickTest(user: User, n: number) {
        await user.click(testButton());
        await waitFor(() => expect(checks, 'the checks Go was asked for').toHaveLength(n));
    }
    // Puts another address in the field: cleared, then pasted, which is an
    // edit as typing is, and quicker.
    async function retype(user: User, addr: string) {
        expect(field().disabled, 'Server address disabled').toBe(false);
        await user.clear(field());
        await user.paste(addr);
        expect(field().value, 'the address typed').toBe(addr);
    }

    it.each(settle)('an address typed while the old one is checked shows nothing when that check %s', async (_how, end, text) => {
        const user = await openSettings();
        await clickTest(user, 1);
        expect(line('Checking the server...'), 'the line while the old address is checked').not.toBeNull();
        await retype(user, NEW);
        // An edit empties the line, as it always has.
        expect(line('Checking the server...'), 'the line after the edit').toBeNull();
        await end(0);
        expect(line(text), 'the answer about the old address').toBeNull();
    });

    it('an address typed while the old one is checked can be tested at once, and only its answer shows', async () => {
        const user = await openSettings();
        await clickTest(user, 1);
        await retype(user, NEW);
        expect(testButton().textContent, 'the button for the new address').toBe('Test');
        expect(testButton().getAttribute('aria-disabled'), 'aria-disabled for the new address').toBe('false');
        expect(document.querySelector('.animate-spin'), 'the spinner for the new address').toBeNull();
        await clickTest(user, 2);
        expect(checks[1].addr, 'the address the second check asks about').toBe(NEW);
        expect(line('Checking the server...'), 'the line while the new address is checked').not.toBeNull();
        // The old answer changes nothing.
        await answer(0, CONNECTED);
        expect(testButton().textContent, 'the button while the new address is checked').toBe('Testing');
        expect(line('Checking the server...'), 'the line while the new address is checked').not.toBeNull();
        await answer(1, NOT_FLOE);
        expect(line("Error: That address isn't a Floe server"), 'the answer about the new address').not.toBeNull();
        expect(testButton().textContent, 'the button once that answer is in').toBe('Test');
    });

    it.each([
        ['Use default server', async (user: User) => { await user.click(screen.getByRole('button', {name: 'Use default server'})); }],
        ['Reset all settings', async (user: User) => {
            await user.click(screen.getByRole('button', {name: 'Reset'}));
            await user.click(within(await screen.findByRole('dialog')).getByRole('button', {name: 'Reset all settings'}));
        }],
    ])('%s while the old address is checked: its answer shows nothing', async (_way, empty) => {
        const user = await openSettings();
        await clickTest(user, 1);
        await empty(user);
        await waitFor(() => expect(line('Checking the server...'), 'the line once the address is gone').toBeNull());
        await answer(0, CONNECTED);
        expect(line('Connected'), 'the answer about the old address').toBeNull();
    });

    // The new check can answer first: an old address that answers /health and
    // then leaves /ws hanging keeps its check going for up to 45 seconds.
    it('a new address whose check answers before the old one gets its answer, and Test back, at once', async () => {
        const user = await openSettings();
        await clickTest(user, 1);
        await retype(user, NEW);
        expect(testButton().textContent, 'the button for the new address').toBe('Test');
        await clickTest(user, 2);
        await answer(1, CONNECTED);
        expect(line('Connected'), 'the answer about the new address').not.toBeNull();
        expect(testButton().textContent, 'the button once that answer is in').toBe('Test');
        // The old answer, last, changes nothing.
        await answer(0, NOT_FLOE);
        expect(line("Error: That address isn't a Floe server"), 'the answer about the old address').toBeNull();
        expect(line('Connected'), 'the answer about the new address').not.toBeNull();
    });

    // Test saves the settings before it asks Go, and a slow disk can make that
    // take a while: Go is asked about the address Test was clicked for, the
    // one its answer is shown for.
    it('an address typed while Test saves the settings is not the one Go is asked about', async () => {
        const user = await openSettings();
        const saves: (() => void)[] = [];
        wails.go.SetSettings.mockImplementation(() => new Promise<void>((resolve) => { saves.push(resolve); }));
        await user.click(testButton());
        await retype(user, NEW);
        await act(async () => { saves.forEach((save) => save()); });
        await waitFor(() => expect(checks, 'the checks Go was asked for').toHaveLength(1));
        expect(checks[0].addr, 'the address asked').toBe(OLD);
    });

    it('the old address, typed again once its answer is in, can be tested again', async () => {
        const user = await openSettings();
        await clickTest(user, 1);
        await retype(user, NEW);
        await answer(0, CONNECTED);
        await retype(user, OLD);
        expect(testButton().textContent, 'the button for the old address typed again').toBe('Test');
        await clickTest(user, 2);
        expect(checks[1].addr, 'the address the second check asks about').toBe(OLD);
        await answer(1, CONNECTED);
        expect(line('Connected'), 'its answer').not.toBeNull();
    });

    // Use default server empties the field, and the old address typed back is
    // the one still being checked.
    it('the old address, typed back after Use default server while its check runs, reads Testing and gets its answer', async () => {
        const user = await openSettings();
        await clickTest(user, 1);
        await user.click(screen.getByRole('button', {name: 'Use default server'}));
        await retype(user, OLD);
        expect(testButton().textContent, 'the button for the old address typed back').toBe('Testing');
        await answer(0, CONNECTED);
        expect(line('Connected'), 'its answer').not.toBeNull();
        expect(testButton().textContent, 'the button once its answer is in').toBe('Test');
    });

    it.each(settle)('an address left as it is gets its answer when the check %s, and Test is back', async (_how, end, text) => {
        const user = await openSettings();
        await clickTest(user, 1);
        expect(checks[0].addr, 'the address asked').toBe(OLD);
        expect(testButton().textContent, 'the button while it is checked').toBe('Testing');
        expect(testButton().getAttribute('aria-disabled'), 'aria-disabled while it is checked').toBe('true');
        await end(0);
        expect(line(text), 'its answer').not.toBeNull();
        expect(testButton().textContent, 'the button once its answer is in').toBe('Test');
        expect(testButton().getAttribute('aria-disabled'), 'aria-disabled once its answer is in').toBe('false');
    });

    it('a saved address with a space at its end still gets its answer', async () => {
        const user = await openSettings(OLD + ' ');
        await clickTest(user, 1);
        expect(checks[0].addr, 'the address asked, trimmed').toBe(OLD);
        expect(testButton().textContent, 'the button while it is checked').toBe('Testing');
        await answer(0, CONNECTED);
        expect(line('Connected'), 'its answer').not.toBeNull();
        expect(testButton().textContent, 'the button once its answer is in').toBe('Test');
    });

    // Guarded rather than disabled: a disabled button would drop focus to the
    // page for as long as the check runs.
    it('a second click on Test for the same address starts no second check, and Test keeps focus', async () => {
        const user = await openSettings();
        await clickTest(user, 1);
        await user.click(testButton());
        await act(async () => { await Promise.resolve(); });
        expect(wails.go.TestServer, 'the checks Go was asked for').toHaveBeenCalledTimes(1);
        expect(document.activeElement, 'the control with focus').toBe(testButton());
        expect(testButton().hasAttribute('disabled'), 'a disabled attribute on Test').toBe(false);
    });

    // Test saves the settings before it asks Go to check the address, and Go
    // keeps the record it had when it cannot write the new one. So a refused
    // save ends the Test: its error stays on the line, and no check runs for
    // an address that was not kept.
    const SAVE_ERROR = 'Error: could not save settings. Error: disk full';

    it('a refused save keeps its error on the line, and Go is asked for no check', async () => {
        const user = await openSettings();
        wails.go.SetSettings.mockRejectedValue(new Error('disk full'));
        await user.click(testButton());
        await waitFor(() => expect(line(SAVE_ERROR), 'the save error').not.toBeNull());
        expect(checks, 'the checks Go was asked for').toHaveLength(0);
        expect(testButton().textContent, 'the button once the save is refused').toBe('Test');
    });

    it('a refused save for an address just typed keeps its error and the address, and that address is not checked', async () => {
        const user = await openSettings();
        wails.go.SetSettings.mockRejectedValue(new Error('disk full'));
        await retype(user, NEW);
        await user.click(testButton());
        await waitFor(() => expect(line(SAVE_ERROR), 'the save error').not.toBeNull());
        expect(checks, 'the checks Go was asked for').toHaveLength(0);
        expect(field().value, 'the address in the field').toBe(NEW);
    });

    it('after a refused save, the next Test saves, checks the address and shows its answer', async () => {
        const user = await openSettings();
        wails.go.SetSettings.mockRejectedValueOnce(new Error('disk full'));
        await user.click(testButton());
        await waitFor(() => expect(line(SAVE_ERROR), 'the save error').not.toBeNull());
        await clickTest(user, 1);
        expect(wails.go.SetSettings, 'the saves Go was asked for').toHaveBeenCalledTimes(2);
        await answer(0, CONNECTED);
        expect(line('Connected'), 'its answer').not.toBeNull();
    });

    it('a save refused after another address was typed shows no error under that address, and the old one is not checked', async () => {
        const user = await openSettings();
        const refusals: ((e: Error) => void)[] = [];
        wails.go.SetSettings.mockImplementation(() => new Promise<void>((_resolve, reject) => { refusals.push(reject); }));
        await user.click(testButton());
        expect(testButton().textContent, 'the button while the save runs').toBe('Testing');
        await user.click(testButton());
        expect(wails.go.SetSettings, 'the saves after a second click').toHaveBeenCalledTimes(1);
        await retype(user, NEW);
        await act(async () => { refusals.forEach((refuse) => refuse(new Error('disk full'))); });
        expect(line(SAVE_ERROR), 'the save error of the old address').toBeNull();
        expect(checks, 'the checks Go was asked for').toHaveLength(0);
        await retype(user, OLD);
        expect(testButton().textContent, 'the button once the old address is typed back').toBe('Test');
        await user.click(testButton());
        expect(testButton().textContent, 'the button once the old address is tested again').toBe('Testing');
    });

    // A guard: it passes before the change too. The old address is still
    // being checked when the save for the new one is refused.
    it('a refused save leaves the check of another address running', async () => {
        const user = await openSettings();
        await clickTest(user, 1);
        wails.go.SetSettings.mockRejectedValue(new Error('disk full'));
        await retype(user, NEW);
        await user.click(testButton());
        await retype(user, OLD);
        expect(testButton().textContent, 'the button for the old address').toBe('Testing');
    });
});

// What each picker stages or fills, through its own binding (SelectFiles,
// SelectFolder). The drop zone's Files button shares its name with the Send
// tab's Files choice, so the two zone buttons are found inside the zone.
describe('the pickers', () => {
    const zone = () => within(screen.getByText('Select files to send').parentElement!);

    it('Files stages what SelectFiles picked', async () => {
        wails.go.SelectFiles.mockImplementation(async () => ['C:\\Users\\test\\a.txt', 'C:\\Users\\test\\b.txt']);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(zone().getByRole('button', {name: 'Files'}));
        expect(await screen.findByRole('button', {name: 'Send 2 items'})).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Remove a.txt'})).toBeTruthy();
    });

    it('Folder stages the folder SelectFolder picked', async () => {
        wails.go.SelectFolder.mockImplementation(async () => 'C:\\Users\\test\\Photos');
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(zone().getByRole('button', {name: 'Folder'}));
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Remove Photos'})).toBeTruthy();
    });

    it('Receive > Browse fills Save to with the folder SelectFolder picked', async () => {
        wails.go.SelectFolder.mockImplementation(async () => 'D:\\Incoming');
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(screen.getByRole('button', {name: 'Browse'}));
        await waitFor(() => expect((screen.getByPlaceholderText('Downloads (default)') as HTMLInputElement).value).toBe('D:\\Incoming'));
    });

    it('Settings > Browse fills Save received files to with the folder SelectFolder picked', async () => {
        wails.go.SelectFolder.mockImplementation(async () => 'D:\\Incoming');
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        await user.click(await screen.findByRole('button', {name: 'Browse'}));
        await waitFor(() => expect((screen.getByLabelText('Save received files to') as HTMLInputElement).value).toBe('D:\\Incoming'));
    });
});

/**
 * A request link pasted into Receive > CODE (S1-DSK-07, VR3-D06). The link is
 * for a web browser; Floe must say so and must never start a code receive,
 * which would claim a transfer and toast a failure.
 */
describe('a request link pasted into CODE', () => {
    const room = '6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f';
    const link = `http://localhost:3000/r/Xk3p9Q0aB1c#${room}`;
    const cp2 = 'Request links open in a web browser';
    const receiveTab = () => screen.getAllByRole('button', {name: 'Receive'})[0];
    const receiveAction = () => screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full'))!;

    async function paste(value: string) {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), value);
        await user.click(receiveAction());
        return user;
    }

    it('request link pasted into CODE shows the sentence and never calls ReceiveByCode', async () => {
        await paste(link);
        expect(await screen.findByText(cp2, shown)).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Open in browser'})).toBeTruthy();
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
        // Nothing was started, so there is nothing to cancel.
        expect(screen.queryByRole('button', {name: 'Cancel'})).toBeNull();
    });

    it('a floe.one request link and a drop link show the same sentence, and editing clears it', async () => {
        await paste(`https://floe.one/r/Xk3p9Q0aB1c#${room}`);
        expect(await screen.findByText(cp2, shown)).toBeTruthy();
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();

        // A drop link too, and Enter in the field takes the same path.
        const field = screen.getByPlaceholderText('amber-otter-cloud');
        await userEvent.clear(field);
        expect(screen.queryByText(cp2)).toBeNull(); // editing clears it
        await userEvent.type(field, 'https://floe.one/drop/aBcD1234{Enter}');
        expect(await screen.findByText(cp2, shown)).toBeTruthy();
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
    });

    it('Open in browser passes the pasted link to BrowserOpenURL', async () => {
        const user = await paste(link);
        await user.click(await screen.findByRole('button', {name: 'Open in browser'}));
        const open = (window as unknown as {runtime: {BrowserOpenURL: ReturnType<typeof vi.fn>}}).runtime.BrowserOpenURL;
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledWith(link);
    });

    it('a link pasted without its scheme, or in quotes, keeps Open in browser and opens over https (A3-B7)', async () => {
        const user = await paste(`"floe.one/r/Xk3p9Q0aB1c#${room}"`);
        await user.click(await screen.findByRole('button', {name: 'Open in browser'}));
        const open = (window as unknown as {runtime: {BrowserOpenURL: ReturnType<typeof vi.fn>}}).runtime.BrowserOpenURL;
        expect(open).toHaveBeenCalledWith(`https://floe.one/r/Xk3p9Q0aB1c#${room}`);
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
    });

    it('a normal #room= link still calls ReceiveByCode', async () => {
        await paste(`http://localhost:3000/?s=abc#room=${room}`);
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        expect(screen.queryByText(cp2)).toBeNull();
    });

    it('a keyed link reaches ReceiveByCode whole, key and all', async () => {
        const keyed = `http://localhost:3000/?s=abc#k=AAECAwQFBgcICQoLDA0ODw&room=${room}`;
        await paste(keyed);
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledWith(keyed, '', false, true));
        expect(screen.queryByText(cp2)).toBeNull();
    });

    it('a keyed request link opens in the browser whole, because the page needs its key', async () => {
        const keyed = `https://floe.one/r/Xk3p9Q0aB1c#${room}.AAECAwQFBgcICQoLDA0ODw`;
        const user = await paste(keyed);
        await user.click(await screen.findByRole('button', {name: 'Open in browser'}));
        const open = (window as unknown as {runtime: {BrowserOpenURL: ReturnType<typeof vi.fn>}}).runtime.BrowserOpenURL;
        expect(open).toHaveBeenCalledWith(keyed);
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
    });

    it('a three-word code still calls ReceiveByCode', async () => {
        await paste('amber-otter-cloud');
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledWith('amber-otter-cloud', '', false, true));
        expect(screen.queryByText(cp2)).toBeNull();
    });

    // A screen reader hears the sentence. Focus stays in the field (#1055), so
    // the words have to come from a live region, and a region speaks only a
    // change: one waits in the DOM, empty, takes the words as they show and
    // lets them go when the field is edited. A status region, polite, as the
    // app's others are: nothing went wrong.
    const regions = () => new Map(
        [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')].map((e) => [e, (e.textContent || '').trim()])
    );
    function announced(before: Map<Element, string>) {
        const hit = [...regions()].filter(([, text]) => text === cp2).map(([e]) => e);
        expect(hit, `one live region says "${cp2}"`).toHaveLength(1);
        expect(before.has(hit[0]), 'it was in the DOM before Enter').toBe(true);
        expect(before.get(hit[0]), 'it was empty before Enter').toBe('');
        expect(hit[0].getAttribute('role')).toBe('status');
        expect(hit[0].getAttribute('aria-live')).toBe('polite');
        return hit[0];
    }
    // A few animation frames, so a focus move the Enter scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    it('a screen reader hears the sentence, each time, from a live region that waited for it', async () => {
        // An update is waiting and a send has finished, so their spans hold
        // their own sentences the whole time.
        wails.go.GetVersion.mockImplementation(async () => 'desktop-v0.3.0');
        wails.go.CheckForUpdate.mockImplementation(async () => ({version: 'desktop-v0.3.1'}));
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        act(() => { wails.emit('send:done'); });
        await user.click(receiveTab());
        expect([...regions().values()]).toEqual(expect.arrayContaining(['Update available: Floe 0.3.1. See Settings.', 'Sent 1 item']));
        const field = screen.getByPlaceholderText('amber-otter-cloud');
        // Twice, each time with a different edit after it: one character
        // deleted, then the whole field cleared.
        for (const edit of ['{Backspace}', 'clear']) {
            await user.clear(field);
            await user.type(field, link);
            const before = regions();
            await user.keyboard('{Enter}');
            expect(await screen.findByRole('button', {name: 'Open in browser'})).toBeTruthy();
            const region = announced(before);
            await frames();
            expect(document.activeElement, 'focus stays in the field').toBe(field);
            // An edit takes the sentence away, from the region too.
            if (edit === 'clear') await user.clear(field);
            else await user.keyboard(edit);
            expect(screen.queryByText(cp2, shown)).toBeNull();
            expect(region.textContent, `emptied by ${edit}`).toBe('');
        }
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
    });

    it('the sentence has a live region of its own, and the others keep their words', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        // An undo offer stands: a file staged, then cleared.
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        await user.click(await screen.findByRole('button', {name: 'Clear 1 item'}));
        await user.click(receiveTab());
        // A request link has started waiting: the owner pastes their own.
        const lane = {...offSnapshot, gen: 1, link, expiresAt: Date.now() + 3600_000};
        act(() => { wails.emit('request:state', {...lane, seq: 1, state: 'making'}); });
        act(() => { wails.emit('request:state', {...lane, seq: 2, state: 'waiting'}); });
        // A receive by code has finished.
        const field = screen.getByPlaceholderText('amber-otter-cloud');
        await user.type(field, 'amber-otter-cloud{Enter}');
        expect(await screen.findByText('Saved to C:\\Users\\test\\Downloads', shown)).toBeTruthy();
        await user.clear(field);
        await user.type(field, link);
        const before = regions();
        expect([...before.values()]).toEqual(expect.arrayContaining(['Cleared 1 item. Press Control Z to undo.', 'Waiting for files', 'Saved to C:\\Users\\test\\Downloads']));
        // Enter on Receive this time, not in the field: it says the same.
        act(() => receiveAction().focus());
        await user.keyboard('{Enter}');
        expect(await screen.findByRole('button', {name: 'Open in browser'})).toBeTruthy();
        const region = announced(before);
        for (const [e, text] of before) {
            if (e !== region) expect(regions().get(e), 'another region kept its words').toBe(text);
        }
    });
});

/**
 * Receive > REQUEST LINK in the app (S1-DSK-06): the events' own effect, the
 * row rules, the Receive tab's description, the close guard and Start over
 * copy, and the next-launch line. Go's side is the mock: a test plays the lane
 * by emitting request:state snapshots.
 */
describe('the request link in the app', () => {
    const GB = 1024 ** 3;
    const LINK = 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f';
    const base = {
        code: '', gen: 1, promptGen: 0, link: LINK, label: 'Acme footage', saveDir: 'D:\\Footage\\Floe requests',
        expiresAt: Date.now() + 3600_000, route: '', suggestClose: false,
    };
    const lane = (state: string, over: Record<string, unknown> = {}) => ({...base, state, ...over});
    const prompt = {files: 12, totalBytes: 38 * GB, folder: 'Floe requests\\Acme footage 2026-09-14 1405', freeBytes: 500 * GB, warnings: [], answerBy: Date.now() + 9 * 60000};

    function withHideIP(hideIP: boolean) {
        wails.go.GetSettings.mockImplementation(async () => ({
            server: '', web: '', hideIP, reportStats: true, noUpdateCheck: false, migrated: true,
        }));
    }
    const push = (s: Record<string, unknown>) => act(() => { wails.emit('request:state', s); });
    const receiveTab = () => screen.getAllByRole('button', {name: 'Receive'})[0];
    const requestButton = () => screen.getByRole('button', {name: 'Request link'});

    it('registers every Go listener and tears down every one, the request events included', async () => {
        const {unmount} = mount();
        await settled();
        expect([...wails.listeners.keys()].sort()).toEqual([
            'close:blocked', 'files:open', 'recv:file-done', 'recv:incoming', 'recv:progress', 'recv:route',
            'request:progress', 'request:state',
            'send:code', 'send:delivered', 'send:done', 'send:error', 'send:progress', 'send:route', 'send:status',
        ]);
        unmount();
        expect([...wails.listeners.keys()]).toEqual([]);
        const ons = wails.calls.filter((c) => c.startsWith('on:'));
        const offs = wails.calls.filter((c) => c.startsWith('off:'));
        expect(offs.length).toBe(ons.length);
    });

    it('the mount effect keeps its 11 listeners', async () => {
        mount();
        await settled();
        // Effects run in declaration order, so the first eleven registrations
        // are the mount effect's, and they are exactly the original eleven;
        // the verification pair and the request pair come after, each from
        // its own effect.
        const ons = wails.calls.filter((c) => c.startsWith('on:')).map((c) => c.slice(3));
        expect(ons.slice(0, 11)).toEqual([
            'send:code', 'send:status', 'send:progress', 'send:done', 'send:error', 'recv:incoming',
            'recv:progress', 'send:route', 'recv:route', 'files:open', 'close:blocked',
        ]);
        expect(ons.slice(11, 13)).toEqual(['recv:file-done', 'send:delivered']);
        expect(ons.indexOf('request:state')).toBeGreaterThan(12);
        expect(wails.go.GetRequestLink).toHaveBeenCalled();
    });

    it('the tab stays while a drop runs and after its result is put away', async () => {
        mount();
        await settled();
        await userEvent.click(receiveTab());
        await waitFor(() => expect(requestButton()).toBeTruthy());
        push(lane('receiving', {gen: 2, route: 'direct'}));

        await userEvent.click(screen.getByRole('button', {name: 'Send'}));
        await userEvent.click(receiveTab());
        expect(requestButton()).toBeTruthy();
        expect(screen.getByText(/RECEIVING/)).toBeTruthy();

        // Once the drop is over and put away the tab is still there: nothing
        // decides it but Make link (H7 S-1), and no probe ran.
        push(lane('done', {gen: 2, result: {files: 1, saved: 1, bytes: 1, verified: 1, renamed: 0, folder: 'D:\\x', names: ['a']}}));
        await userEvent.click(screen.getByRole('button', {name: 'Make another link'}));
        expect(await screen.findByRole('button', {name: 'Make link'})).toBeTruthy();
        expect(requestButton()).toBeTruthy();
        expect(wails.go.RequestLinkSupport).not.toHaveBeenCalled();
    });

    it('CODE and REQUEST LINK use aria-pressed', async () => {
        mount();
        await settled();
        await userEvent.click(receiveTab());
        const code = await screen.findByRole('button', {name: 'Code'});
        expect(code.getAttribute('aria-pressed')).toBe('true');
        expect(requestButton().getAttribute('aria-pressed')).toBe('false');
        await userEvent.click(requestButton());
        expect(screen.getByRole('button', {name: 'Code'}).getAttribute('aria-pressed')).toBe('false');
        expect(requestButton().getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByRole('button', {name: 'Make link'})).toBeTruthy();
    });

    it('the Ready view has no helper line above the form (R4, cut by the owner)', async () => {
        mount();
        await settled();
        await userEvent.click(receiveTab());
        await userEvent.click(requestButton());
        expect(screen.getByRole('button', {name: 'Make link'})).toBeTruthy();
        expect(screen.queryByText(/A link someone can use to send files to this PC/)).toBeNull();
    });

    it('inactive choice labels use zinc-400', async () => {
        mount();
        await settled();
        await userEvent.click(receiveTab());
        const code = await screen.findByRole('button', {name: 'Code'});
        expect(requestButton().className).toContain('text-zinc-400');
        expect(requestButton().className).not.toContain('text-zinc-600');
        expect(code.className).toContain('text-zinc-200');
        await userEvent.click(screen.getByRole('button', {name: 'Send'}));
        const text = screen.getByRole('button', {name: 'Text'});
        expect(text.className).toContain('text-zinc-400');
        expect(text.className).not.toContain('text-zinc-600');
    });

    it('drop state stays out of busy', async () => {
        mount();
        await settled();
        push(lane('receiving', {gen: 2, route: 'direct'}));
        await userEvent.click(receiveTab());
        await userEvent.click(await screen.findByRole('button', {name: 'Code'}));
        // A running drop locks out neither code Receive nor Send.
        const receive = screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full')) as HTMLButtonElement;
        expect(receive.disabled).toBe(false);
        await userEvent.click(screen.getByRole('button', {name: 'Send'}));
        expect(screen.getByRole('button', {name: 'Text'})).toBeTruthy(); // the idle Send view
        // The header reads the drop's route, and the footer the busy line.
        expect(screen.getByText('Direct')).toBeTruthy();
        expect(screen.getByText("Keep this window open until it's done")).toBeTruthy();
    });

    it('Ctrl+Enter does nothing on REQUEST LINK', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        // A code typed on CODE stays in its field behind REQUEST LINK; the
        // shortcut must not reach it from there.
        await user.type(await screen.findByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(requestButton());
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await user.keyboard('{Control>}{Enter}{/Control}');
        expect(wails.go.MakeRequestLink).not.toHaveBeenCalled();
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
        push(lane('deciding', {gen: 2, promptGen: 1, prompt}));
        await act(async () => { await new Promise((r) => setTimeout(r, 1100)); });
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await user.keyboard('{Control>}{Enter}{/Control}');
        expect(wails.go.AnswerRequest).not.toHaveBeenCalled();
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
    });

    it('close guard with an open link shows Keep open and Close (D-170)', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        push(lane('waiting'));
        act(() => { wails.emit('close:blocked'); });
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Close Floe?')).toBeTruthy();
        expect(within(dialog).getByText('Your request link stops working')).toBeTruthy();
        const keep = within(dialog).getByRole('button', {name: 'Keep open'});
        expect(document.activeElement).toBe(keep);
        await user.click(within(dialog).getByRole('button', {name: 'Close'}));
        expect(wails.go.ConfirmClose).toHaveBeenCalledTimes(1);
    });

    it('close guard with a drop receiving shows the receiving sentence', async () => {
        mount();
        await settled();
        push(lane('receiving', {gen: 2, route: 'relay'}));
        act(() => { wails.emit('close:blocked'); });
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText("Closing now stops the transfer before the files finish")).toBeTruthy();
        // The same pair in every case (D-170).
        expect(within(dialog).getByRole('button', {name: 'Keep open'})).toBeTruthy();
        expect(within(dialog).getByRole('button', {name: 'Close'})).toBeTruthy();
        expect(within(dialog).queryByRole('button', {name: /Keep going|Close anyway/})).toBeNull();
    });

    it('close guard with a send and a link adds the link sentence', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        push(lane('waiting'));
        await user.click(screen.getByRole('button', {name: 'Text'}));
        await user.type(screen.getByPlaceholderText('Type or paste text to send'), 'hello');
        await user.click(screen.getByRole('button', {name: /Send text/}));
        act(() => { wails.emit('close:blocked'); });
        const dialog = await screen.findByRole('dialog');
        // Two lines, never one run-on paragraph (D-167: no periods to part them).
        expect(within(dialog).getByText('Closing now stops the transfer and they get nothing')).toBeTruthy();
        expect(within(dialog).getByText('Your request link also stops working').tagName).toBe('P');
        expect(within(dialog).getByRole('button', {name: 'Keep open'})).toBeTruthy();
    });

    it('the Start over dialog says the link stays open', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        push(lane('waiting'));
        await user.click(screen.getByRole('button', {name: 'Text'}));
        await user.type(screen.getByPlaceholderText('Type or paste text to send'), 'an unsent note');
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await user.keyboard('{Control>}r{/Control}');
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Your request link stays open')).toBeTruthy();
        // Start over never touches the lane.
        await user.click(within(dialog).getByRole('button', {name: 'Start over'}));
        expect(wails.go.CloseRequestLink).not.toHaveBeenCalled();
    });

    it('no header marker: the Receive tab is described while a link is open, Send never', async () => {
        // D-135 D1: READY carries an open link, so the header looks the same
        // with no link and with a waiting one. H2 moves to the Receive tab's
        // description, only while a link is open and no drop moves (the chip
        // says that), and never on another tab.
        const user = userEvent.setup();
        mount();
        await settled();
        const send = () => screen.getAllByRole('button', {name: 'Send'})[0];
        expect(receiveTab().getAttribute('aria-describedby')).toBeNull();
        push(lane('waiting'));
        // Still on Send: no marker, and the view did not move.
        expect(screen.queryByRole('button', {name: 'Request link is open'})).toBeNull();
        expect(screen.queryByText(/link open/i)).toBeNull();
        expect(screen.getByRole('button', {name: 'Text'})).toBeTruthy();
        await waitFor(() => expect(receiveTab().getAttribute('aria-describedby')).toBe('floe-receive-link-open'));
        const description = document.getElementById('floe-receive-link-open')!;
        expect(description.textContent).toBe('Request link is open');
        expect(description.hidden).toBe(true);
        expect(receiveTab().textContent).toBe('Receive');
        expect(send().getAttribute('aria-describedby')).toBeNull();
        expect(screen.getByRole('button', {name: 'History'}).getAttribute('aria-describedby')).toBeNull();
        // Entering Receive opens REQUEST LINK while the link is live.
        await user.click(receiveTab());
        expect(await screen.findByRole('button', {name: 'Close link'})).toBeTruthy();
        expect(receiveTab().getAttribute('aria-describedby')).toBe('floe-receive-link-open');
        // A drop moving: the chip says it, so no description.
        push(lane('receiving', {gen: 2, route: 'direct'}));
        expect(receiveTab().getAttribute('aria-describedby')).toBeNull();
        // The link gone: no description either.
        push(lane('ended', {gen: 3, code: 'closed'}));
        expect(receiveTab().getAttribute('aria-describedby')).toBeNull();
        expect(send().getAttribute('aria-describedby')).toBeNull();
    });

    // The transfer-audit skill's desktop reader (desktop.mjs readText and
    // RE.pill) keeps the innermost p, span, code, h2 or div whose whole trimmed
    // text is one status word; every desktop cell samples the chip that way.
    const PILL = /^(Ready|Active|Direct|Relay)$/i;
    function pillReads(): string[] {
        const hit = [...document.querySelectorAll('p, span, code, h2, div')].filter((e) => PILL.test((e.textContent || '').trim()));
        return hit.filter((e) => !hit.some((o) => o !== e && e.contains(o))).map((e) => (e.textContent || '').trim());
    }
    const TIP2 = 'Hide my IP limits transfers to 2 GB';
    const pause = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

    it('the chip word keeps an element of its own, with Hide my IP off and on', async () => {
        for (const hideIP of [false, true]) {
            withHideIP(hideIP);
            const {unmount} = mount();
            await settled();
            const word = await screen.findByText('Ready');
            await waitFor(() => expect(!!word.nextElementSibling).toBe(hideIP));
            expect(pillReads(), `hideIP ${hideIP}`).toEqual(['Ready']);
            expect(word.children.length).toBe(0);
            if (hideIP) {
                // The screen-reader twin is the word's sibling, never inside it.
                const twin = word.nextElementSibling!;
                expect(twin.textContent).toBe(`, ${TIP2}`);
                expect(twin.className.split(' ')).toContain('sr-only');
                expect(word.contains(twin)).toBe(false);
                expect(word.parentElement!.querySelector('.bg-amber-500')).toBeTruthy();
            } else {
                expect(word.parentElement!.querySelector('.bg-green-500')).toBeTruthy();
            }
            unmount();
        }
    });

    it('the amber READY explains itself on hover; with Hide my IP off READY shows nothing', async () => {
        const user = userEvent.setup();
        withHideIP(true);
        const amber = mount();
        await settled();
        const word = await screen.findByText('Ready');
        await waitFor(() => expect(word.nextElementSibling).toBeTruthy());
        await user.hover(word);
        expect((await screen.findByRole('tooltip')).textContent).toBe(TIP2);
        await user.unhover(word);
        amber.unmount();

        withHideIP(false);
        mount();
        await settled();
        await pause(400);
        await user.hover(screen.getByText('Ready'));
        await pause(600);
        expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('hovering DIRECT or RELAY shows nothing, and the moving chip has no twin', async () => {
        // D-135 D2: "Direct peer connection" and the relay lines are gone.
        withHideIP(true);
        const user = userEvent.setup();
        mount();
        await settled();
        await waitFor(() => expect(screen.getByText('Ready').nextElementSibling).toBeTruthy());
        for (const [route, name, seq] of [['direct', 'Direct', 1], ['relay', 'Relay', 2]] as const) {
            push(lane('receiving', {gen: 2, seq, route}));
            const word = await screen.findByText(name);
            expect(word.nextElementSibling, name).toBeNull();
            expect(pillReads(), name).toEqual([name]);
            await pause(400);
            await user.hover(word);
            await pause(600);
            expect(screen.queryByRole('tooltip'), name).toBeNull();
            await user.unhover(word);
        }
    });

    // Auto-accept (D-173, H4): the header says what the app will do by itself
    // while such a link is open and nothing moves; moving words win.
    it('the chip reads AUTO-ACCEPT only while an automatic link is open and nothing moves', async () => {
        mount();
        await settled();
        expect(await screen.findByText('Ready')).toBeTruthy();
        push(lane('waiting', {gen: 2, seq: 1, autoAccept: true}));
        const word = await screen.findByText('Auto-accept');
        // One word in its own element, drawn in the chip's uppercase.
        expect(word.children.length).toBe(0);
        expect(word.parentElement!.className.split(' ')).toContain('uppercase');
        expect(word.parentElement!.querySelector('.bg-green-500')).toBeTruthy();
        push(lane('connecting', {gen: 2, seq: 2, autoAccept: true}));
        expect(screen.getByText('Auto-accept')).toBeTruthy();
        // A drop that did not qualify asks under READY, not under AUTO-ACCEPT
        // (review R2 F2), and the link reads AUTO-ACCEPT again once it waits.
        push(lane('deciding', {gen: 2, seq: 3, autoAccept: true}));
        expect(await screen.findByText('Ready')).toBeTruthy();
        expect(screen.queryByText('Auto-accept')).toBeNull();
        push(lane('declined', {gen: 2, seq: 4, autoAccept: true}));
        expect(await screen.findByText('Ready')).toBeTruthy();
        push(lane('waiting', {gen: 2, seq: 5, autoAccept: true}));
        expect(await screen.findByText('Auto-accept')).toBeTruthy();
        push(lane('receiving', {gen: 2, seq: 6, autoAccept: true, route: 'direct'}));
        expect(await screen.findByText('Direct')).toBeTruthy();
        expect(screen.queryByText('Auto-accept')).toBeNull();
        push(lane('receiving', {gen: 2, seq: 7, autoAccept: true, route: 'relay'}));
        expect(await screen.findByText('Relay')).toBeTruthy();
        push(lane('done', {gen: 2, seq: 8, autoAccept: true, result: {files: 1, saved: 1, bytes: 1, verified: 1, renamed: 0, folder: 'D:\\x', names: ['a'], autoAccepted: true}}));
        expect(await screen.findByText('Ready')).toBeTruthy();
        expect(screen.queryByText('Auto-accept')).toBeNull();
        // A link made with the switch off reads READY, as before.
        push(lane('waiting', {gen: 3, seq: 1}));
        await waitFor(() => expect(screen.getByText('Ready')).toBeTruthy());
        expect(screen.queryByText('Auto-accept')).toBeNull();
    });

    it('the automatic chip is amber with Hide my IP on, like READY', async () => {
        withHideIP(true);
        mount();
        await settled();
        await waitFor(() => expect(screen.getByText('Ready').nextElementSibling).toBeTruthy());
        push(lane('waiting', {gen: 2, seq: 1, autoAccept: true}));
        const word = await screen.findByText('Auto-accept');
        expect(word.parentElement!.querySelector('.bg-amber-500')).toBeTruthy();
    });

    it('an automatic drop raises no notice and no announcement: it goes from connecting to receiving', async () => {
        mount();
        await settled();
        push(lane('waiting', {gen: 2, seq: 1, autoAccept: true}));
        push(lane('connecting', {gen: 2, seq: 2, autoAccept: true}));
        push(lane('receiving', {gen: 2, seq: 3, autoAccept: true, route: 'direct', result: {files: 12, saved: 0, bytes: 0, verified: 0, renamed: 0, folder: 'D:\\Footage\\Floe requests\\Acme footage 2026-09-14 1405', names: [], autoAccepted: true}}));
        await screen.findByText('Direct');
        expect(screen.queryByRole('group', {name: 'Someone wants to send you files'})).toBeNull();
        const spans = [...document.querySelectorAll('span.sr-only[role="status"]')].map((s) => s.textContent);
        expect(spans).not.toContain('Request link: someone wants to send you files.');
        expect(wails.go.AnswerRequest).not.toHaveBeenCalled();
    });

    it('Make link passes true only while the Auto-accept switch is on', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        await user.click(requestButton());
        await user.click(screen.getByRole('checkbox', {name: 'Auto-accept'}));
        expect(screen.getByText('Anyone with this link can send you files without asking')).toBeTruthy();
        await user.click(screen.getByRole('button', {name: 'Make link'}));
        expect(wails.go.MakeRequestLink).toHaveBeenLastCalledWith('', '', '24h', true);
    });

    it('a prompt raises the notice elsewhere, announces once, and Review opens it', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        push(lane('deciding', {gen: 2, promptGen: 1, prompt}));
        const notice = await screen.findByRole('group', {name: 'Someone wants to send you files'});
        const spans = [...document.querySelectorAll('span.sr-only[role="status"]')].map((s) => s.textContent);
        expect(spans).toContain('Request link: someone wants to send you files.');
        expect(wails.go.AnswerRequest).not.toHaveBeenCalled();
        await user.click(within(notice).getByRole('button', {name: 'Review'}));
        await waitFor(() => expect(document.activeElement?.id).toBe('floe-request-prompt-heading'));
        expect(screen.getByText('ACME FOOTAGE WANTS TO SEND YOU FILES')).toBeTruthy();
    });

    it('Review brings the whole Accept row into view, then focuses the heading without scrolling again', async () => {
        // jsdom has no scrollIntoView; record who is asked to scroll, and how.
        const proto = HTMLElement.prototype as unknown as {scrollIntoView?: (arg?: unknown) => void};
        const had = proto.scrollIntoView;
        const scrolled: Array<{id: string; arg: unknown}> = [];
        proto.scrollIntoView = function (this: HTMLElement, arg?: unknown) { scrolled.push({id: this.id, arg}); };
        const focus = vi.spyOn(HTMLElement.prototype, 'focus');
        try {
            const user = userEvent.setup();
            mount();
            await settled();
            push(lane('deciding', {gen: 2, promptGen: 1, prompt}));
            const notice = await screen.findByRole('group', {name: 'Someone wants to send you files'});
            await user.click(within(notice).getByRole('button', {name: 'Review'}));
            await waitFor(() => expect(document.activeElement?.id).toBe('floe-request-prompt-heading'));
            expect(scrolled).toEqual([{id: 'floe-request-prompt-actions', arg: {block: 'nearest'}}]);
            const heading = document.getElementById('floe-request-prompt-heading');
            const calls = focus.mock.calls.filter((_, i) => focus.mock.contexts[i] === heading);
            expect(calls).toEqual([[{preventScroll: true}]]);
        } finally {
            proto.scrollIntoView = had;
        }
    });

    it('the card keeps its top when a request mounts on REQUEST LINK', async () => {
        // Spec 06 5.5 and VR3-D03: Close link does not move when a request
        // mounts; D-136: the card's top is one anchored spot for the whole
        // REQUEST LINK view, 103 px at 1000 x 640. jsdom has no layout, so
        // <main>'s height is mocked (the window less the 36 px title bar) and
        // the box gets its py-8 padding inline: room 540 px, margin 35 px.
        let mainHeight = 604;
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
            return this.tagName === 'MAIN' ? mainHeight : 0;
        });
        const user = userEvent.setup();
        mount();
        await settled();
        const card = () => document.querySelector<HTMLElement>('main .m-auto')!;
        card().parentElement!.style.padding = '32px';

        // A link open behind the Send view anchors nothing there.
        push(lane('waiting', {seq: 1}));
        expect(card().style.marginTop).toBe('');
        // Entering Receive opens REQUEST LINK while the link is live (the header
        // has no marker to click since D-135).
        await user.click(receiveTab());
        expect(await screen.findByRole('button', {name: 'Close link'})).toBeTruthy();
        expect(card().style.marginTop).toBe('35px');
        expect(card().style.marginBottom).toBe('auto');

        // Every state of the view keeps the same top: the prompt that would
        // have re-centered the card 65 px higher, declined, waiting again, a
        // drop moving, and its result.
        const states: Array<[string, Record<string, unknown>]> = [
            ['deciding', {seq: 2, promptGen: 1, prompt}], ['declined', {seq: 3, promptGen: 1}], ['waiting', {seq: 4}],
            ['receiving', {seq: 5, route: 'direct'}],
            ['done', {seq: 6, result: {files: 1, saved: 1, bytes: 1, verified: 1, renamed: 0, folder: 'D:\\x', names: ['a']}}],
        ];
        for (const [state, over] of states) {
            push(lane(state, over));
            expect(card().style.marginTop, state).toBe('35px');
        }
        // The Ready form after Make another link, too.
        await user.click(screen.getByRole('button', {name: 'Make another link'}));
        expect(await screen.findByRole('button', {name: 'Make link'})).toBeTruthy();
        expect(card().style.marginTop).toBe('35px');

        // A resize recomputes: 1140 x 720 puts the card's top at 143 px.
        mainHeight = 684;
        act(() => { window.dispatchEvent(new Event('resize')); });
        expect(card().style.marginTop).toBe('75px');

        // Another tab centers as before; coming back anchors again.
        await user.click(screen.getAllByRole('button', {name: 'Send'})[0]);
        expect(card().style.marginTop).toBe('');
        expect(card().style.marginBottom).toBe('');
        expect(card().className).toContain('m-auto');
        await user.click(receiveTab());
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        expect(card().style.marginTop).toBe('75px');
    });

    it('<main> keeps its scrollbar gutter, so a prompt that makes it scroll never moves the card sideways (FU-38)', async () => {
        // WebView2 draws the 6 px custom scrollbar inside <main> once a prompt
        // makes it scroll, and the centered box moved 3 px left (FU-04). A
        // stable gutter is the same 6 px, reserved whether it scrolls or not,
        // and on both edges, so the card stays centered where it always sat;
        // on the inline end alone it would sit 3 px left for good (FU-38
        // review F1). Inline axis only: clientHeight, and so the anchored top
        // above, is untouched. jsdom has no layout, so the class is what is
        // checked here; the pixels are cell-08's nothing-moved and
        // card-centered checks (--scrollbars).
        mount();
        await settled();
        const main = document.querySelectorAll('main');
        expect(main).toHaveLength(1);
        expect(main[0].className.split(' ')).toContain('[scrollbar-gutter:stable_both-edges]');
    });

    it('after Floe closed with a link open, Receive opens on REQUEST LINK at Make link, with no ended line (D-170)', async () => {
        localStorage.setItem('floe:requestLinkOpenUntil', String(Date.now() + 3600_000));
        const first = mount();
        await settled();
        await userEvent.click(receiveTab());
        expect(await screen.findByRole('button', {name: 'Make link'})).toBeTruthy();
        expect(screen.queryByText(/Link ended|Floe closed|Link closed/)).toBeNull();
        expect(screen.queryByRole('button', {name: 'Make another link'})).toBeNull();
        expect(localStorage.getItem('floe:requestLinkOpenUntil')).toBeNull();
        first.unmount();

        // The next launch has nothing to say: Receive opens on CODE.
        mount();
        await settled();
        await userEvent.click(receiveTab());
        expect(await screen.findByPlaceholderText('amber-otter-cloud')).toBeTruthy();
        expect(screen.queryByRole('button', {name: 'Make link'})).toBeNull();
    });

    it('keeps only the end time, never the link, and clears it when the link ends', async () => {
        mount();
        await settled();
        push(lane('waiting'));
        await waitFor(() => expect(localStorage.getItem('floe:requestLinkOpenUntil')).toBe(String(base.expiresAt)));
        for (let i = 0; i < localStorage.length; i++) {
            const v = localStorage.getItem(localStorage.key(i)!) || '';
            expect(v).not.toContain('Xk3p9Q0aB1c');
            expect(v).not.toContain('6f1c2b9e');
        }
        push(lane('ended', {code: 'closed'}));
        await waitFor(() => expect(localStorage.getItem('floe:requestLinkOpenUntil')).toBeNull());
    });

    it('Make link passes the remembered folder and shows the stub refusal as fixed copy', async () => {
        localStorage.setItem('floe:requestSaveDir', 'D:\\Footage\\Floe requests');
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        await user.click(requestButton());
        await user.type(screen.getByLabelText('Label'), 'Acme footage');
        await user.click(screen.getByRole('button', {name: 'Make link'}));
        expect(wails.go.MakeRequestLink).toHaveBeenCalledWith('Acme footage', 'D:\\Footage\\Floe requests', '24h', false);
        // The stub refuses (FT-03): the disabled sentence, never a link.
        expect(await screen.findByText('Request links are off on this server')).toBeTruthy();
        expect(screen.queryByRole('button', {name: 'Copy link'})).toBeNull();
    });

    // Label and Link ends stay as the person left them, whichever way the form
    // left the screen, until a link is made or Start over. Save to is remembered
    // through all of it, and Auto-accept is off on every new form.
    const press = async (...names: string[]) => {
        for (const name of names) await userEvent.click(screen.getAllByRole('button', {name})[0]);
    };
    const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
    const autoAccept = () => screen.getByRole('checkbox', {name: 'Auto-accept'}) as HTMLInputElement;
    const form = () => ['Label', 'Save to', 'Link ends'].map((name) => field(name).value);
    // The same for a form that has just come on screen: Auto-accept is off on it.
    const newForm = () => {
        expect(autoAccept().checked, 'Auto-accept').toBe(false);
        return form();
    };
    const FILLED = ['Acme footage', 'D:\\Drops', '7d'];
    const FRESH = ['', 'D:\\Drops', '24h'];
    // Opens the form and fills it in, Label last, so that the form can go with
    // the caret still in it. Make link is answered as Go answers it: "making" at
    // once, and what became of the link later, as events.
    async function fillForm() {
        localStorage.setItem('floe:requestSaveDir', 'D:\\Drops');
        wails.go.MakeRequestLink.mockImplementation(async () => lane('making', {link: ''}));
        const app = mount();
        await settled();
        await press('Receive', 'Request link');
        await userEvent.click(autoAccept());
        await userEvent.selectOptions(field('Link ends'), '7d');
        await userEvent.type(field('Label'), 'Acme footage');
        expect(form()).toEqual(FILLED);
        return app;
    }

    it.each<[string, () => unknown, string[]]>([
        ['Settings', () => userEvent.keyboard('{Control>},{/Control}'), ['Back']],
        ['Reset all settings', () => press('Settings', 'Reset', 'Reset all settings'), ['Back']],
        ['Send', () => press('Send'), ['Receive', 'Request link']],
        ['Code', () => press('Code'), ['Request link']],
        ['History', () => press('History'), ['History', 'Request link']],
        ['files opened with Floe', () => act(() => wails.emit('files:open', ['D:\\a.mov'])), ['Receive', 'Request link']],
    ])('Label and Link ends outlive %s, and Make link uses them', async (_what, leave, back) => {
        await fillForm();
        await leave();
        // The last step brings the form back, and no earlier one: Receive opens on Code.
        for (const step of back) {
            expect(screen.queryByRole('button', {name: 'Make link'})).toBeNull();
            await press(step);
        }
        expect(newForm()).toEqual(FILLED);
        await press('Make link');
        expect(wails.go.MakeRequestLink).toHaveBeenCalledWith('Acme footage', 'D:\\Drops', '7d', false);
    });

    it('Label and Link ends outlive an error, also one behind Settings, and the edit that clears it', async () => {
        await fillForm();
        await press('Make link');
        push(lane('error', {link: '', code: 'disabled'}));
        // The form never left the screen, so Auto-accept is still on.
        expect(autoAccept().checked, 'Auto-accept').toBe(true);
        expect(form()).toEqual(FILLED);
        await press('Make link', 'Settings');
        push(lane('error', {gen: 2, link: '', code: 'disabled'}));
        await press('Back', 'Settings', 'Back');
        expect(newForm()).toEqual(FILLED);
        expect(screen.getByRole('alert')).toBeTruthy();
        // In the middle, where a field that is filled in late loses the caret.
        await userEvent.type(field('Label'), ' 2', {initialSelectionStart: 4, initialSelectionEnd: 4});
        expect(screen.queryByRole('alert')).toBeNull();
        expect(form()).toEqual(['Acme 2 footage', 'D:\\Drops', '7d']);
    });

    // An error that ends an open link shows the form at once, with no Make
    // another link to press.
    it.each<[string, string[], string, string, string[]]>([
        ['had a drop stop partway', [], 'stopped', 'disk-full', ['Make another link']],
        ['was made and took a drop behind Settings', ['Settings'], 'done', '', ['Back', 'Make another link']],
        ['ended in an error', [], 'error', 'disabled', []],
        ['was made and ended in an error behind Send', ['Send'], 'error', 'disabled', ['Receive']],
    ])('a link that %s leaves a fresh form', async (_what, leave, state, code, back) => {
        await fillForm();
        await press('Make link', ...leave);
        push(lane('waiting'));
        push(lane(state, {link: '', code}));
        await press(...back);
        expect(newForm()).toEqual(FRESH);
    });

    it('the form after a link keeps Label and Link ends too', async () => {
        await fillForm();
        await press('Make link');
        push(lane('waiting'));
        push(lane('ended', {link: '', code: 'expired'}));
        await press('Make another link');
        await userEvent.selectOptions(field('Link ends'), '3d');
        // Go can send the end of that link a second time.
        push(lane('ended', {link: '', code: 'expired'}));
        await press('Settings', 'Back');
        expect(newForm()).toEqual(['', 'D:\\Drops', '3d']);
    });

    it.each<[string, string[], string[]]>([
        ['the form', [], []],
        ['Send', ['Send'], ['Receive', 'Request link']],
    ])('Start over on %s empties Label and Link ends', async (_where, leave, back) => {
        await fillForm();
        await press(...leave, 'Start over', ...back);
        expect(form()).toEqual(FRESH);
    });

    it('Start over that asks first keeps Label and Link ends on Keep going, and empties them on Start over', async () => {
        await fillForm();
        await press('Send', 'Text');
        await userEvent.type(screen.getByPlaceholderText('Type or paste text to send'), 'a note');
        await press('Receive', 'Request link', 'Start over', 'Keep going');
        expect(form()).toEqual(FILLED);
        await press('Start over');
        await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', {name: 'Start over'}));
        expect(form()).toEqual(FRESH);
    });

    // Start over makes it a fresh form, so Auto-accept goes off and an error
    // under Make link goes away. Both were left behind.
    const AUTO_LINE = 'Anyone with this link can send you files without asking';
    const OFF_LINE = 'Request links are off on this server';
    const redLine = () => screen.queryByRole('alert')?.textContent ?? '';

    it('Start over on the form turns Auto-accept off, also when nothing else was filled in', async () => {
        await fillForm();
        await press('Start over');
        expect(newForm()).toEqual(FRESH);
        await userEvent.click(autoAccept());
        expect(screen.getByText(AUTO_LINE)).toBeTruthy();
        await press('Start over');
        expect(newForm()).toEqual(FRESH);
        expect(screen.queryByText(AUTO_LINE)).toBeNull();
        await press('Make link');
        expect(wails.go.MakeRequestLink).toHaveBeenCalledWith('', 'D:\\Drops', '24h', false);
    });

    it('Ctrl+R on the Auto-accept check turns it off and leaves the keyboard on it', async () => {
        await fillForm();
        act(() => autoAccept().focus());
        await userEvent.keyboard('{Control>}r{/Control}');
        expect(newForm()).toEqual(FRESH);
        // A few animation frames, so a focus move that was scheduled has run.
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        expect(document.activeElement).toBe(autoAccept());
    });

    it('Start over that asks first leaves Auto-accept and the error on Keep going, and takes both away on Start over', async () => {
        await fillForm();
        await press('Send', 'Text');
        await userEvent.type(screen.getByPlaceholderText('Type or paste text to send'), 'a note');
        await press('Receive', 'Request link');
        await userEvent.click(autoAccept());
        await press('Make link');
        push(lane('error', {link: '', code: 'disabled'}));
        await press('Start over', 'Keep going');
        expect(autoAccept().checked, 'Auto-accept after Keep going').toBe(true);
        expect(redLine()).toBe(OFF_LINE);
        await press('Start over');
        await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', {name: 'Start over'}));
        expect(newForm()).toEqual(FRESH);
        expect(redLine()).toBe('');
    });

    it('Start over on the form takes the error under Make link away', async () => {
        await fillForm();
        await press('Make link');
        push(lane('error', {link: '', code: 'disabled'}));
        expect(redLine()).toBe(OFF_LINE);
        await press('Start over');
        expect(redLine()).toBe('');
        expect(newForm()).toEqual(FRESH);
    });

    // An error that ends a link while something else is on the screen.
    it.each<[string, string[]]>([
        ['Send', ['Receive']],
        ['Code', ['Request link']],
        ['Settings', []],
    ])('Start over on %s keeps an error the form has not shown yet', async (where, back) => {
        await fillForm();
        await press('Make link', where);
        push(lane('waiting'));
        push(lane('error', {link: '', code: 'disabled'}));
        await press('Start over', ...back);
        expect(newForm()).toEqual(FRESH);
        expect(redLine()).toBe(OFF_LINE);
    });

    it('editing Label and Link ends leaves Auto-accept on, also the edit that takes an error away', async () => {
        await fillForm();
        await press('Make link');
        push(lane('error', {link: '', code: 'disabled'}));
        await userEvent.clear(field('Label'));
        await userEvent.selectOptions(field('Link ends'), '24h');
        // The two fields are as on a fresh form, but nobody started over.
        expect(form()).toEqual(FRESH);
        expect(redLine()).toBe('');
        expect(autoAccept().checked, 'Auto-accept').toBe(true);
    });

    it('Start over leaves a finished drop on the card', async () => {
        await fillForm();
        await press('Make link');
        push(lane('waiting'));
        push(lane('done', {link: '', result: {files: 1, saved: 1, bytes: 4, verified: 1, renamed: 0, folder: 'D:\\Drops\\Acme footage 2026-12-25 1405', names: ['a.mov']}}));
        const done = screen.getByRole('button', {name: 'Show in folder'});
        await press('Start over');
        expect(screen.getByRole('button', {name: 'Show in folder'})).toBe(done);
        expect(screen.queryByRole('button', {name: 'Make link'})).toBeNull();
    });

    it('the next launch starts with a fresh form, and no storage holds the label', async () => {
        const app = await fillForm();
        await press('Settings');
        expect(JSON.stringify([{...localStorage}, {...sessionStorage}])).not.toContain('Acme footage');
        app.unmount();
        mount();
        await settled();
        await press('Receive', 'Request link');
        expect(newForm()).toEqual(FRESH);
    });
});

describe('visitor names in the app', () => {
    const HOSTILE = ['<img src=x onerror=alert(1)>', '$(calc)', ']]><', '\u202Eevil.exe'];

    it('a hostile name is never passed to any Wails call', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        const base = {code: '', gen: 2, promptGen: 1, link: 'http://localhost:3000/r/Xk3p9Q0aB1c#x', label: 'Acme footage', saveDir: 'D:\\x', expiresAt: Date.now() + 3600_000, route: 'direct', suggestClose: false};
        let gen = base.gen;
        for (const name of HOSTILE) {
            gen += 1; // each drop is a new link, so a new lane generation
            act(() => {
                wails.emit('request:state', {...base, gen, state: 'receiving'});
                wails.emit('request:progress', {fileName: name, fileIndex: 1, fileCount: 2, fileBytes: 1, fileSize: 2, totalBytes: 1, grandTotal: 4, savedName: name});
            });
            expect(await screen.findByText(name, {exact: true})).toBeTruthy();
            expect(document.querySelector('img')).toBeNull();
            await user.click(screen.getByRole('button', {name: 'Cancel drop'}));
            act(() => {
                wails.emit('request:state', {...base, gen, state: 'done', result: {files: 2, saved: 2, bytes: 4, verified: 2, renamed: 1, folder: 'D:\\x\\Acme footage 2026-09-14 1405', names: [name, name]}});
            });
            await user.click(screen.getByRole('button', {name: 'Show in folder'}));
            await user.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Show in folder'}));
            await user.click(screen.getByRole('button', {name: 'Make another link'}));
        }
        // Every binding call and every runtime call the app made, arguments
        // included: none carries a visitor's file name.
        const runtime = (window as unknown as {runtime: Record<string, unknown>}).runtime;
        const recorded = JSON.stringify([
            wails.calls,
            ...Object.values(wails.go).map((f) => f.mock.calls),
            ...Object.values(runtime).filter((f) => typeof f === 'function' && 'mock' in (f as object)).map((f) => (f as ReturnType<typeof vi.fn>).mock.calls),
        ]);
        expect(wails.go.OpenFolder).toHaveBeenCalledWith('D:\\x\\Acme footage 2026-09-14 1405');
        for (const name of HOSTILE) expect(recorded.includes(JSON.stringify(name).slice(1, -1)), name).toBe(false);
    });
});

describe('request progress per drop (F2-03)', () => {
    it('the next drop never shows the previous drop\'s name, count or percent', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        const base = {code: '', promptGen: 1, link: 'http://localhost:3000/r/Xk3p9Q0aB1c#x', label: 'Acme', saveDir: 'D:\\x', expiresAt: Date.now() + 3600_000, route: 'direct', suggestClose: false};
        // One drop on the link of lane generation 3, its last progress event
        // naming the twelfth of twelve files.
        act(() => {
            wails.emit('request:state', {...base, gen: 3, seq: 1, state: 'receiving'});
            wails.emit('request:progress', {fileName: 'visitor-A-contract.pdf', fileIndex: 12, fileCount: 12, fileBytes: 9, fileSize: 9, totalBytes: 900, grandTotal: 900, savedName: 'visitor-A-contract.pdf'});
        });
        expect(await screen.findByText('visitor-A-contract.pdf', {exact: true})).toBeTruthy();
        act(() => {
            wails.emit('request:state', {...base, gen: 3, seq: 2, state: 'done', result: {files: 12, saved: 12, bytes: 900, verified: 12, renamed: 0, folder: 'D:\\x\\Acme 2026-09-14 1405', names: []}});
        });
        await user.click(screen.getByRole('button', {name: 'Make another link'}));
        // The next link (generation 5), its drop accepted and receiving before
        // its own first progress event: a drop of empty files never sends one.
        act(() => {
            wails.emit('request:state', {...base, gen: 5, seq: 9, state: 'receiving'});
        });
        expect(await screen.findByText(/^RECEIVING /)).toBeTruthy();
        expect(screen.queryByText('visitor-A-contract.pdf', {exact: true})).toBeNull();
        expect(screen.queryByText(/^RECEIVING 12 OF 12/)).toBeNull();
        expect(screen.queryByText('100%')).toBeNull();
        // Its own progress still shows.
        act(() => {
            wails.emit('request:progress', {fileName: 'visitor-B.txt', fileIndex: 1, fileCount: 2, fileBytes: 1, fileSize: 2, totalBytes: 1, grandTotal: 4, savedName: 'visitor-B.txt'});
        });
        expect(await screen.findByText('visitor-B.txt', {exact: true})).toBeTruthy();
        expect(screen.getByText(/^RECEIVING 1 OF 2/)).toBeTruthy();
    });
});

describe('request drops in History', () => {
    it('a terminal request snapshot appends exactly one history row', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        const base = {
            code: '', gen: 3, promptGen: 1, link: 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f',
            label: 'Acme footage', saveDir: 'D:\\x', expiresAt: Date.now() + 3600_000, route: 'direct', suggestClose: false,
        };
        const done = {...base, state: 'done', result: {files: 3, saved: 3, bytes: 3072, verified: 3, renamed: 0, folder: 'D:\\x\\Acme footage 2026-09-14 1405', names: ['a', 'b', 'c']}};
        act(() => { wails.emit('request:state', {...base, state: 'receiving'}); });
        act(() => { wails.emit('request:state', done); });
        // Re-emitted, and pulled again: still one row.
        act(() => { wails.emit('request:state', done); });
        act(() => { wails.emit('request:state', {...done}); });

        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(1));
        const stored = localStorage.getItem('floe:history') || '';
        expect(JSON.parse(stored)[0]).toMatchObject({kind: 'recv', via: 'request', label: 'Acme footage', count: 3, dir: 'D:\\x\\Acme footage 2026-09-14 1405'});
        expect(stored).not.toContain('Xk3p9Q0aB1c');
        expect(stored).not.toContain('6f1c2b9e');

        // A stop with nothing saved adds no row; the next drop's result (its
        // own exclusive subfolder) does.
        act(() => { wails.emit('request:state', {...base, gen: 4, state: 'stopped', code: 'relay-cap', result: {...done.result, saved: 0}}); });
        act(() => { wails.emit('request:state', {...base, gen: 5, state: 'stopped', code: 'disk-full', result: {...done.result, saved: 2, folder: 'D:\\x\\Acme footage 2026-09-14 1510'}}); });
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(2));
        expect(JSON.parse(localStorage.getItem('floe:history') || '[]')[0]).toMatchObject({stopped: 'disk-full', count: 2, offered: 3});

        await user.click(screen.getByRole('button', {name: 'History'}));
        expect(screen.getAllByText('Acme footage')).toHaveLength(2);

        // The once-per-generation guard on its own: a result with no folder
        // (nothing for the folder check to match) re-emitted twice still adds
        // one row.
        const bare = {...base, gen: 6, state: 'done', label: 'No folder', result: {...done.result, folder: ''}};
        act(() => { wails.emit('request:state', bare); });
        act(() => { wails.emit('request:state', {...bare}); });
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(3));
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(3);
    });
});

describe('reset leaves request links alone (S-17)', () => {
    // There is no request-links setting any more, so Reset has nothing of it to
    // put back: the only writes are the two Settings setters, and a live link
    // is neither closed nor stranded.
    it('reset leaves request links alone, with or without a live link', async () => {
        const user = userEvent.setup();
        for (const live of [false, true]) {
            for (const fn of Object.values(wails.go)) fn.mockClear();
            const {unmount} = mount();
            await settled();
            if (live) {
                act(() => {
                    wails.emit('request:state', {
                        state: 'waiting', code: '', gen: 2, promptGen: 0, link: 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f',
                        label: 'Acme footage', saveDir: 'D:\\x', expiresAt: Date.now() + 3600_000, route: '', suggestClose: false,
                    });
                });
            }

            await user.click(screen.getByRole('button', {name: 'Settings'}));
            await user.click(screen.getByRole('button', {name: 'Reset'}));
            await user.click(within(await screen.findByRole('dialog')).getByRole('button', {name: 'Reset all settings'}));

            await waitFor(() => expect(wails.go.SetSettings).toHaveBeenCalledWith('', '', false, true), {timeout: 2000});
            expect(wails.go.SetCheckUpdates).toHaveBeenCalledWith(true);
            expect(wails.go.SetToasts).toHaveBeenCalledWith(true);
            expect(wails.go.SetToastSound).toHaveBeenCalledWith(true);
            const settingsSetters = ['SetSettings', 'SetCheckUpdates', 'SetToasts', 'SetToastSound'];
            for (const [name, fn] of Object.entries(wails.go)) {
                if (name.startsWith('Set') && !settingsSetters.includes(name)) expect(fn, `live ${live}: ${name}`).not.toHaveBeenCalled();
            }
            expect(wails.go.CloseRequestLink).not.toHaveBeenCalled();
            expect(wails.listeners.has('request:state')).toBe(true);
            if (live) {
                // Still reachable to close: entering Receive opens REQUEST LINK.
                await user.click(screen.getByRole('button', {name: 'Back'}));
                await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
                expect(await screen.findByRole('button', {name: 'Close link'})).toBeTruthy();
            }
            unmount();
        }
    });
});

describe('snapshot order (D-115)', () => {
    it('a deciding reply that arrives after a receiving event never brings the prompt back', async () => {
        let reply!: (s: unknown) => void;
        wails.go.AnswerRequest.mockImplementation(() => new Promise((r) => { reply = r; }));
        const user = userEvent.setup();
        mount();
        await settled();
        const base = {
            code: '', gen: 2, promptGen: 1, link: 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f',
            label: 'Acme footage', saveDir: 'D:\\x', expiresAt: Date.now() + 3600_000, route: '', suggestClose: false,
        };
        const prompt = {files: 2, totalBytes: 2048, folder: 'Floe requests\\Acme footage 2026-09-14 1405', freeBytes: 1 << 30, warnings: [], answerBy: Date.now() + 9 * 60000};
        act(() => { wails.emit('request:state', {...base, seq: 3, state: 'deciding', prompt}); });
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        const accept = await screen.findByRole('button', {name: 'Accept'});
        await act(async () => { await new Promise((r) => setTimeout(r, 1100)); });
        await user.click(accept);
        expect(wails.go.AnswerRequest).toHaveBeenCalledWith(1, 'accept');

        // The lane emits receiving before the answer's own reply lands...
        act(() => { wails.emit('request:state', {...base, seq: 5, state: 'receiving', route: 'direct'}); });
        expect(await screen.findByRole('button', {name: 'Cancel drop'})).toBeTruthy();
        // ...and the reply, stamped before it, says deciding.
        await act(async () => { reply({...base, seq: 4, state: 'deciding', prompt}); await Promise.resolve(); });

        expect(screen.queryByRole('button', {name: 'Accept'})).toBeNull();
        expect(screen.getByRole('button', {name: 'Cancel drop'})).toBeTruthy();
        expect(screen.queryByRole('group', {name: 'Someone wants to send you files'})).toBeNull();
    });
});

describe('a webview reload', () => {
    it('does not add a finished drop to History a second time', async () => {
        // The page reloaded while the lane still holds a done drop: its row is
        // already in the store, and the pulled snapshot must not add another.
        const folder = 'D:\\x\\Acme footage 2026-09-14 1405';
        localStorage.setItem('floe:history', JSON.stringify([
            {kind: 'recv', names: ['a', 'b'], count: 2, dir: folder, at: 1_700_000_000_000, bytes: 2048, via: 'request', label: 'Acme footage', verified: 2, renamed: 0, offered: 2},
        ]));
        const done = {
            state: 'done', code: '', gen: 3, seq: 9, promptGen: 1, link: '', label: 'Acme footage', saveDir: 'D:\\x',
            expiresAt: Date.now() + 3600_000, route: 'direct', suggestClose: false,
            result: {files: 2, saved: 2, bytes: 2048, verified: 2, renamed: 0, folder, names: ['a', 'b']},
        };
        wails.go.GetRequestLink.mockImplementation(async () => done);
        mount();
        await settled();
        await waitFor(() => expect(wails.go.GetRequestLink).toHaveBeenCalled());
        act(() => { wails.emit('request:state', done); });
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        const stored = JSON.parse(localStorage.getItem('floe:history') || '[]');
        expect(stored).toHaveLength(1);

        // A different drop still gets its own row.
        act(() => { wails.emit('request:state', {...done, gen: 4, seq: 10, result: {...done.result, folder: folder + ' (2)'}}); });
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(2));
    });
});

// Deep QA A5-09 (ST13): a drop Floe closed during comes back on the next
// launch as the lane's stopped snapshot at gen 0, from the record Go kept, and
// gets the History row the quit took from it, dated by the drop.
describe('a drop Floe closed during', () => {
    it('gets its History row on the next launch, once, and shows ST13 on the card', async () => {
        const folder = 'D:\\x\\Acme footage 2026-09-14 1405';
        const endedAt = Date.now() - 26 * 3600_000;
        const restored = {
            state: 'stopped', code: 'app-closed', gen: 0, seq: 1, promptGen: 0, link: '', label: 'Acme footage', saveDir: '',
            expiresAt: 0, route: '', suggestClose: false,
            result: {files: 12, saved: 4, bytes: 4096, verified: 4, renamed: 0, folder, names: ['a', 'b', 'c', 'd'], noNamedStreams: true, endedAt},
        };
        wails.go.GetRequestLink.mockImplementation(async () => restored);
        const user = userEvent.setup();
        mount();
        await settled();
        await waitFor(() => expect(JSON.parse(localStorage.getItem('floe:history') || '[]')).toHaveLength(1));
        // Go's startup emits the same snapshot when the pull came first.
        act(() => { wails.emit('request:state', {...restored, seq: 2}); });
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        const stored = JSON.parse(localStorage.getItem('floe:history') || '[]');
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({via: 'request', stopped: 'app-closed', count: 4, offered: 12, dir: folder, at: endedAt, label: 'Acme footage'});
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        expect(await screen.findByText('Floe was closed · 4 of 12 files saved')).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Make another link'})).toBeTruthy();
    });
});

// Deep QA A5-10: Cancel drop returns at once, and the lane says stopped only
// when the drop's receive returns. Until then the button reads Stopping.
describe('Cancel drop', () => {
    it('reads Stopping, disabled, until the lane says the drop stopped', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Request link'}));
        const base = {code: '', gen: 2, seq: 1, promptGen: 1, link: 'http://localhost:3000/r/Xk3p9Q0aB1c#x', label: '', saveDir: 'D:\\x', expiresAt: Date.now() + 3600_000, route: 'direct', suggestClose: false};
        act(() => { wails.emit('request:state', {...base, state: 'receiving', result: {files: 3, saved: 0, bytes: 0, verified: 0, renamed: 0, folder: 'D:\\x\\Request 2026-09-14 1405', names: []}}); });
        await user.click(await screen.findByRole('button', {name: 'Cancel drop'}));
        expect(wails.go.CancelRequestDrop).toHaveBeenCalledTimes(1);
        const stopping = await screen.findByRole('button', {name: 'Stopping'});
        expect((stopping as HTMLButtonElement).disabled).toBe(true);
        await user.click(stopping);
        expect(wails.go.CancelRequestDrop).toHaveBeenCalledTimes(1);
        act(() => { wails.emit('request:state', {...base, seq: 2, state: 'stopped', code: 'stopped', result: {files: 3, saved: 1, bytes: 1, verified: 1, renamed: 0, folder: 'D:\\x\\Request 2026-09-14 1405', names: ['a']}}); });
        expect(await screen.findByText('You stopped this drop · 1 of 3 files saved')).toBeTruthy();
        expect(screen.queryByRole('button', {name: 'Stopping'})).toBeNull();
    });
});

describe('the calm copy (D-167)', () => {
    it('Send, Receive, Settings and History draw no line that ends in a period', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        expect(closingPeriods(document.body)).toEqual([]);
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        expect(closingPeriods(document.body)).toEqual([]);
        await user.click(screen.getByRole('button', {name: 'History'}));
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
        expect(closingPeriods(document.body)).toEqual([]);
        cleanup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        await screen.findByLabelText('Server address');
        expect(closingPeriods(document.body)).toEqual([]);
    });
});

describe('the SEND and RECEIVE tabs (D-172)', () => {
    it('have the same edge and padding above and below the word in both states, so the word stays centered', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        const send = screen.getAllByRole('button', {name: 'Send'})[0];
        const receive = screen.getAllByRole('button', {name: 'Receive'})[0];
        const both = () => [send, receive].map((b) => b.className.split(' '));
        for (const c of both()) {
            expect(c).toEqual(expect.arrayContaining(['border-y-2', 'border-t-transparent', 'py-1']));
            expect(c.some((x) => x === 'pb-1' || x === 'border-b-2')).toBe(false);
        }
        expect(send.className.split(' ')).toContain('border-b-white');
        expect(receive.className.split(' ')).toContain('border-b-transparent');
        await user.click(receive);
        expect(receive.className.split(' ')).toContain('border-b-white');
        expect(send.className.split(' ')).toContain('border-b-transparent');
    });
    it('tell assistive technology which tab and which kind are selected', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        const send = screen.getAllByRole('button', {name: 'Send'})[0];
        const receive = screen.getAllByRole('button', {name: 'Receive'})[0];
        expect(send.getAttribute('aria-pressed')).toBe('true');
        expect(receive.getAttribute('aria-pressed')).toBe('false');

        // Files is selected at launch, so it carries the id.
        const files = document.getElementById('floe-send-kind')!;
        expect(files.textContent).toBe('Files');
        expect(files.getAttribute('aria-pressed')).toBe('true');
        await user.click(screen.getByRole('button', {name: 'Text'}));
        expect(screen.getByRole('button', {name: 'Text'}).getAttribute('aria-pressed')).toBe('true');
        // The drop zone is gone on the Text view, so only the tab is named Files.
        expect(screen.getByRole('button', {name: 'Files'}).getAttribute('aria-pressed')).toBe('false');

        await user.click(receive);
        expect(send.getAttribute('aria-pressed')).toBe('false');
        expect(receive.getAttribute('aria-pressed')).toBe('true');

        await user.click(screen.getByRole('button', {name: 'History'}));
        expect(send.getAttribute('aria-pressed')).toBe('false');
        expect(receive.getAttribute('aria-pressed')).toBe('false');
    });
});

describe('the rail', () => {
    it('says no size limit from Floe, and names what a receiving browser can hold', async () => {
        mount();
        await settled();
        // A browser that receives from Floe Desktop is limited by what it can
        // hold, so the rail no longer says "unlimited" or "no size cap".
        const title = screen.getByText('Direct, no size limit from Floe');
        expect(title.nextElementSibling!.textContent).toBe('Device to device. A receiving browser can only hold so much. 2 GB through a relay');
        expect(document.body.textContent).not.toMatch(/unlimited|no size cap/i);
    });
});

/**
 * The app-level shortcuts wait while one of the app's confirm dialogs is up.
 * Each used to test its own subset of the three: none tested Close Floe?,
 * which an open request link raises with nothing busy, and four tested none.
 */
describe('shortcuts behind a dialog', () => {
    const LINK = 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f';
    const waiting = {
        state: 'waiting', code: '', gen: 1, promptGen: 0, link: LINK, label: '', saveDir: 'D:\\x',
        expiresAt: Date.now() + 3600_000, route: '', suggestClose: false,
    };
    type User = ReturnType<typeof userEvent.setup>;
    // The keys go to the window, not to a button: a dialog's focused button
    // takes Enter itself, which is the dialog answering and not a shortcut.
    const press = async (user: User, keys: string) => {
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await user.keyboard(keys);
    };
    const TITLES = ['Close Floe?', 'Start over?', 'Reset all settings?'] as const;
    async function raise(user: User, title: (typeof TITLES)[number]) {
        if (title === 'Close Floe?') {
            act(() => { wails.emit('close:blocked'); });
        } else if (title === 'Start over?') {
            await user.click(screen.getByRole('button', {name: 'Text'}));
            await user.type(screen.getByPlaceholderText('Type or paste text to send'), 'an unsent note');
            await press(user, '{Control>}r{/Control}');
        } else {
            await user.click(screen.getByRole('button', {name: 'Settings'}));
            await user.click(await screen.findByRole('button', {name: 'Reset'}));
        }
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText(title)).toBeTruthy();
        return dialog;
    }

    it('Ctrl+Enter starts no receive behind Close Floe?, which an open link raises with nothing busy', async () => {
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>(() => {}));
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('request:state', waiting); });
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.click(await screen.findByRole('button', {name: 'Code'}));
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        const dialog = await raise(user, 'Close Floe?');
        expect(within(dialog).getByText('Your request link stops working')).toBeTruthy();

        await press(user, '{Control>}{Enter}{/Control}');
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toBe(dialog);

        // The dialog answered, the shortcut is back.
        await user.click(within(dialog).getByRole('button', {name: 'Keep open'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await press(user, '{Control>}{Enter}{/Control}');
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
    });

    it('Ctrl+Enter starts no send behind Close Floe?', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('request:state', waiting); });
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await raise(user, 'Close Floe?');
        await press(user, '{Control>}{Enter}{/Control}');
        expect(wails.go.StartSend).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toBeTruthy();
    });

    it.each(TITLES)('Ctrl+O, Ctrl+V, Ctrl+H and Ctrl+, do nothing behind %s, and never close it', async (title) => {
        const user = userEvent.setup();
        mount();
        await settled();
        const dialog = await raise(user, title);
        const onSettings = () => screen.queryByLabelText('Server address') !== null;
        const onHistory = () => screen.queryByText('No transfers yet') !== null;
        const before = [onSettings(), onHistory()];
        for (const keys of ['{Control>}o{/Control}', '{Control>}v{/Control}', '{Control>}h{/Control}', '{Control>},{/Control}']) {
            await press(user, keys);
        }
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        expect(wails.go.SelectFiles).not.toHaveBeenCalled();
        expect(wails.go.PasteFiles).not.toHaveBeenCalled();
        // The same dialog over the same screen: nothing moved behind it, and
        // closing Settings did not take "Reset all settings?" down with it.
        expect(screen.getByRole('dialog')).toBe(dialog);
        expect([onSettings(), onHistory()]).toEqual(before);
    });

    // The title bar sits above every scrim, so its gear is clickable while a
    // dialog is up. It waits there, as Ctrl+, does.
    it.each(TITLES)('the title bar gear does nothing behind %s, and never closes it', async (title) => {
        const user = userEvent.setup();
        mount();
        await settled();
        const dialog = await raise(user, title);
        const onSettings = () => screen.queryByLabelText('Server address') !== null;
        const before = onSettings();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        expect(screen.getByRole('dialog')).toBe(dialog);
        expect(onSettings()).toBe(before);
    });

    it('the update notice steps aside for Close Floe? too, never dimmed under its scrim', async () => {
        wails.go.GetVersion.mockImplementation(async () => 'desktop-v0.3.0');
        wails.go.CheckForUpdate.mockImplementation(async () => ({version: 'desktop-v0.3.1'}));
        const user = userEvent.setup();
        mount();
        await settled();
        expect(await screen.findByRole('group', {name: 'Update available'})).toBeTruthy();
        const dialog = await raise(user, 'Close Floe?');
        expect(screen.queryByRole('group', {name: 'Update available'})).toBeNull();
        await user.click(within(dialog).getByRole('button', {name: 'Keep open'}));
        expect(await screen.findByRole('group', {name: 'Update available'})).toBeTruthy();
    });

    // A drop on the window and a second launch (the Explorer entry, or files
    // dragged onto the exe) staged files and moved the screen behind any of
    // the three, the way the shortcuts above used to: behind Reset all
    // settings? they closed Settings under it. They wait now, as they do
    // while a transfer runs.
    it.each(TITLES)('a file drop and a second launch stage nothing behind %s, and never close it', async (title) => {
        const user = userEvent.setup();
        mount();
        await settled();
        const dialog = await raise(user, title);
        const onSettings = () => screen.queryByLabelText('Server address') !== null;
        const before = onSettings();
        act(() => { wails.drop?.(0, 0, ['C:\\Users\\test\\dropped.txt']); });
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\launched.txt']); });
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        expect(screen.getByRole('dialog')).toBe(dialog);
        expect(onSettings()).toBe(before);
        expect(screen.queryByText('dropped.txt')).toBeNull();
        expect(screen.queryByText('launched.txt')).toBeNull();
    });

    it('a drop after Close Floe? is answered stages as before', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        const dialog = await raise(user, 'Close Floe?');
        await user.click(within(dialog).getByRole('button', {name: 'Keep open'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        act(() => { wails.drop?.(0, 0, ['C:\\Users\\test\\dropped.txt']); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
    });

    // Ctrl+R and the titlebar lockup are Start over, and Start over? is their
    // own dialog: pressed again there they re-enter it (startOver's fourth
    // exit). Behind the other two they reset the screen under the dialog: a
    // send's files, Settings under Reset all settings?, and a transfer
    // canceled under Close Floe?. They wait there now.
    it.each(['Close Floe?', 'Reset all settings?'] as const)('Ctrl+R and the lockup start nothing over behind %s', async (title) => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        const dialog = await raise(user, title);
        const onSettings = () => screen.queryByLabelText('Server address') !== null;
        const before = onSettings();
        await press(user, '{Control>}r{/Control}');
        await user.click(document.getElementById('floe-lockup')!);
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();
        expect(screen.getAllByRole('dialog')).toEqual([dialog]);
        expect(onSettings()).toBe(before);
    });

    it('Ctrl+Z spends no undo behind Close Floe?, and the offer is still good after it', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        await user.click(await screen.findByRole('button', {name: 'Clear 1 item'}));
        expect(await screen.findByRole('button', {name: 'Undo clearing 1 item'})).toBeTruthy();
        const dialog = await raise(user, 'Close Floe?');
        // The bar steps aside for the dialog, as it does for the other two,
        // instead of sitting under the scrim where it cannot be clicked.
        expect(screen.queryByRole('button', {name: 'Undo clearing 1 item'})).toBeNull();

        await press(user, '{Control>}z{/Control}');
        expect(screen.queryByRole('button', {name: 'Send 1 item'})).toBeNull();

        await user.click(within(dialog).getByRole('button', {name: 'Keep open'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await press(user, '{Control>}z{/Control}');
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
    });
});


describe('shortcuts while a switch has focus', () => {
    async function focusIn(find: () => Promise<HTMLElement>) {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        const el = await find();
        act(() => { el.focus(); });
        return user;
    }
    const hideIP = () => screen.findByRole('checkbox', {name: /^Hide my IP address/});

    it('Ctrl+H shows History', async () => {
        const user = await focusIn(hideIP);
        await user.keyboard('{Control>}h{/Control}');
        expect(await screen.findByText('No transfers yet')).toBeTruthy();
    });

    it.each([['o', 'SelectFiles'], ['v', 'PasteFiles'], ['r', 'CancelTransfer']])('Ctrl+%s calls %s', async (key, binding) => {
        const user = await focusIn(hideIP);
        await user.keyboard(`{Control>}${key}{/Control}`);
        await waitFor(() => expect(wails.go[binding]).toHaveBeenCalledTimes(1));
    });

    it('a text field still holds all four', async () => {
        const user = await focusIn(() => screen.findByLabelText('Server address'));
        for (const key of 'ovhr') await user.keyboard(`{Control>}${key}{/Control}`);
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        for (const b of ['SelectFiles', 'PasteFiles', 'CancelTransfer']) expect(wails.go[b]).not.toHaveBeenCalled();
        expect(screen.queryByText('No transfers yet')).toBeNull();
    });
});

/**
 * Start over while a note is still waiting to go out. doReset empties the box,
 * and a note that has not gone out is written to no file and no storage key,
 * so Start over asks first even while the send that carries it is waiting for
 * its receiver. With nothing to lose it still resets on the first press.
 */
describe('Start over while a note waits to be sent', () => {
    const NOTE = 'a note nobody has received yet';
    async function waitingTextSend(user: ReturnType<typeof userEvent.setup>) {
        await user.click(screen.getByRole('button', {name: 'Text'}));
        await user.type(screen.getByPlaceholderText('Type or paste text to send'), NOTE);
        await user.click(screen.getByRole('button', {name: 'Send text'}));
        await waitFor(() => expect(wails.go.StartSendText).toHaveBeenCalledTimes(1));
        act(() => { wails.emit('send:code', {code: 'amber-otter-cloud', link: 'http://localhost:3000/#room=x'}); });
        expect(await screen.findByText('Waiting for the receiver')).toBeTruthy();
    }

    it('asks before clearing the note of a send that is waiting for its receiver', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await waitingTextSend(user);
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await user.keyboard('{Control>}r{/Control}');
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Starting over clears your unsent text')).toBeTruthy();
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();

        // Keep going keeps the waiting send, and the note with it: once that
        // send ends, the box shows the note again.
        await user.click(within(dialog).getByRole('button', {name: 'Keep going'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(screen.getByText('Waiting for the receiver')).toBeTruthy();
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();
        act(() => { wails.emit('send:error', 'peer disconnected before connecting'); });
        expect((await screen.findByPlaceholderText('Type or paste text to send') as HTMLTextAreaElement).value).toBe(NOTE);
    });

    it('still resets a waiting send on the first press when nothing would be lost', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await user.keyboard('{Control>}r{/Control}');
        await waitFor(() => expect(wails.go.CancelTransfer).toHaveBeenCalled());
        expect(screen.queryByRole('dialog')).toBeNull();
    });
});

/**
 * While a send or a receive runs, nothing new is staged: a drop, a paste,
 * Ctrl+O and a second launch are all refused. The Files and Folder buttons
 * were the one way that still worked during a receive, on a drop zone whose
 * own invitation to drag was being ignored.
 */
describe('the Send tab while a receive runs', () => {
    it('offers no way to add files until the receive ends', async () => {
        let finish: (dir: string) => void = () => {};
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
        const user = userEvent.setup();
        mount();
        await settled();
        expect(screen.getByText('Select files to send')).toBeTruthy();
        expect(screen.getByText('Select or drag files, then click Send')).toBeTruthy();

        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(await screen.findByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full'))!);
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));

        await user.click(screen.getByRole('button', {name: 'Send'}));
        // The Files and Text choice stays; the drop zone and its two buttons go,
        // and so does the line that invites a drag.
        expect(screen.getByRole('button', {name: 'Text'})).toBeTruthy();
        expect(screen.queryByText('Select files to send')).toBeNull();
        expect(screen.queryByRole('button', {name: 'Folder'})).toBeNull();
        expect(screen.queryByText('Select or drag files, then click Send')).toBeNull();
        expect(wails.go.SelectFiles).not.toHaveBeenCalled();
        // A drop is refused, as it always was.
        act(() => { wails.drop?.(0, 0, ['C:\\Users\\test\\a.txt']); });
        expect(screen.queryByRole('button', {name: 'Send 1 item'})).toBeNull();

        // The receive ends and the drop zone is back.
        await act(async () => { finish('C:\\Users\\test\\Downloads'); });
        expect(await screen.findByText('Select files to send')).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Folder'})).toBeTruthy();
    });

    it('keeps what was staged before the receive, with Clear and the list still usable', async () => {
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>(() => {}));
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt', 'C:\\Users\\test\\b.txt']); });
        expect(await screen.findByRole('button', {name: 'Send 2 items'})).toBeTruthy();

        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(await screen.findByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full'))!);
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));

        await user.click(screen.getByRole('button', {name: 'Send'}));
        expect((screen.getByRole('button', {name: 'Send 2 items'}) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.queryByRole('button', {name: 'Folder'})).toBeNull();
        await user.click(screen.getByRole('button', {name: 'Remove a.txt'}));
        expect(screen.getByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Clear 1 item'})).toBeTruthy();
    });
});

/**
 * Send and Cancel share one slot on the Send tab, so the button the keyboard
 * pressed unmounts as a send starts and again as it ends. Focus goes to the
 * new state's own control, by the undo bar's rule: only when it fell to the
 * page, so a focus the owner put somewhere else stays there.
 */
describe('focus across a send', () => {
    const FILE = 'C:\\Users\\test\\a.txt';
    const sendKind = () => document.getElementById('floe-send-kind');
    // A few animation frames, so a focus move either change scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    it('Enter on Send lands on Cancel, which ignores a held key, and Enter on Cancel lands on Files', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        const send = await screen.findByRole('button', {name: 'Send 1 item'});
        act(() => send.focus());
        await user.keyboard('{Enter}');
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        const cancel = await screen.findByRole('button', {name: 'Cancel'});
        await waitFor(() => expect(document.activeElement).toBe(cancel));
        // The Enter that pressed Send may still be held: its repeats land here.
        expect(fireEvent.keyDown(cancel, {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(cancel, {key: 'Enter'})).toBe(true);
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();

        await user.keyboard('{Enter}');
        expect(wails.go.CancelTransfer).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Canceled')).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(sendKind()));
        expect(sendKind()?.textContent).toBe('Files');
    });

    it('a send that ends while focus is on Cancel lands on Files', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        const cancel = await screen.findByRole('button', {name: 'Cancel'});
        act(() => cancel.focus());
        act(() => { wails.emit('send:done'); });
        expect(await screen.findByText('Sent 1 item', shown)).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(sendKind()));
    });

    it('leaves focus on the lockup when a send starts and ends from there', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        const lockup = document.getElementById('floe-lockup')!;
        act(() => lockup.focus());
        await user.keyboard('{Control>}{Enter}{/Control}');
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        expect(await screen.findByRole('button', {name: 'Cancel'})).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(lockup);
        act(() => { wails.emit('send:done'); });
        expect(await screen.findByText('Sent 1 item', shown)).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(lockup);
    });

    it('Start over during a send still hands focus to the lockup', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        act(() => {
            wails.emit('send:progress', {
                fileName: 'a.txt', fileIndex: 1, fileCount: 1, fileBytes: 10, fileSize: 100,
                totalBytes: 10, grandTotal: 100, savedName: '',
            });
        });
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await user.keyboard('{Control>}r{/Control}');
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Starting over cancels the transfer')).toBeTruthy();
        await user.click(within(dialog).getByRole('button', {name: 'Start over'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await frames();
        expect(document.activeElement).toBe(document.getElementById('floe-lockup'));
    });

    it('a send that ends while History is open moves nothing', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        await frames();
        await user.click(screen.getByRole('button', {name: 'History'}));
        // A click on empty space: focus on no control, as a mouse leaves it.
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        expect(document.activeElement).toBe(document.body);
        act(() => { wails.emit('send:done'); });
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    // The share panel (Copy code, Copy link, Show QR or Hide QR) comes up
    // while the send waits for its receiver. It goes when the receiver joins,
    // and the send goes on with Cancel in the slot.
    const SHARE = {code: 'amber-otter-cloud', link: 'http://localhost:3000/#room=x'};
    const startSend = async (user: ReturnType<typeof userEvent.setup>) => {
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        // The Send click's own handoff to Cancel has run.
        await frames();
    };
    const panelComesUp = async () => {
        act(() => { wails.emit('send:code', SHARE); });
        expect(await screen.findByRole('button', {name: 'Copy link'})).toBeTruthy();
    };
    const receiverJoins = async () => {
        act(() => { wails.emit('send:status', 'Sending...'); });
        await waitFor(() => expect(screen.queryByRole('button', {name: 'Copy link'})).toBeNull());
    };

    it.each(['Copy code', 'Copy link', 'Show QR', 'Hide QR'])('focus on %s lands on Cancel when the receiver joins', async (name) => {
        const user = userEvent.setup();
        await startSend(user);
        await panelComesUp();
        if (name === 'Hide QR') await user.click(screen.getByRole('button', {name: 'Show QR'}));
        act(() => screen.getByRole('button', {name}).focus());
        await receiverJoins();
        const cancel = screen.getByRole('button', {name: 'Cancel'});
        await waitFor(() => expect(document.activeElement).toBe(cancel));
    });

    it('focus elsewhere stays where it is when the receiver joins', async () => {
        const user = userEvent.setup();
        await startSend(user);
        await panelComesUp();
        const lockup = document.getElementById('floe-lockup')!;
        act(() => lockup.focus());
        await receiverJoins();
        await frames();
        expect(document.activeElement).toBe(lockup);
    });

    it('the panel coming up moves nothing', async () => {
        const user = userEvent.setup();
        await startSend(user);
        // A click on empty space: focus on no control, as a mouse leaves it.
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await panelComesUp();
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    it('the receiver joining while History is open moves nothing', async () => {
        const user = userEvent.setup();
        await startSend(user);
        await panelComesUp();
        await user.click(screen.getByRole('button', {name: 'History'}));
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        expect(document.activeElement).toBe(document.body);
        act(() => { wails.emit('send:status', 'Sending...'); });
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    it('a send that fails while the panel is up still lands on Files', async () => {
        const user = userEvent.setup();
        await startSend(user);
        await panelComesUp();
        act(() => screen.getByRole('button', {name: 'Copy link'}).focus());
        act(() => { wails.emit('send:error', 'the connection to the server was lost before the peer connected'); });
        expect(screen.queryByRole('button', {name: 'Copy link'})).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(sendKind()));
        expect(sendKind()?.textContent).toBe('Files');
    });
});

/**
 * Remove on a staged file unmounts its own row, and the last Remove unmounts
 * the whole list. Focus goes to the Remove of the row that took its place,
 * else the row before, else the active Files or Text tab, by the rule of the
 * send above: only when it fell to the page.
 */
describe('focus across a Remove', () => {
    const FILES = ['a', 'b', 'c'].map((n) => `C:\\Users\\test\\${n}.txt`);
    const remove = (name: string) => screen.getByRole('button', {name: `Remove ${name}`});
    // A few animation frames, so a focus move a Remove scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    it('Enter on Remove lands on the row that took its place, which ignores a held key', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', FILES); });
        expect(await screen.findByRole('button', {name: 'Send 3 items'})).toBeTruthy();
        act(() => remove('b.txt').focus());
        await user.keyboard('{Enter}');
        expect(screen.getByRole('button', {name: 'Send 2 items'})).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(remove('c.txt')));
        // The Enter that pressed Remove may still be held: its repeats land here.
        expect(fireEvent.keyDown(remove('c.txt'), {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(remove('c.txt'), {key: 'Enter'})).toBe(true);
    });

    it('the last row hands focus to the row before, and the last file to the Files tab', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', FILES.slice(0, 2)); });
        expect(await screen.findByRole('button', {name: 'Send 2 items'})).toBeTruthy();
        act(() => remove('b.txt').focus());
        await user.keyboard('{Enter}');
        await waitFor(() => expect(document.activeElement).toBe(remove('a.txt')));
        await user.keyboard('{Enter}');
        expect(await screen.findByText('Select files to send')).toBeTruthy();
        const sendKind = document.getElementById('floe-send-kind');
        await waitFor(() => expect(document.activeElement).toBe(sendKind));
        expect(sendKind?.textContent).toBe('Files');
    });

    it('moves nothing when focus is somewhere else', async () => {
        mount();
        await settled();
        act(() => { wails.emit('files:open', FILES.slice(0, 2)); });
        expect(await screen.findByRole('button', {name: 'Send 2 items'})).toBeTruthy();
        const lockup = document.getElementById('floe-lockup')!;
        act(() => lockup.focus());
        // A click that moves no focus, as a screen reader's can be.
        fireEvent.click(remove('a.txt'));
        expect(screen.getByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(lockup);
        fireEvent.click(remove('b.txt'));
        expect(await screen.findByText('Select files to send')).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(lockup);
    });

    it('a mouse still removes exactly the files it clicks', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', FILES); });
        expect(await screen.findByRole('button', {name: 'Send 3 items'})).toBeTruthy();
        await user.click(remove('a.txt'));
        await frames();
        await user.click(remove('c.txt'));
        await frames();
        expect(screen.getByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        expect(screen.getAllByRole('button', {name: /^Remove /}).map((b) => b.getAttribute('aria-label'))).toEqual(['Remove b.txt']);
        await user.click(remove('b.txt'));
        expect(await screen.findByText('Select files to send')).toBeTruthy();
    });
});

/**
 * The first pick swaps the full drop zone for the slim Add files row, and the
 * Files or Folder button the keyboard pressed goes with it. Focus goes to its
 * twin in the slim row, Files to Add files and Folder to Add a folder, by the
 * rule of the two blocks above: only when it fell to the page. Only a pick
 * made with the zone's own two buttons moves it: a cancelled pick changes
 * nothing, and files that arrive another way move nothing.
 */
describe('focus across the first pick', () => {
    const FILE = 'C:\\Users\\test\\a.txt';
    // The Send tab's Files choice shares its name with the zone's Files
    // button, so the zone's two buttons are found inside the zone.
    const zone = () => within(screen.getByText('Select files to send').parentElement!);
    // A few animation frames, so a focus move the pick scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    it('Enter on Files lands on Add files, which ignores a held key', async () => {
        wails.go.SelectFiles.mockImplementation(async () => [FILE]);
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => zone().getByRole('button', {name: 'Files'}).focus());
        await user.keyboard('{Enter}');
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        const addFiles = screen.getByRole('button', {name: 'Add files'});
        await waitFor(() => expect(document.activeElement).toBe(addFiles));
        // The Enter that chose the file in the dialog may still be held: its
        // repeats land here, and must not open the dialog again.
        expect(fireEvent.keyDown(addFiles, {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(addFiles, {key: 'Enter'})).toBe(true);
    });

    it('Enter on Folder lands on Add a folder, which ignores a held key', async () => {
        wails.go.SelectFolder.mockImplementation(async () => 'C:\\Users\\test\\Photos');
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => zone().getByRole('button', {name: 'Folder'}).focus());
        await user.keyboard('{Enter}');
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        const addFolder = screen.getByRole('button', {name: 'Add a folder'});
        await waitFor(() => expect(document.activeElement).toBe(addFolder));
        expect(fireEvent.keyDown(addFolder, {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(addFolder, {key: 'Enter'})).toBe(true);
    });

    it('waits for the slim row when a frame comes before React draws the pick', async () => {
        // The pick comes back from Go after the key press is over, so React
        // draws the picked files in a task of its own, and the browser can run
        // a frame before that task. Here every frame runs at once.
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
            queueMicrotask(() => cb(performance.now()));
            return 0;
        });
        wails.go.SelectFiles.mockImplementation(async () => [FILE]);
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => zone().getByRole('button', {name: 'Files'}).focus());
        await user.keyboard('{Enter}');
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Add files'})));
    });

    it('a cancelled pick leaves focus on Files, and files that come later another way move nothing', async () => {
        // SelectFiles answers [] unless a test says otherwise: the dialog was
        // cancelled.
        const user = userEvent.setup();
        mount();
        await settled();
        const files = zone().getByRole('button', {name: 'Files'});
        act(() => files.focus());
        await user.keyboard('{Enter}');
        await waitFor(() => expect(wails.go.SelectFiles).toHaveBeenCalledTimes(1));
        await frames();
        expect(document.activeElement).toBe(files);
        // A click on empty space: focus on no control, as a mouse leaves it.
        act(() => files.blur());
        act(() => { wails.emit('files:open', [FILE]); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    it('files dropped on the window move nothing', async () => {
        mount();
        await settled();
        expect(document.activeElement).toBe(document.body);
        act(() => { wails.drop?.(0, 0, [FILE]); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    it.each([['o', 'SelectFiles'], ['v', 'PasteFiles']])('files that Ctrl+%s brings through %s move nothing', async (key, binding) => {
        wails.go[binding].mockImplementation(async () => [FILE]);
        const user = userEvent.setup();
        mount();
        await settled();
        await user.keyboard(`{Control>}${key}{/Control}`);
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(document.body);
    });

    it('focus that another control took before the pick came back stays there', async () => {
        let answer: (paths: string[]) => void = () => {};
        wails.go.SelectFiles.mockImplementation(() => new Promise<string[]>((resolve) => { answer = resolve; }));
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => zone().getByRole('button', {name: 'Files'}).focus());
        await user.keyboard('{Enter}');
        await waitFor(() => expect(wails.go.SelectFiles).toHaveBeenCalledTimes(1));
        const lockup = document.getElementById('floe-lockup')!;
        act(() => lockup.focus());
        await act(async () => { answer([FILE]); });
        expect(await screen.findByRole('button', {name: 'Send 1 item'})).toBeTruthy();
        await frames();
        expect(document.activeElement).toBe(lockup);
    });
});

/**
 * Ctrl+O, files that arrive (a drop, a paste, a second launch), Ctrl+Z once
 * the undo bar has gone, and a Start over that asks nothing each change the
 * card with no tab pressed. The control the keyboard is on can go with the old
 * card, or be disabled, as Send is with nothing left to send. Focus then goes
 * where the undo bar sends it, the active Files or Text tab, else the lockup.
 * Focus that still has its control, or had none, stays as it is.
 */
describe('focus when the card changes', () => {
    const FILE = 'C:\\Users\\test\\a.txt';
    type User = ReturnType<typeof userEvent.setup>;
    const button = (name: string) => screen.findByRole('button', {name});
    const filesTab = () => screen.getByRole('button', {name: 'Files', pressed: true});
    const lockup = () => document.getElementById('floe-lockup')!;
    const gear = () => screen.getByRole('button', {name: 'Settings'});
    const arrive = () => act(() => { wails.emit('files:open', [FILE]); });
    const leaveFocus = () => act(() => (document.activeElement as HTMLElement).blur());
    // The control the keyboard is on, or null for none. A disabled one is
    // none: a browser takes focus off it, and jsdom does not.
    const focused = () => {
        const el = document.activeElement;
        return !el || el === document.body || el.matches(':disabled') ? null : el;
    };
    const landsOn = (el: () => HTMLElement) => waitFor(() => expect(focused(), 'the control with focus').toBe(el()));
    // A few animation frames, so a focus move the change scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    // A change that takes nothing: Start over in a fresh window, with focus on
    // the lockup, which keeps it. What comes after it has to work like a first
    // change.
    const earlier = () => { act(() => lockup().focus()); fireEvent.click(lockup()); };

    // Each brings a screen to the card and finds a control on it.
    const controls: Record<string, (user: User) => Promise<HTMLElement>> = {
        'the lockup': async () => lockup(),
        'the Text tab': () => button('Text'),
        "the drop zone's Files": async () => within(screen.getByText('Select files to send').parentElement!).getByRole('button', {name: 'Files'}),
        'Send 1 item': async () => { arrive(); return button('Send 1 item'); },
        'the note box': async (user) => {
            earlier();
            await user.click(await button('Text'));
            return screen.getByPlaceholderText('Type or paste text to send');
        },
        'Send text': async (user) => {
            await user.type(await controls['the note box'](user), 'a note');
            return button('Send text');
        },
        'the Code or link field': async (user) => {
            earlier();
            await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
            return screen.getByLabelText('Code or link');
        },
        "Receive's Browse": async (user) => { await controls['the Code or link field'](user); return button('Browse'); },
        "a finished receive's Show in folder": async (user) => {
            await user.type(await controls['the Code or link field'](user), 'amber-otter-cloud{Enter}');
            const el = await button('Show in folder');
            // The start's own frame has run: this receive ends at once, and the
            // frame moves focus to the Receive button when focus fell to the page.
            await frames();
            return el;
        },
        "History's Clear": async (user) => { await user.click(await button('History')); return button('Clear'); },
        'a Settings switch': async (user) => {
            await user.click(gear());
            return screen.findByRole('checkbox', {name: /^Hide my IP address/});
        },
    };
    const changes: Record<string, (user: User) => unknown> = {
        'Ctrl+O': (user) => user.keyboard('{Control>}o{/Control}'),
        'Ctrl+V': (user) => {
            wails.go.PasteFiles.mockImplementation(async () => [FILE]);
            return user.keyboard('{Control>}v{/Control}');
        },
        'Ctrl+Z': (user) => user.keyboard('{Control>}z{/Control}'),
        'Ctrl+R': (user) => user.keyboard('{Control>}r{/Control}'),
        // Start over too, and it need not move focus to the lockup.
        "a screen reader's click on the lockup": () => fireEvent.click(lockup()),
        'a drop': () => act(() => { wails.drop?.(0, 0, [FILE]); }),
        'a second launch': arrive,
    };
    // A file cleared, and the undo bar gone: its 10 s run once focus leaves it.
    async function clearAndWait(user: User) {
        arrive();
        await user.click(await button('Clear 1 item'));
        const undo = await button('Undo clearing 1 item');
        await landsOn(() => undo);
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
        try {
            act(() => lockup().focus());
            act(() => { vi.advanceTimersByTime(10_000); });
        } finally {
            vi.useRealTimers();
        }
        expect(undo.isConnected).toBe(false);
    }
    // Puts focus on the control, ready for the change.
    async function focusOn(control: string, change: string) {
        localStorage.setItem('floe:history', JSON.stringify([{kind: 'recv', names: ['a.txt'], count: 1, at: 1_700_000_000_000}]));
        const user = userEvent.setup();
        mount();
        await settled();
        if (change === 'Ctrl+Z') await clearAndWait(user);
        const el = await controls[control](user);
        act(() => el.focus());
        expect(focused()).toBe(el);
        return user;
    }

    it.each([
        ['Ctrl+O', "History's Clear"],
        ['Ctrl+O', 'Send text'],
        ['Ctrl+V', "Receive's Browse"],
        ['a drop', 'the note box'],
        ['a second launch', 'the Code or link field'],
        ['a second launch', "the drop zone's Files"],
        ['Ctrl+Z', "the drop zone's Files"],
        ["a screen reader's click on the lockup", "History's Clear"],
        ['Ctrl+R', 'Send 1 item'],
    ])('%s with focus on %s lands on the Files tab', async (change, control) => {
        // The file picker stays open, so the move cannot wait for it.
        wails.go.SelectFiles.mockImplementation(() => new Promise(() => {}));
        await changes[change](await focusOn(control, change));
        await landsOn(filesTab);
    });

    it("Ctrl+R with focus on a finished receive's Show in folder lands on the lockup", async () => {
        await changes['Ctrl+R'](await focusOn("a finished receive's Show in folder", 'Ctrl+R'));
        await landsOn(lockup);
    });

    // Nothing on the card changes until the pick comes back from Go. Here
    // every frame runs at once, so a move asked for before React has drawn
    // the pick comes too early.
    it("Ctrl+O with focus on the drop zone's Files waits for the pick, then lands on the Files tab", async () => {
        let pick: (paths: string[]) => void = () => {};
        wails.go.SelectFiles.mockImplementation(() => new Promise<string[]>((resolve) => { pick = resolve; }));
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
            queueMicrotask(() => cb(performance.now()));
            return 0;
        });
        const user = await focusOn("the drop zone's Files", 'Ctrl+O');
        const files = focused();
        await changes['Ctrl+O'](user);
        await waitFor(() => expect(wails.go.SelectFiles).toHaveBeenCalledTimes(1));
        await frames();
        expect(focused()).toBe(files);
        await act(async () => { pick([FILE]); });
        expect(await button('Send 1 item')).toBeTruthy();
        await landsOn(filesTab);
    });

    // The move is made in the frame the change asks for, not a frame or a
    // timer later. The frames are held here, and only the ones asked for by
    // then are run.
    it('a second launch with focus on the Code or link field lands on the Files tab in the next frame', async () => {
        await focusOn('the Code or link field', 'a second launch');
        const held: FrameRequestCallback[] = [];
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => held.push(cb));
        arrive();
        act(() => { for (const frame of held.splice(0)) frame(performance.now()); });
        expect(focused(), 'the control with focus').toBe(filesTab());
    });

    it.each([
        ['Ctrl+O', 'Send 1 item'],
        ['a second launch', 'Send 1 item'],
        ['Ctrl+Z', 'the Text tab'],
        ['Ctrl+R', 'the lockup'],
    ])('%s with focus on %s, which stays, leaves it there', async (change, control) => {
        const user = await focusOn(control, change);
        const el = focused();
        await changes[change](user);
        await frames();
        expect(focused()).toBe(el);
    });

    it.each([
        ['Ctrl+O', "Receive's Browse"],
        ['a second launch', 'the note box'],
        ['Ctrl+Z', "the drop zone's Files"],
        ['Ctrl+R', "History's Clear"],
    ])('%s with focus on no control moves nothing', async (change, control) => {
        const user = await focusOn(control, change);
        // A click on empty space: focus on no control, as a mouse leaves it.
        leaveFocus();
        await changes[change](user);
        expect(filesTab()).toBeTruthy();
        await frames();
        expect(focused()).toBeNull();
    });

    // Leaving Settings hands focus to the gear in a frame, whatever the way
    // out. The frames are held here, so a move made sooner shows.
    it.each(['Ctrl+O', 'Ctrl+R'])('%s with focus on a Settings switch still lands on the gear', async (change) => {
        const user = await focusOn('a Settings switch', change);
        const held: FrameRequestCallback[] = [];
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => held.push(cb));
        await changes[change](user);
        await frames();
        expect(focused(), 'focus before the frame').toBeNull();
        act(() => { for (const frame of held.splice(0)) frame(performance.now()); });
        expect(focused()).toBe(gear());
    });

    it('a control that takes focus before the next frame keeps it', async () => {
        await focusOn("Receive's Browse", 'Ctrl+O');
        // Ctrl+O, and then, inside the frame the move waits for, a click on
        // the lockup.
        fireEvent.keyDown(document.activeElement!, {key: 'o', ctrlKey: true});
        act(() => lockup().focus());
        await frames();
        expect(focused()).toBe(lockup());
    });

    it('a click on empty space before the next frame moves nothing', async () => {
        // Start over goes back to Receive, the tab before History, and its
        // Code or link field takes focus as it mounts.
        localStorage.setItem('floe:mode', 'receive');
        await focusOn("History's Clear", 'Ctrl+R');
        fireEvent.keyDown(document.activeElement!, {key: 'r', ctrlKey: true});
        expect(focused()).toBe(screen.getByLabelText('Code or link'));
        leaveFocus();
        await frames();
        expect(focused()).toBeNull();
    });

    it('a canceled pick leaves nothing behind for files that come later', async () => {
        // SelectFiles answers [] unless a test says otherwise.
        await changes['Ctrl+O'](await focusOn("the drop zone's Files", 'Ctrl+O'));
        await waitFor(() => expect(wails.go.SelectFiles).toHaveBeenCalledTimes(1));
        await frames();
        leaveFocus();
        arrive();
        expect(await button('Send 1 item')).toBeTruthy();
        await frames();
        expect(focused()).toBeNull();
    });

    // Start over? asks about the note. Once the note has gone out, Ctrl+R
    // behind the dialog starts over, and has a handoff of its own.
    it('Ctrl+R behind Start over?, once the note is sent, still lands on the lockup', async () => {
        const user = await focusOn('Send text', 'Ctrl+R');
        await user.keyboard('{Enter}');
        await changes['Ctrl+R'](user);
        await landsOn(() => screen.getByRole('button', {name: 'Keep going'}));
        act(() => { wails.emit('send:done'); });
        await changes['Ctrl+R'](user);
        await frames();
        expect(focused()).toBe(lockup());
    });
});

/**
 * Receive opens on REQUEST LINK while the request link has something to say
 * (a link, one being made, a drop, a result or an error) and after Floe closed
 * with a link open, and on Code otherwise. On a way back to Receive from its
 * Code half, the Code or link field mounted first and took focus as it does,
 * and REQUEST LINK then took the field away, so focus fell to the page. Focus
 * stays on the control the way back was pressed with, or goes where History,
 * the undo bar and a card change send focus that fell.
 */
describe('focus coming back to Receive while a request link has something to say', () => {
    const LINK = 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f';
    const FILE = 'C:\\Users\\test\\a.txt';
    type User = ReturnType<typeof userEvent.setup>;
    const button = (name: string) => screen.findByRole('button', {name});
    const receiveTab = () => screen.getAllByRole('button', {name: 'Receive'})[0];
    const sendTab = () => screen.getAllByRole('button', {name: 'Send'})[0];
    const history = () => screen.getByRole('button', {name: 'History'});
    const gear = () => screen.getByRole('button', {name: 'Settings'});
    const lockup = () => document.getElementById('floe-lockup')!;
    const codeField = () => screen.queryByLabelText('Code or link');
    // The control the keyboard is on, or null for none.
    const focused = () => {
        const el = document.activeElement;
        return !el || el === document.body ? null : el;
    };
    // A few animation frames, so a focus move the change scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    // Focus in the Code or link field, which is on screen.
    const inCodeField = () => {
        expect(codeField(), 'the Code or link field').not.toBeNull();
        expect(focused(), 'the control with focus').toBe(codeField());
    };
    const LINK_OPEN = 'with a link open';
    const RELAUNCHED = 'after Floe closed with a link open';
    const ENDED = 'after the link ended';
    // What REQUEST LINK shows in each.
    const shows: Record<string, string> = {[LINK_OPEN]: 'Close link', [RELAUNCHED]: 'Make link', [ENDED]: 'Make another link'};
    const showing = (name: string) => waitFor(() => expect(screen.queryByRole('button', {name}), `Receive showing ${name}`).not.toBeNull());

    // Leaves the app on Receive's Code half, with a link made on REQUEST LINK
    // as Go reports it, that link ended, or the mark a link left when Floe
    // closed, which is read at launch.
    async function onCodeHalf(lane: string) {
        localStorage.setItem('floe:history', JSON.stringify([{kind: 'recv', names: ['a.txt'], count: 1, at: 1_700_000_000_000}]));
        if (lane === RELAUNCHED) localStorage.setItem('floe:requestLinkOpenUntil', String(Date.now() + 3600_000));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        await user.click(await button('Request link'));
        if (lane !== RELAUNCHED) act(() => { wails.emit('request:state', {...offSnapshot, state: 'waiting', gen: 1, seq: 1, link: LINK, expiresAt: Date.now() + 3600_000}); });
        if (lane === ENDED) act(() => { wails.emit('request:state', {...offSnapshot, state: 'ended', gen: 1, seq: 2}); });
        await showing(shows[lane]);
        await user.click(await button('Code'));
        expect(codeField(), 'the Code or link field').not.toBeNull();
        return user;
    }

    // Send with a file cleared, and focus on the undo bar's button, where the
    // clear puts it.
    async function onUndoBar(user: User) {
        await user.click(sendTab());
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await button('Clear 1 item'));
        const undo = await button('Undo clearing 1 item');
        await waitFor(() => expect(focused()).toBe(undo));
    }

    // Each way back to Receive from its Code half.
    const ways: Record<string, (user: User) => Promise<unknown>> = {
        'a click on the Receive tab, from Send': async (user) => {
            await user.click(sendTab());
            await user.click(receiveTab());
        },
        'Enter on the Receive tab, from Send': async (user) => {
            await user.click(sendTab());
            act(() => receiveTab().focus());
            await user.keyboard('{Enter}');
        },
        'Enter on History, there and back': async (user) => {
            act(() => history().focus());
            await user.keyboard('{Enter}');
            await button('Clear');
            await user.keyboard('{Enter}');
        },
        "Ctrl+H from History's Clear": async (user) => {
            await user.click(history());
            const clear = await button('Clear');
            act(() => clear.focus());
            await user.keyboard('{Control>}h{/Control}');
        },
        // Start over goes back to Receive, the tab before History.
        "Ctrl+R from History's Clear": async (user) => {
            await user.click(history());
            const clear = await button('Clear');
            act(() => clear.focus());
            await user.keyboard('{Control>}r{/Control}');
        },
        'a click on the lockup, from History': async (user) => {
            await user.click(history());
            await button('Clear');
            await user.click(lockup());
        },
        // History keeps the Send and Receive tabs above it.
        'a click on the Receive tab, from History': async (user) => {
            await user.click(history());
            await button('Clear');
            await user.click(receiveTab());
        },
        // Start over with focus on History, which stays on screen.
        'Ctrl+H, then Ctrl+R, from History': async (user) => {
            act(() => history().focus());
            await user.keyboard('{Control>}h{/Control}');
            await button('Clear');
            await user.keyboard('{Control>}r{/Control}');
        },
    };
    // Where focus ends: on the control the way was pressed with, else where
    // History's handoff and a card change's send focus that fell.
    const targets: Record<string, () => HTMLElement> = {
        'the Receive tab': receiveTab,
        'History': history,
        'the lockup': lockup,
    };

    it.each([
        ['a click on the Receive tab, from Send', 'the Receive tab'],
        ['Enter on the Receive tab, from Send', 'the Receive tab'],
        ['Enter on History, there and back', 'History'],
        ["Ctrl+H from History's Clear", 'History'],
        ["Ctrl+R from History's Clear", 'the lockup'],
        ['a click on the lockup, from History', 'the lockup'],
        ['a click on the Receive tab, from History', 'the Receive tab'],
        ['Ctrl+H, then Ctrl+R, from History', 'History'],
    ].flatMap(([way, target]) => [LINK_OPEN, RELAUNCHED].map((lane) => [way, lane, target])))('%s, %s, lands on %s', async (way, lane, target) => {
        await ways[way](await onCodeHalf(lane));
        await showing(shows[lane]);
        await frames();
        expect(focused(), 'the control with focus').toBe(targets[target]());
    });

    it('a click on the Receive tab, from Send, after the link ended, lands on the Receive tab', async () => {
        await ways['a click on the Receive tab, from Send'](await onCodeHalf(ENDED));
        await showing(shows[ENDED]);
        await frames();
        expect(focused(), 'the control with focus').toBe(receiveTab());
    });

    // Make link's call is still out, so REQUEST LINK has Making link... to show.
    it('a click on the Receive tab, from Send, while a link is being made, lands on the Receive tab', async () => {
        wails.go.MakeRequestLink.mockImplementation(() => new Promise(() => {}));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        await user.click(await button('Request link'));
        await user.click(await button('Make link'));
        await showing('Making link...');
        await user.click(await button('Code'));
        await ways['a click on the Receive tab, from Send'](user);
        await showing('Making link...');
        await frames();
        expect(focused(), 'the control with focus').toBe(receiveTab());
    });

    // Receive starts on its Code half, so the first way in after Floe closed
    // with a link open is a way back from it.
    it('the first click on the Receive tab after Floe closed with a link open lands on the Receive tab', async () => {
        localStorage.setItem('floe:requestLinkOpenUntil', String(Date.now() + 3600_000));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        await showing(shows[RELAUNCHED]);
        await frames();
        expect(focused(), 'the control with focus').toBe(receiveTab());
    });

    // A screen reader's click moves no focus, so the undo bar's button is
    // left with it, and goes with Send.
    it("a screen reader's click on the Receive tab, from Send's undo bar, with a link open, lands on the lockup", async () => {
        await onUndoBar(await onCodeHalf(LINK_OPEN));
        fireEvent.click(receiveTab());
        await showing(shows[LINK_OPEN]);
        await frames();
        expect(focused(), 'the control with focus').toBe(lockup());
    });

    it("with nothing to say, a screen reader's click on the Receive tab, from Send's undo bar, lands in the Code or link field", async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await onUndoBar(user);
        fireEvent.click(receiveTab());
        await frames();
        inCodeField();
    });

    it('with nothing to say, a click on the Receive tab lands in the Code or link field', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(receiveTab());
        await frames();
        inCodeField();
    });

    // Only a way back to Receive picks the half: a click on the Receive tab,
    // or Start over, while Receive shows keeps the Code half.
    it('a click on the Receive tab on the Code half, with a link open, keeps the Code half', async () => {
        const user = await onCodeHalf(LINK_OPEN);
        await user.click(receiveTab());
        await frames();
        expect(codeField(), 'the Code or link field').not.toBeNull();
        expect(focused(), 'the control with focus').toBe(receiveTab());
    });

    it('Ctrl+R from Browse on the Code half, with a link open, keeps the Code half and Browse', async () => {
        const user = await onCodeHalf(LINK_OPEN);
        const browse = await button('Browse');
        act(() => browse.focus());
        await user.keyboard('{Control>}r{/Control}');
        await frames();
        expect(codeField(), 'the Code or link field').not.toBeNull();
        expect(focused(), 'the control with focus').toBe(browse);
    });

    // Code itself mounts the field, which takes focus as it does.
    it('Enter on Code, from REQUEST LINK with a link open, lands in the Code or link field', async () => {
        const user = await onCodeHalf(LINK_OPEN);
        await user.click(await button('Request link'));
        const code = await button('Code');
        act(() => code.focus());
        await user.keyboard('{Enter}');
        await frames();
        inCodeField();
    });

    it('Floe started on Receive after it closed with a link open opens on REQUEST LINK', async () => {
        localStorage.setItem('floe:mode', 'receive');
        localStorage.setItem('floe:requestLinkOpenUntil', String(Date.now() + 3600_000));
        mount();
        await settled();
        await showing(shows[RELAUNCHED]);
    });

    // Leaving Settings changes no tab: the Code half comes back, and its field
    // takes focus before the gear's frame.
    it('leaving Settings from the Code half, with a link open, lands in the Code or link field', async () => {
        const user = await onCodeHalf(LINK_OPEN);
        await user.click(gear());
        await screen.findByRole('checkbox', {name: /^Hide my IP address/});
        await user.keyboard('{Escape}');
        await frames();
        inCodeField();
    });

    // Leaving Settings hands focus to the gear in a frame, whatever the way
    // out, Ctrl+H back to Receive from Settings opened over History too.
    it('Ctrl+H from a Settings switch, over History, with a link open, lands on the gear', async () => {
        const user = await onCodeHalf(LINK_OPEN);
        await user.click(history());
        await button('Clear');
        await user.click(gear());
        const hideIP = await screen.findByRole('checkbox', {name: /^Hide my IP address/});
        act(() => hideIP.focus());
        await user.keyboard('{Control>}h{/Control}');
        await showing(shows[LINK_OPEN]);
        await frames();
        expect(focused(), 'the control with focus').toBe(gear());
    });

    it("Ctrl+H from History's Clear back to REQUEST LINK, which showed before, lands on History", async () => {
        const user = await onCodeHalf(LINK_OPEN);
        await user.click(await button('Request link'));
        await ways["Ctrl+H from History's Clear"](user);
        await showing(shows[LINK_OPEN]);
        await frames();
        expect(focused(), 'the control with focus').toBe(history());
    });
});

/**
 * The Receive tab's action slot is one button in both states, Receive and
 * Cancel while receiving, so the key that pressed it is still on it after it
 * changes. The repeats of a held Enter must not press it again; a first
 * press, and a quick second one, still do.
 */
describe('a held Enter on the Receive tab', () => {
    // The slot is the full-width button: the Receive tab above shares its name.
    const slot = () => screen.getAllByRole('button', {name: /^(Receive|Cancel)$/}).find((b) => b.className.includes('w-full'))!;
    const ready = async () => {
        // A receive that runs until it is canceled.
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>(() => {}));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(await screen.findByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        return user;
    };

    it('on Receive starts one receive and cancels nothing', async () => {
        const user = await ready();
        const button = slot();
        act(() => button.focus());
        await user.keyboard('{Enter>4}');
        expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1);
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();
        // The same button, now Cancel, keeps focus.
        expect(slot()).toBe(button);
        expect(button.textContent?.trim()).toBe('Cancel');
        expect(document.activeElement).toBe(button);
    });

    it('on Cancel cancels once and starts nothing', async () => {
        const user = await ready();
        await user.click(slot());
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        act(() => slot().focus());
        await user.keyboard('{Enter>4}');
        expect(wails.go.CancelTransfer).toHaveBeenCalledTimes(1);
        expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Canceled')).toBeTruthy();
    });

    it('refuses only a repeated key, in both states', async () => {
        const user = await ready();
        expect(fireEvent.keyDown(slot(), {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(slot(), {key: 'Enter'})).toBe(true);
        await user.click(slot());
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        expect(fireEvent.keyDown(slot(), {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(slot(), {key: 'Enter'})).toBe(true);
        // Only the slot: a repeat on another control, the Receive tab here, still goes through.
        expect(fireEvent.keyDown(screen.getAllByRole('button', {name: 'Receive'})[0], {key: 'Enter', repeat: true})).toBe(true);
    });

    it('a quick click on Receive, then on Cancel, still does both', async () => {
        const user = await ready();
        await user.click(slot());
        await user.click(slot());
        expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1);
        expect(wails.go.CancelTransfer).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Canceled')).toBeTruthy();
    });

    // Enter in the Code or link field starts a receive that disables the
    // field, and Ctrl+Enter from Browse, or from a finished receive's Show in
    // folder, starts one that disables or removes that button. Focus goes on
    // to Cancel in the slot, which ignores the held key's repeats: only as a
    // receive starts, and only from a control the keyboard can no longer use.
    // A few animation frames, so a focus move the start scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const field = () => screen.getByPlaceholderText('amber-otter-cloud') as HTMLInputElement;
    const onCancel = () => waitFor(() => {
        expect(document.activeElement, 'focus is not on the slot').toBe(slot());
        expect(slot().textContent?.trim()).toBe('Cancel');
    });

    it('Enter in the Code field lands on Cancel, which ignores a held key', async () => {
        await ready();
        expect(document.activeElement).toBe(field());
        await userEvent.setup({delay: 50}).keyboard('{Enter>4}');
        expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1);
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();
        expect(field().disabled, 'the field is disabled while receiving').toBe(true);
        await onCancel();
        expect(screen.getByText('Connecting...')).toBeTruthy();
    });

    it("Enter in the Code field lands on Cancel only after that Enter's press", async () => {
        await ready();
        // A browser hands the press of the Enter that started the receive to
        // whatever has focus once its keydown, and every microtask queued
        // during it, are done: were Cancel focused by then, that press would
        // cancel the receive. user-event presses before any microtask runs,
        // so the keydown is fired alone here, and focus is read before any
        // timer or frame.
        fireEvent.keyDown(field(), {key: 'Enter'});
        await Promise.resolve();
        await Promise.resolve();
        expect(field().disabled, 'the field is disabled while receiving').toBe(true);
        expect(document.activeElement, 'focus moved before the key was pressed').toBe(field());
        await onCancel();
    });

    it('a request link entered in the field keeps focus there', async () => {
        const user = await ready();
        await user.clear(field());
        await user.type(field(), 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f{Enter}');
        expect(await screen.findByRole('button', {name: 'Open in browser'})).toBeTruthy();
        await frames();
        expect(wails.go.ReceiveByCode).not.toHaveBeenCalled();
        expect(field().disabled).toBe(false);
        expect(document.activeElement).toBe(field());
    });

    it.each([
        ['the lockup', () => document.getElementById('floe-lockup')!],
        ['the Receive tab', () => screen.getAllByRole('button', {name: 'Receive'})[0]],
    ] as const)('a receive started from %s leaves focus there', async (_, control) => {
        const user = await ready();
        const usable = control();
        act(() => usable.focus());
        await user.keyboard('{Control>}{Enter}{/Control}');
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        await frames();
        expect(document.activeElement).toBe(usable);
        expect(slot().textContent?.trim()).toBe('Cancel');
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter from Browse lands on Cancel', async () => {
        const user = await ready();
        const browse = screen.getByRole('button', {name: 'Browse'}) as HTMLButtonElement;
        act(() => browse.focus());
        await user.keyboard('{Control>}{Enter}{/Control}');
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        expect(browse.disabled).toBe(true);
        await onCancel();
    });

    it("Ctrl+Enter from a finished receive's Show in folder lands on Cancel", async () => {
        const user = await ready();
        // The first receive finishes; the next one runs until the test ends.
        wails.go.ReceiveByCode.mockImplementationOnce(async () => 'C:\\dl');
        await user.click(slot());
        const show = await screen.findByRole('button', {name: 'Show in folder'});
        act(() => show.focus());
        await user.keyboard('{Control>}{Enter}{/Control}');
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(2));
        expect(show.isConnected).toBe(false);
        await onCancel();
    });

    it('a receive that ends moves nothing', async () => {
        const user = await ready();
        let finish!: (dir: string) => void;
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
        // Started from the slot, which keeps focus, so the start moves nothing.
        await user.click(slot());
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        await frames();
        expect(document.activeElement).toBe(slot());
        // Focus on no control, as a click on empty space leaves it.
        act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
        await act(async () => { finish('C:\\dl'); });
        await waitFor(() => expect(slot().textContent?.trim()).toBe('Receive'));
        await frames();
        expect(document.activeElement).toBe(document.body);
    });
});

/**
 * The File Explorer entry at launch (DSK-04; owner answer 26, "Off by default
 * on portable"). Go says whose the entry is (ContextMenuState): "self" turns
 * the switch on; "other" leaves another copy's entry alone and the switch
 * off; "missing" (no entry, or one whose program is gone) registers when the
 * owner last left the switch on ('floe:ctx-menu' is '1'), and with no choice
 * on record only on an installed copy (IsInstalled: uninstall.exe beside the
 * app), so an unzipped copy adds nothing to Explorer until asked; '0' never.
 * The installer's uninstaller removes the registry key and keeps the profile
 * that holds the marker, so after a reinstall a '1' brings the entry back.
 */
describe('the File Explorer entry at launch', () => {
    const switchOn = async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(screen.getByRole('button', {name: 'Settings'}));
        return (await screen.findByRole('checkbox', {name: /^Show in right-click menu/}) as HTMLInputElement).checked;
    };
    const launch = async (state: string, marker: string | null, installed: boolean) => {
        wails.go.ContextMenuState.mockImplementation(async () => state);
        wails.go.IsInstalled.mockImplementation(async () => installed);
        if (marker !== null) localStorage.setItem('floe:ctx-menu', marker);
        const user = userEvent.setup();
        mount();
        await settled();
        await waitFor(() => expect(wails.go.ContextMenuState).toHaveBeenCalled());
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        return user;
    };

    it('registers a missing entry again when the switch was last left on, on any copy', async () => {
        const user = await launch('missing', '1', false);
        await waitFor(() => expect(wails.go.EnableContextMenu).toHaveBeenCalled());
        // The owner's choice is not rewritten by the launch.
        expect(localStorage.getItem('floe:ctx-menu')).toBe('1');
        expect(await switchOn(user)).toBe(true);
    });

    it('registers it on the first run of an installed copy, and never writes the marker itself', async () => {
        const user = await launch('missing', null, true);
        await waitFor(() => expect(wails.go.EnableContextMenu).toHaveBeenCalled());
        expect(localStorage.getItem('floe:ctx-menu')).toBeNull();
        expect(await switchOn(user)).toBe(true);
    });

    it('registers nothing on the first run of a portable copy, and the switch reads off', async () => {
        const user = await launch('missing', null, false);
        expect(wails.go.EnableContextMenu).not.toHaveBeenCalled();
        expect(localStorage.getItem('floe:ctx-menu')).toBeNull();
        expect(await switchOn(user)).toBe(false);
    });

    it('leaves it off when the owner switched it off, installed or not', async () => {
        await launch('missing', '0', true);
        expect(wails.go.EnableContextMenu).not.toHaveBeenCalled();
    });

    // DESKTOP-01: an entry whose program is gone. Only a copy of Floe with the
    // switch on could have written it, and Floe Desktop 0.3.0 wrote one on the
    // first run of every copy without recording a choice, so a 0.3.0 portable
    // folder that was deleted or replaced leaves one behind with the marker
    // unset. This copy registers over it when it would register an entry at
    // all, and otherwise removes it, so Explorer never keeps a broken "Send
    // with Floe" behind a switch that reads off.
    it('registers over a dead entry when this copy would register one', async () => {
        for (const [marker, installed] of [['1', false], [null, true]] as const) {
            const user = await launch('dead', marker, installed);
            await waitFor(() => expect(wails.go.EnableContextMenu).toHaveBeenCalled());
            expect(wails.go.DisableContextMenu).not.toHaveBeenCalled();
            expect(localStorage.getItem('floe:ctx-menu')).toBe(marker);
            expect(await switchOn(user)).toBe(true);
            cleanup();
            localStorage.clear();
            vi.clearAllMocks();
        }
    });

    it('removes a dead entry this copy would not register, and the switch reads off', async () => {
        for (const [marker, installed] of [[null, false], ['0', true], ['0', false]] as const) {
            const user = await launch('dead', marker, installed);
            await waitFor(() => expect(wails.go.DisableContextMenu).toHaveBeenCalled());
            expect(wails.go.EnableContextMenu).not.toHaveBeenCalled();
            expect(localStorage.getItem('floe:ctx-menu')).toBe(marker);
            expect(await switchOn(user)).toBe(false);
            cleanup();
            localStorage.clear();
            vi.clearAllMocks();
        }
    });

    it("never re-points another copy's entry, and the switch reads off", async () => {
        for (const marker of [null, '1']) {
            const user = await launch('other', marker, true);
            expect(wails.go.EnableContextMenu).not.toHaveBeenCalled();
            expect(wails.go.DisableContextMenu).not.toHaveBeenCalled();
            expect(await switchOn(user)).toBe(false);
            cleanup();
            localStorage.clear();
        }
    });

    it("turns the switch on for this copy's own entry and writes nothing", async () => {
        const user = await launch('self', null, false);
        expect(wails.go.EnableContextMenu).not.toHaveBeenCalled();
        expect(await switchOn(user)).toBe(true);
    });

    // A3-B9: an entry this copy wrote before it set MultiSelectModel, which
    // Windows hides for a selection of more than 15 files. It is this copy's
    // own, whatever the marker says, so the launch writes it again in today's
    // shape; Go then reads it as self, and the next launch writes nothing (the
    // test above). Called, not called once: mount() renders under StrictMode,
    // which runs the mount effect twice, as the dead-entry test above meets.
    it("writes this copy's own entry again when it predates MultiSelectModel", async () => {
        for (const [marker, installed] of [[null, false], ['0', true], ['1', false]] as const) {
            const user = await launch('self-stale', marker, installed);
            await waitFor(() => expect(wails.go.EnableContextMenu).toHaveBeenCalled());
            expect(wails.go.DisableContextMenu).not.toHaveBeenCalled();
            expect(localStorage.getItem('floe:ctx-menu')).toBe(marker);
            expect(await switchOn(user)).toBe(true);
            cleanup();
            localStorage.clear();
            vi.clearAllMocks();
        }
    });

    it('asks nothing and writes nothing in a Store build', async () => {
        wails.go.IsPackaged.mockImplementation(async () => true);
        localStorage.setItem('floe:ctx-menu', '1');
        mount();
        await settled();
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        expect(wails.go.ContextMenuState).not.toHaveBeenCalled();
        expect(wails.go.EnableContextMenu).not.toHaveBeenCalled();
    });
});

/**
 * A screen reader hears a send or a receive by code finish. A live region
 * speaks only a change, so it has to be in the DOM, empty, while the transfer
 * runs, and take the visible line's words once it ends. Go sends no toast
 * while Floe is in front, so this is the only announcement there is.
 */
describe('the completion announcement', () => {
    // Every live region on the page, and what it says now.
    const regions = () => new Map(
        [...document.querySelectorAll('[role="status"], [aria-live]')].map((e) => [e, (e.textContent || '').trim()])
    );
    function announced(during: Map<Element, string>, words: string) {
        const hit = [...regions()].filter(([, text]) => text === words).map(([e]) => e);
        expect(hit, `one live region says "${words}"`).toHaveLength(1);
        expect(during.has(hit[0]), 'it was in the DOM while the transfer ran').toBe(true);
        expect(during.get(hit[0]), 'it was empty while the transfer ran').toBe('');
    }
    const progress = (name: string) => ({fileName: name, fileIndex: 1, fileCount: 1, fileBytes: 5, fileSize: 10, totalBytes: 5, grandTotal: 10, savedName: name});

    it('announces a finished send, and the next one too', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', ['C:\\Users\\test\\a.txt']); });
        for (const n of [1, 2]) {
            await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
            await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(n));
            act(() => { wails.emit('send:progress', progress('a.txt')); });
            const during = regions();
            act(() => { wails.emit('send:done'); });
            await waitFor(() => announced(during, 'Sent 1 item'));
        }
    });

    it('announces a finished receive by code', async () => {
        let finish!: (dir: string) => void;
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(screen.getByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(screen.getAllByRole('button', {name: 'Receive'}).find((b) => b.className.includes('w-full'))!);
        act(() => { wails.emit('recv:progress', progress('a.bin')); });
        const during = regions();
        await act(async () => { finish('C:\\dl'); });
        await waitFor(() => announced(during, 'Saved to C:\\dl'));
    });
});

/**
 * The title bar's lockup is Start over, and the safe answer of each dialog
 * (Close Floe?'s Keep open, Start over?'s Keep going) hands focus to it in the
 * next frame. The Enter that pressed that answer may still be held: its
 * repeats land on the lockup and must not press Start over, which would
 * cancel the transfer the person just chose to keep, or clear the screen
 * behind an open request link. A first press still does.
 */
describe('a held Enter on the lockup', () => {
    const FILE = 'C:\\Users\\test\\a.txt';
    const CODE = 'olive-tiger-castle';
    const LINK = 'http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f';
    // A few animation frames, so a focus move a dialog scheduled has run.
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const lockup = () => document.getElementById('floe-lockup')!;
    // The Receive tab's action slot, one button that reads Receive or Cancel.
    const slot = () => screen.getAllByRole('button', {name: /^(Receive|Cancel)$/}).find((b) => b.className.includes('w-full'))!;
    // Enter held as a keyboard holds it: a first keydown, then repeats, which
    // user-event marks repeat: true, 50 ms apart, so the frame that moves
    // focus to the lockup runs before the first repeat.
    const holdEnter = () => userEvent.setup({delay: 50}).keyboard('{Enter>4}');

    // A code receive still on Connecting...: no bytes yet, so Start over
    // would not ask first. Returns a check that the receive still runs.
    async function receiving() {
        wails.go.ReceiveByCode.mockImplementation(() => new Promise<string>(() => {}));
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(await screen.findByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(slot());
        await waitFor(() => expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1));
        expect(slot().textContent?.trim()).toBe('Cancel');
        return () => {
            expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1);
            expect(slot().textContent?.trim()).toBe('Cancel');
            expect(screen.getByText('Connecting...')).toBeTruthy();
        };
    }
    // A send waiting for its receiver: the code is out, no bytes yet, so
    // Start over would not ask first. Returns a check that the send still runs.
    async function waiting() {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        act(() => { wails.emit('send:code', {code: CODE, link: 'http://localhost:3000/#room=x'}); });
        expect(await screen.findByText(CODE)).toBeTruthy();
        return () => {
            expect(wails.go.StartSend).toHaveBeenCalledTimes(1);
            expect(screen.getByText(CODE)).toBeTruthy();
            expect(screen.getByText('Waiting for the receiver')).toBeTruthy();
            expect(document.getElementById('floe-send-cancel')).not.toBeNull();
        };
    }
    // A request link open with nothing else running, after a receive by code
    // finished: Close Floe? asks about the link, and Start over would not ask
    // first. Returns a check that the finished receive's row is still there.
    async function linkOpen() {
        const user = userEvent.setup();
        mount();
        await settled();
        await user.click(screen.getAllByRole('button', {name: 'Receive'})[0]);
        await user.type(await screen.findByPlaceholderText('amber-otter-cloud'), 'amber-otter-cloud');
        await user.click(slot());
        expect(await screen.findByRole('button', {name: 'Show in folder'})).toBeTruthy();
        act(() => { wails.emit('request:state', {...offSnapshot, state: 'waiting', gen: 1, seq: 1, link: LINK, expiresAt: Date.now() + 3600_000}); });
        return () => {
            expect(wails.go.ReceiveByCode).toHaveBeenCalledTimes(1);
            expect(screen.getByRole('button', {name: 'Show in folder'})).toBeTruthy();
        };
    }

    it.each([
        ['a code receive still connecting', receiving],
        ['a send waiting for its receiver', waiting],
        ['an open request link and a finished receive', linkOpen],
    ] as const)('Keep open held over %s leaves it as it was', async (_, start) => {
        const asItWas = await start();
        act(() => { wails.emit('close:blocked'); });
        const dialog = await screen.findByRole('dialog');
        expect(document.activeElement).toBe(within(dialog).getByRole('button', {name: 'Keep open'}));
        await holdEnter();
        await frames();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(document.activeElement).toBe(lockup());
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();
        asItWas();
    });

    it('Keep going held on Start over? does not raise it again', async () => {
        const user = userEvent.setup();
        mount();
        await settled();
        act(() => { wails.emit('files:open', [FILE]); });
        await user.click(await screen.findByRole('button', {name: 'Send 1 item'}));
        await waitFor(() => expect(wails.go.StartSend).toHaveBeenCalledTimes(1));
        act(() => { wails.emit('send:progress', {fileName: 'a.txt', fileIndex: 1, fileCount: 1, fileBytes: 10, fileSize: 100, totalBytes: 10, grandTotal: 100, savedName: ''}); });
        // Bytes are moving, so Start over asks first, with focus on Keep going.
        await user.click(lockup());
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Starting over cancels the transfer')).toBeTruthy();
        expect(document.activeElement).toBe(within(dialog).getByRole('button', {name: 'Keep going'}));
        await holdEnter();
        await frames();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(document.activeElement).toBe(lockup());
        expect(wails.go.CancelTransfer).not.toHaveBeenCalled();
        expect(document.getElementById('floe-send-cancel')).not.toBeNull();
    });

    it('a first Enter on the lockup still starts over', async () => {
        await receiving();
        act(() => lockup().focus());
        await userEvent.setup().keyboard('{Enter}');
        await waitFor(() => expect(wails.go.CancelTransfer).toHaveBeenCalledTimes(1));
        expect(slot().textContent?.trim()).toBe('Receive');
        expect(screen.queryByText('Connecting...')).toBeNull();
    });

    it('refuses only a repeated key', async () => {
        mount();
        await settled();
        expect(fireEvent.keyDown(lockup(), {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(lockup(), {key: 'Enter'})).toBe(true);
        // Only the lockup: a repeat on another control, Minimize beside it in
        // the title bar or the Receive tab, still goes through.
        expect(fireEvent.keyDown(screen.getByRole('button', {name: 'Minimize'}), {key: 'Enter', repeat: true})).toBe(true);
        expect(fireEvent.keyDown(screen.getAllByRole('button', {name: 'Receive'})[0], {key: 'Enter', repeat: true})).toBe(true);
    });

    it('lockup ignores a repeated Enter and accepts a first press', async () => {
        mount();
        await settled();
        const lockup = document.getElementById('floe-lockup')!;
        act(() => lockup.focus());
        expect(fireEvent.keyDown(lockup, {key: 'Enter', repeat: true})).toBe(false);
        expect(fireEvent.keyDown(lockup, {key: 'Enter'})).toBe(true);
    });
});
