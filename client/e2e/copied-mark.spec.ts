import { test, expect, type Locator, type Page } from '@playwright/test';

// Two Copy buttons show a mark for two seconds after a copy. The install
// command's on the home page (components/landing/InstallTabs.tsx) is named
// Copied, and the in-app browser card's (components/InAppBrowserGuard.tsx)
// reads Link copied. Each started a two-second timer after every copy and kept
// no hold of it, so a second press inside the two seconds lost its mark when
// the first press's timer ran out. Each now starts the two seconds over, as
// the main page's Copy link does (handleCopy in components/P2PTransfer.tsx):
// the mark shows for two seconds from the last press that copied.

const IN_APP_USER_AGENT =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 309.0.0.40.113';
const IN_APP_LINK = '/?s=e2e#room=00000000-0000-4000-8000-000000000000';
const WINDOWS_COMMAND = 'winget install jannskiee.floe';
const MACOS_COMMAND = 'brew install --cask jannskiee/tap/floe';
const COPY_FAILED = 'Couldn’t copy. Press and hold the link above to copy it.';

type CopyWindow = { __copied: string[]; __refused: number; __blockCopy: boolean };

/** A clipboard that keeps what it is given. While the test has it blocked,
 *  both ways of copying fail (lib/clipboard.ts tries the clipboard API, then a
 *  hidden textarea), and __refused counts the presses that got nowhere. */
async function stubClipboard(page: Page) {
    await page.addInitScript(() => {
        const w = window as unknown as CopyWindow;
        w.__copied = [];
        w.__refused = 0;
        w.__blockCopy = false;
        Object.defineProperty(navigator, 'clipboard', {
            value: {
                writeText: async (text: string) => {
                    if (w.__blockCopy) throw new Error('blocked');
                    w.__copied.push(text);
                },
            },
            configurable: true,
        });
        document.execCommand = () => {
            w.__refused += 1;
            return false;
        };
    });
}

const blockCopy = (page: Page, blocked: boolean) =>
    page.evaluate((value) => {
        (window as unknown as CopyWindow).__blockCopy = value;
    }, blocked);

/** From here on the page's timers fire only when the test plays them on. */
async function holdTheClock(page: Page) {
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
}

/** Plays the page's clock on, then lets React draw what the timers that fired
 *  changed. React draws from a posted message, and the one posted here is
 *  behind it in the same queue, so the button is read after the draw and
 *  nothing waits on real time. */
async function play(page: Page, ms: number) {
    await page.clock.runFor(ms);
    await page.evaluate(
        () =>
            new Promise<void>((drawn) => {
                const { port1, port2 } = new MessageChannel();
                port1.onmessage = () => drawn();
                port2.postMessage(null);
            })
    );
}

/** What the button says now: its name where it has one, its words otherwise. */
const says = (button: Locator) =>
    button.evaluate((el) => el.getAttribute('aria-label') ?? (el.textContent ?? '').trim());

// What follows a press comes at once. Ten seconds is for a slow machine; the
// suite's own minute would only make a failure slow.
const AT_ONCE = { timeout: 10_000 };
const comesToSay = (button: Locator, words: string) => expect.poll(() => says(button), AT_ONCE).toBe(words);
const hasCopied = (page: Page, texts: string[]) =>
    expect.poll(() => page.evaluate(() => (window as unknown as CopyWindow).__copied), AT_ONCE).toEqual(texts);
const hasRefused = (page: Page, presses: number) =>
    expect.poll(() => page.evaluate(() => (window as unknown as CopyWindow).__refused), AT_ONCE).toBe(presses);

/** Opens `path` with the clipboard stubbed, waits for `ready`, which only the
 *  page's script draws, so presses land, and holds the clock. Returns the
 *  button, found by either of its names. */
async function start(page: Page, path: string, ready: Locator, names: RegExp) {
    await stubClipboard(page);
    await page.clock.install();
    await page.goto(path);
    await expect(ready).toBeAttached();
    await holdTheClock(page);
    return page.getByRole('button', { name: names });
}

const SURFACES = [
    {
        title: "the install command's Copy button",
        use: {},
        rest: 'Copy install command',
        mark: 'Copied',
        // The server sends this button, but not the transfer card's file input.
        open: (page: Page) => start(page, '/', page.locator('input[type="file"]'), /^(Copy install command|Copied)$/),
        text: () => WINDOWS_COMMAND,
    },
    {
        title: "the in-app browser card's Copy button",
        use: { userAgent: IN_APP_USER_AGENT, viewport: { width: 390, height: 844 } },
        rest: 'Copy link to paste in browser',
        mark: 'Link copied',
        open: (page: Page) =>
            start(page, IN_APP_LINK, page.getByRole('heading', { name: 'Open in your browser' }), /^(Copy link to paste in browser|Link copied)$/),
        text: (page: Page) => page.url(),
    },
];

for (const surface of SURFACES) {
    test.describe(surface.title, () => {
        test.use(surface.use);

        test('each press inside the two seconds keeps the mark for two seconds of its own', async ({ page }) => {
            const button = await surface.open(page);
            const text = surface.text(page);
            await button.click();
            await comesToSay(button, surface.mark);

            // Two more presses, at 0.5 s and at 1.5 s.
            await play(page, 500);
            await button.click();
            await hasCopied(page, [text, text]);
            await play(page, 1_000);
            await button.click();
            await hasCopied(page, [text, text, text]);

            await play(page, 600);
            expect(await says(button), '2.1 s after the first press, 0.6 s after the last').toBe(surface.mark);
            await play(page, 1_300);
            expect(await says(button), '1.9 s after the last press').toBe(surface.mark);
            await play(page, 200);
            expect(await says(button), '2.1 s after the last press').toBe(surface.rest);
        });

        // The three below pass before the change too.
        test('one press copies the text and shows the mark for two seconds', async ({ page }) => {
            const button = await surface.open(page);
            expect(await says(button)).toBe(surface.rest);
            await button.click();
            await comesToSay(button, surface.mark);
            await hasCopied(page, [surface.text(page)]);

            await play(page, 1_900);
            expect(await says(button), '1.9 s after the press').toBe(surface.mark);
            await play(page, 200);
            expect(await says(button), '2.1 s after the press').toBe(surface.rest);
            await play(page, 5_000);
            expect(await says(button), '7.1 s after the press').toBe(surface.rest);
        });

        test('a second press copies again, and focus stays on the button', async ({ page }) => {
            const button = await surface.open(page);
            const text = surface.text(page);
            await button.click();
            await hasCopied(page, [text]);
            await play(page, 1_500);
            await button.click();
            await hasCopied(page, [text, text]);
            expect(await says(button)).toBe(surface.mark);
            await expect(button).toBeFocused(AT_ONCE);
        });

        test('a press that cannot copy leaves an earlier mark to end on its own time, and brings none of its own', async ({ page }) => {
            const button = await surface.open(page);
            const text = surface.text(page);
            await button.click();
            await comesToSay(button, surface.mark);

            await play(page, 1_000);
            await blockCopy(page, true);
            await button.click();
            await hasRefused(page, 1);
            await hasCopied(page, [text]);
            expect(await says(button), '1 s after the press that copied').toBe(surface.mark);

            await play(page, 900);
            expect(await says(button), '1.9 s after the press that copied').toBe(surface.mark);
            await play(page, 200);
            expect(await says(button), '2.1 s after the press that copied').toBe(surface.rest);

            await button.click();
            await hasRefused(page, 2);
            expect(await says(button), 'after a press that could not copy, with no mark before it').toBe(surface.rest);
        });
    });
}

test.describe("the install command's Copy button, with its tabs", () => {
    const open = SURFACES[0].open;
    const tab = (page: Page, name: string) =>
        page.getByRole('group', { name: 'Install command by operating system' }).getByRole('button', { name, exact: true });

    test('a press after a tab was switched keeps the mark for two seconds of its own', async ({ page }) => {
        const button = await open(page);
        await button.click();
        await comesToSay(button, 'Copied');

        // Switching tabs takes the mark away, and the first press's timer is
        // still to run.
        await play(page, 500);
        await tab(page, 'macOS').click();
        await comesToSay(button, 'Copy install command');

        await play(page, 500);
        await button.click();
        await hasCopied(page, [WINDOWS_COMMAND, MACOS_COMMAND]);
        await comesToSay(button, 'Copied');

        await play(page, 1_100);
        expect(await says(button), '2.1 s after the first press, 1.1 s after the second').toBe('Copied');
        await play(page, 800);
        expect(await says(button), '1.9 s after the second press').toBe('Copied');
        await play(page, 200);
        expect(await says(button), '2.1 s after the second press').toBe('Copy install command');
    });

    // This one passes before the change too.
    test('switching tabs takes the mark away at once, and the next press copies the new command', async ({ page }) => {
        const button = await open(page);
        await button.click();
        await comesToSay(button, 'Copied');

        // Going back to the tab that was copied does not bring it back.
        for (const name of ['macOS', 'Windows', 'macOS']) {
            await tab(page, name).click();
            await expect(tab(page, name)).toHaveAttribute('aria-pressed', 'true', AT_ONCE);
            expect(await says(button), `with ${name} chosen`).toBe('Copy install command');
        }

        await button.click();
        await hasCopied(page, [WINDOWS_COMMAND, MACOS_COMMAND]);
        await comesToSay(button, 'Copied');
    });
});

test.describe("the in-app browser card's Copy button, when a press cannot copy", () => {
    test.use(SURFACES[1].use);

    // This one passes before the change too.
    test('it says so under the button until a press copies again', async ({ page }) => {
        const button = await SURFACES[1].open(page);
        const failed = page.getByText(COPY_FAILED);
        await button.click();
        await comesToSay(button, 'Link copied');
        await expect(failed).toHaveCount(0, AT_ONCE);

        await play(page, 1_000);
        await blockCopy(page, true);
        await button.click();
        await expect(failed).toBeVisible(AT_ONCE);
        expect(await says(button), 'the mark of the press before').toBe('Link copied');

        await play(page, 1_100);
        expect(await says(button), '2.1 s after the press that copied').toBe('Copy link to paste in browser');
        await play(page, 5_000);
        await expect(failed, '6.1 s after the press that could not copy').toBeVisible(AT_ONCE);

        await blockCopy(page, false);
        await button.click();
        await comesToSay(button, 'Link copied');
        await expect(failed).toHaveCount(0, AT_ONCE);
    });
});
