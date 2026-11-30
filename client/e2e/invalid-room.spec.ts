import { test, expect } from '@playwright/test';
import { randomUUID } from 'crypto';

// ---------------------------------------------------------------------------
// Malformed room-link guard.
//
// A share link always carries a valid UUID room id (the sender generates it
// with uuidv4). A hand-edited or truncated fragment can carry a malformed one.
// The client mirrors the signaling server's UUID_REGEX and rejects a bad id up
// front, showing the existing "Link Invalid" card, instead of emitting a join
// the server refuses with an 'error' event the browser does not listen for
// (which would otherwise leave the receiver waiting on the sender forever).
// ---------------------------------------------------------------------------

test('a malformed room id shows the Link Invalid card, not an endless wait', async ({
    page,
}) => {
    await page.goto('/#room=not-a-valid-uuid');

    await expect(page.getByRole('heading', { name: 'Link Invalid' })).toBeVisible();
    // The card is announced when it appears, as the red banner is (#706).
    // Filtered by its words, because Next's route announcer is an alert too.
    const card = page.getByRole('alert').filter({ hasText: 'Link Invalid' });
    await expect(card).toBeVisible();
    await expect(card).toContainText(
        'This link is incomplete, already in use, or locked to the networks that first used it.',
    );
    await expect(card).not.toContainText('Back to Home');
    // The receiver handshake pipeline must never appear for a rejected link.
    await expect(page.getByText(/waiting for the sender/i)).toHaveCount(0);
    // The card tells the person to leave, so the footer must not also say
    // that a download depends on this tab staying open.
    await expect(page.getByText(/closing it interrupts the download/i)).toHaveCount(0);
});

test('a well-formed room id is not rejected and reaches the handshake pipeline', async ({
    page,
}) => {
    // Guards against over-rejection: a syntactically valid id must still join
    // rather than tripping the client-side validity check.
    await page.goto('/#room=6f207790-92a6-4662-bb68-4c4059f75139');

    await expect(page.getByText('Secure room joined')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Link Invalid' })).toHaveCount(0);
});

test('a link nobody holds says the sender is not connected, not that it is about to start', async ({
    page,
}) => {
    // Nobody is in this room, so the server seats the page first and names it
    // "sender". The page used to ignore the name and show a spinner beside
    // "Waiting for the sender to start" for as long as it stayed open.
    // A new id every run: the page has to be the first peer in its room, and a
    // signaling server left running by another local run would seat a second
    // page on a fixed id as "receiver".
    await page.goto(`/#room=${randomUUID()}`);

    // The line itself, never its copy in the card's status region.
    const line = page.getByText('The sender is not connected').and(page.locator(':not([role="status"])'));
    await expect(line).toBeVisible({ timeout: 15_000 });
    await expect(
        page.getByText('Keep this page open if they are coming back. Otherwise ask them for a new link.'),
    ).toBeVisible();
    await expect(page.getByText('Waiting for the sender to start')).toHaveCount(0);
    // The room did take the page: this is not the Link Invalid card.
    await expect(page.getByText('Secure room joined')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Link Invalid' })).toHaveCount(0);
    // Nothing is downloading, and the line above already says when to stay
    // and when to ask for a new link.
    await expect(page.getByText(/closing it interrupts the download/i)).toHaveCount(0);

    // A screen reader hears the line too: the card's one status region holds
    // its words, and no alert interrupts. In <main>: Next.js's route
    // announcer is an alert too.
    const region = page.getByRole('main').getByRole('status');
    await expect(region).toHaveText('The sender is not connected');
    await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
    // Only while the line is drawn: with this page's own connection down it
    // is not, and the region holds nothing. Back online, both return.
    await page.context().setOffline(true);
    await expect(page.getByText('Offline', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(line).toHaveCount(0);
    await expect(region).toBeEmpty();
    await page.context().setOffline(false);
    await expect(line).toBeVisible({ timeout: 15_000 });
    await expect(region).toHaveText('The sender is not connected');
});
