import { test, expect, type Page } from '@playwright/test';
import { SHARE_LINK_TEXT } from './helpers';

// Pressing Create secure link removes the button that holds focus, and the
// link panel mounts above the place it held. With nothing to move focus, it
// fell to the page body: Chrome's next Tab went past the panel to the page
// below the card, and a screen reader heard nothing about the link.
//
// Focus moves only for the person whose control went away. A create made
// while Create did not hold focus moves nothing, and a mouse click on Create
// draws no focus ring.

const FILE = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') };

const shareLink = (page: Page) => page.locator('code').filter({ hasText: SHARE_LINK_TEXT });
const createButton = (page: Page) => page.getByRole('button', { name: /create secure link/i });

/** Whether the page body holds focus, which is where it lands when the focused
 *  control is removed and nothing moves it. */
const bodyHasFocus = (page: Page) => page.evaluate(() => document.activeElement === document.body);

/** Lets the render that showed the link run its effects before focus is read,
 *  so a test that expects no move cannot pass ahead of one. */
const settle = (page: Page) =>
    page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));

/** Whether the focused element draws its focus ring. */
const focusRingShown = (page: Page) =>
    page.evaluate(() => document.activeElement?.matches(':focus-visible') ?? false);

test('Enter on Create secure link moves focus to Copy link', async ({ page }) => {
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(FILE);
    await createButton(page).focus();
    await page.keyboard.press('Enter');

    await expect(shareLink(page)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Copy link' })).toBeFocused({ timeout: 2_000 });
    expect(await focusRingShown(page)).toBe(true);
});

test('Create pressed while it does not hold focus moves no focus', async ({ page }) => {
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(FILE);
    // A click event with no focus change, as a Safari mouse click gives.
    await createButton(page).dispatchEvent('click');

    await expect(shareLink(page)).toBeVisible({ timeout: 10_000 });
    await settle(page);
    expect(await bodyHasFocus(page)).toBe(true);
});

test('focus taken elsewhere while the link is made stays there', async ({ page }) => {
    // No Socket.IO, so the link waits for the 3 s fallback (e2e/pending-link.spec.ts).
    await page.route('**/socket.io/**', (route) => route.abort());
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(FILE);
    await createButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Creating secure link...')).toBeVisible({ timeout: 2_000 });

    await page.keyboard.press('Tab');
    expect(await bodyHasFocus(page)).toBe(false);
    await page.evaluate(() => document.activeElement?.setAttribute('data-focus-away', ''));

    await expect(shareLink(page)).toBeVisible({ timeout: 10_000 });
    await settle(page);
    await expect(page.locator('[data-focus-away]')).toBeFocused({ timeout: 2_000 });
});

test('a mouse click on Create draws no focus ring', async ({ page }) => {
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(FILE);
    await createButton(page).click();

    await expect(shareLink(page)).toBeVisible({ timeout: 10_000 });
    await settle(page);
    expect(await focusRingShown(page)).toBe(false);
});

test('Copy link keeps focus when the page has no clipboard API', async ({ page }) => {
    // A self-hosted page over plain HTTP from another device has no
    // navigator.clipboard, so the copy goes through a hidden textarea. Removing
    // it used to drop focus to the page body.
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
        const copied: string[] = [];
        (window as unknown as { __copied: string[] }).__copied = copied;
        document.execCommand = (command: string) => {
            const el = document.activeElement as HTMLTextAreaElement | null;
            if (command === 'copy' && el?.tagName === 'TEXTAREA') {
                copied.push(el.value.slice(el.selectionStart, el.selectionEnd));
                return true;
            }
            return false;
        };
    });
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(FILE);
    await createButton(page).focus();
    await page.keyboard.press('Enter');

    const copyLink = page.getByRole('button', { name: 'Copy link' });
    await expect(shareLink(page)).toBeVisible({ timeout: 10_000 });
    await expect(copyLink).toBeFocused({ timeout: 2_000 });
    await page.keyboard.press('Enter');

    await expect
        .poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied))
        .toEqual([await shareLink(page).innerText()]);
    await expect(copyLink).toBeFocused();
    expect(await focusRingShown(page)).toBe(true);
});

/** Makes a link by keyboard, which leaves focus on Copy link, and returns that
 *  button held by an attribute, so it can be found whatever its name. */
async function copyButton(page: Page) {
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(FILE);
    await createButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(shareLink(page)).toBeVisible({ timeout: 10_000 });
    const copyLink = page.getByRole('button', { name: 'Copy link' });
    await expect(copyLink).toBeFocused({ timeout: 2_000 });
    await copyLink.evaluate((el) => el.setAttribute('data-e2e-copy', ''));
    return page.locator('[data-e2e-copy]');
}

test('Copy link is named Copied while it shows Copied, then Copy link again', async ({ page }) => {
    // The button's word turns to Copied for 2 s after a copy. Its name turns
    // with it, so a screen reader hears what the button shows (WCAG 2.5.3,
    // Label in Name), and nothing else on the page says it.
    await page.addInitScript(() => {
        const copied: string[] = [];
        (window as unknown as { __copied: string[] }).__copied = copied;
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: async (text: string) => { copied.push(text); } },
            configurable: true,
        });
    });
    const button = await copyButton(page);
    await expect(button).toHaveText('Copy');
    await expect(button).toHaveAccessibleName('Copy link');

    await page.keyboard.press('Enter');
    await expect(button).toHaveText('Copied');
    await expect(button).toHaveAccessibleName('Copied');
    await expect(page.getByText('Copied', { exact: true })).toHaveCount(1);
    // No live region says it as well: the name is the one place. Counted
    // once, while the word shows, since it goes by itself after 2 seconds.
    expect(await page.locator('[aria-live], [role="status"], [role="alert"]').filter({ hasText: 'Copied' }).count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied)).toEqual([
        await shareLink(page).innerText(),
    ]);

    // Every word the button shows, with its aria-label at that moment (both
    // read in one call, so no render falls between them), until it reads Copy
    // again: the two change together.
    const seen: string[] = [];
    for (const start = Date.now(); Date.now() - start < 5_000; ) {
        const now = await button.evaluate((el) => `${(el as HTMLElement).innerText} / ${el.getAttribute('aria-label')}`);
        if (seen[seen.length - 1] !== now) seen.push(now);
        if (now.startsWith('Copy /')) break;
    }
    expect(seen).toEqual(['Copied / Copied', 'Copy / Copy link']);
    await expect(button).toHaveAccessibleName('Copy link');
    await expect(button).toBeFocused();
});

test('Copy link keeps its name when the copy did not happen', async ({ page }) => {
    // Both ways of copying refused: the button shows no Copied, so its name
    // does not say it either.
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: () => Promise.reject(new Error('blocked')) },
            configurable: true,
        });
        document.execCommand = () => false;
    });
    const button = await copyButton(page);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    await expect(button).toHaveText('Copy');
    await expect(button).toHaveAccessibleName('Copy link');
    await expect(button).toBeFocused();
});
