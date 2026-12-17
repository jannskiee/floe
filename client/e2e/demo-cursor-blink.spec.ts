import { test, expect, type Page } from '@playwright/test';

// The terminal demo on the home page (components/landing/CliTerminal.tsx)
// draws a block cursor: after the command while a run plays, and on the new
// prompt once the run has ended. Both blink with --animate-blink
// (app/globals.css), which had no end: the second one blinked for as long as
// the page was open. Blinking that starts by itself and lasts more than five
// seconds needs a way to stop it (WCAG 2.2.2). Each cursor now blinks four
// times, 4.4 s in all, and then stays lit.

const cursor = (page: Page) => page.getByText('▍', { exact: true });
const replay = (page: Page) => page.locator('button[aria-label="Replay the transfer demo"]');

/** When the cursor goes dark and when it is lit again, in milliseconds after
 *  it appears, over ten seconds. Its animation is started over, as on a
 *  cursor that has just appeared, and then moved on by hand 10 ms at a time,
 *  so nothing here waits and a busy machine cannot make it miss a blink. */
async function changes(page: Page): Promise<string[]> {
    await expect(cursor(page), 'the cursor').toBeVisible({ timeout: 5_000 });
    return cursor(page).evaluate((el: HTMLElement) => {
        // Hidden and shown again, an element starts its animation over.
        el.style.display = 'none';
        void el.offsetWidth;
        el.style.display = '';
        const animations = el.getAnimations();
        for (const animation of animations) animation.pause();

        const seen: string[] = [];
        let before = 'lit';
        for (let ms = 5; ms < 10_000; ms += 10) {
            for (const animation of animations) animation.currentTime = ms;
            const drawn = el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
            const now = !drawn ? 'dark' : getComputedStyle(el).opacity === '1' ? 'lit' : 'half lit';
            if (now !== before) seen.push(`${now} at ${ms - 5}`);
            before = now;
        }
        return seen;
    });
}

/** Four blinks at the pace the cursor always had, 1.1 s each, lit and then
 *  dark, and lit from then on. At the default 1280 by 720 and at a phone's
 *  size, where the demo stands under the text instead of beside it. */
async function expectFourBlinks(page: Page) {
    for (const size of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(size);
        expect(await changes(page), `at ${size.width} by ${size.height}`).toEqual([
            'dark at 550',
            'lit at 1100',
            'dark at 1650',
            'lit at 2200',
            'dark at 2750',
            'lit at 3300',
            'dark at 3850',
            'lit at 4400',
        ]);
    }
}

test.describe("the terminal demo's cursor", () => {
    test('after the command, it blinks four times and then stays lit', async ({ page }) => {
        await page.goto('/');
        await expectFourBlinks(page);
    });

    test('on the prompt after the run, it blinks four times and then stays lit', async ({ page }) => {
        await page.clock.install();
        await page.goto('/');
        // The run starts once enough of the demo is in view, and Replay sits
        // on the demo's top edge. Once the run is typing, the rest of its
        // timers, about 7 s, are played at once. Replay shows at its end.
        await replay(page).evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await expect(page.getByText(/^floe send v/)).toBeVisible();
        await page.clock.runFor(10_000);
        await expect(replay(page)).toHaveAttribute('aria-hidden', 'false');
        await expect(cursor(page).locator('..'), 'the new prompt').toHaveText('$ ▍', { timeout: 5_000 });
        await expectFourBlinks(page);
        // Ten seconds later on the page's clock it is still there.
        await page.clock.runFor(10_000);
        await expect(cursor(page), 'the cursor, later').toBeVisible({ timeout: 5_000 });
    });

    test('under reduced motion, it is not drawn', async ({ page }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto('/');
        // The finished session is drawn at once, with no run.
        await expect(page.getByText('avg 1.3 MB/s')).toBeVisible();
        await expect(cursor(page)).toHaveCount(0, { timeout: 5_000 });
    });

    test('the spinners and the pulsing status lines of the transfer card still go on without end', async ({ page }) => {
        await page.goto('/');
        // A card shows them only while it waits, so each class is read on an
        // element of the test's own.
        const turns = await page.evaluate(() =>
            ['animate-spin', 'animate-pulse'].map((name) => {
                const el = document.body.appendChild(document.createElement('i'));
                el.className = name;
                return getComputedStyle(el).animationIterationCount;
            })
        );
        expect(turns, 'animate-spin, then animate-pulse').toEqual(['infinite', 'infinite']);
    });

    // With JavaScript off the page keeps the cursor the server sent, also
    // under reduced motion, where the page's script would take it out. There
    // it may blink or not, but it has to stop by itself as well.
    test.describe('with JavaScript off', () => {
        test.use({ javaScriptEnabled: false });

        test('under reduced motion, the cursor from the server is lit for good within five seconds', async ({ page }) => {
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await page.goto('/');
            const seen = await changes(page);
            const ms = (change: string) => Number(change.split(' at ')[1]);
            expect(seen.filter((change) => ms(change) > 5_000), 'changes after five seconds').toEqual([]);
            expect(seen.at(-1) ?? 'lit', 'how it ends').toMatch(/^lit/);
        });
    });
});
