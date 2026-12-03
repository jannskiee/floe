import { test, expect, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'crypto';
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { SHARE_LINK_TEXT, fixtureDir, removeFixtureDir } from './helpers';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FIXTURE_DIR = fixtureDir('floe-e2e');

function createFixture(size: number): { path: string; sha256: string } {
    mkdirSync(FIXTURE_DIR, { recursive: true });
    const data = size > 0 ? randomBytes(size) : Buffer.alloc(0);
    const filePath = join(FIXTURE_DIR, `fixture-${size}.bin`);
    writeFileSync(filePath, data);
    const sha256 = createHash('sha256').update(data).digest('hex');
    return { path: filePath, sha256 };
}

async function sha256OfBlobUrl(page: Page, blobUrl: string): Promise<string> {
    return page.evaluate(async (url) => {
        const buf = await fetch(url).then((r) => r.arrayBuffer());
        const hash = await crypto.subtle.digest('SHA-256', buf);
        return Array.from(new Uint8Array(hash))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
    }, blobUrl);
}

async function byteLengthOfBlobUrl(page: Page, blobUrl: string): Promise<number> {
    return page.evaluate(
        async (url) => fetch(url).then((r) => r.arrayBuffer()).then((b) => b.byteLength),
        blobUrl,
    );
}

/** Load the sender page, pick a file, create the link, and return the room URL. */
async function senderSetup(
    senderPage: Page,
    fixturePath: string,
): Promise<string> {
    await senderPage.goto('/');

    // The file input is absolutely positioned (opacity:0) over the drop zone.
    // setInputFiles works on non-visible inputs.
    const fileInput = senderPage.locator('input[type="file"]');
    await fileInput.setInputFiles(fixturePath);

    // Button text contains "Create secure link" — file count varies
    await senderPage.locator('button', { hasText: /create secure link/i }).click();

    // Generated link appears in the <code> element
    const linkEl = senderPage.locator('code').filter({ hasText: SHARE_LINK_TEXT });
    await expect(linkEl).toBeVisible({ timeout: 10_000 });
    return (await linkEl.textContent())!.trim();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.afterAll(() => {
    removeFixtureDir(FIXTURE_DIR);
});

test('transfers a 50 MB binary file with SHA-256 integrity check', async ({ browser }) => {
    // 50 MB exercises the real fast path: multiple 4 MB slab reads and the
    // 8 MB high-water backpressure loop (a small file would touch neither).
    const SIZE = 50 * 1024 * 1024;
    const { path: fixturePath, sha256: expectedHash } = createFixture(SIZE);

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();

    try {
        const link = await senderSetup(senderPage, fixturePath);
        expect(link).toMatch(SHARE_LINK_TEXT);

        await receiverPage.goto(link);

        // Measure once the receiver reports it is actively receiving, so the
        // throughput figure reflects the data path rather than connection setup.
        // .first(): the status line and the in-progress file row can both show
        // "Receiving file 1 of 1" at the same time.
        await expect(receiverPage.getByText(/Receiving file/i).first()).toBeVisible({ timeout: 30_000 });
        const transferStart = Date.now();

        // Wait for the download button to appear — file is fully in memory as a blob
        const downloadLink = receiverPage.locator('a[download]').first();
        await expect(downloadLink).toBeVisible({ timeout: 60_000 });
        const transferMs = Date.now() - transferStart;

        const blobUrl = (await downloadLink.getAttribute('href'))!;
        const receivedHash = await sha256OfBlobUrl(receiverPage, blobUrl);

        expect(receivedHash).toBe(expectedHash);

        // Log throughput so before/after speed is visible in the test report
        const mbps = (SIZE / (transferMs / 1000) / 1024 / 1024).toFixed(2);
        console.log(`  Transfer: 50 MB in ${transferMs} ms (${mbps} MB/s)`);
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

test('transfers a 0-byte empty file', async ({ browser }) => {
    const { path: fixturePath } = createFixture(0);

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();

    try {
        const link = await senderSetup(senderPage, fixturePath);
        await receiverPage.goto(link);

        const downloadLink = receiverPage.locator('a[download]').first();
        await expect(downloadLink).toBeVisible({ timeout: 30_000 });
        // The link holds only an icon, so its name comes from aria-label (#691).
        await expect(receiverPage.getByRole('link', { name: 'Download fixture-0.bin' })).toBeVisible();

        const blobUrl = (await downloadLink.getAttribute('href'))!;
        const byteLength = await byteLengthOfBlobUrl(receiverPage, blobUrl);
        expect(byteLength).toBe(0);
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

test('transfers a 512-byte file (framing guard: chunk fits under 1 KB threshold)', async ({ browser }) => {
    const { path: fixturePath, sha256: expectedHash } = createFixture(512);

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();

    try {
        const link = await senderSetup(senderPage, fixturePath);
        await receiverPage.goto(link);

        const downloadLink = receiverPage.locator('a[download]').first();
        await expect(downloadLink).toBeVisible({ timeout: 30_000 });

        const blobUrl = (await downloadLink.getAttribute('href'))!;
        const receivedHash = await sha256OfBlobUrl(receiverPage, blobUrl);
        expect(receivedHash).toBe(expectedHash);
        // With a sender there, the footer still says what closing the tab costs.
        await expect(receiverPage.getByText(/closing it interrupts the download/i)).toBeVisible();
        // The sender's bar reports its value, and is named by the label beside it.
        await expect(senderPage.getByText('All Files Sent!').first()).toBeVisible({ timeout: 10_000 });
        const bar = senderPage.getByRole('progressbar');
        await expect(bar).toHaveAttribute('aria-valuenow', '100');
        await expect(bar).toHaveAccessibleName('Sent 1 file');
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

test('shows the connection tooltip while its Learn more link has focus', async ({ browser }) => {
    const { path: fixturePath } = createFixture(512);

    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();

    try {
        const link = await senderSetup(senderPage, fixturePath);
        await receiverPage.goto(link);

        await expect(senderPage.getByText('All Files Sent!').first()).toBeVisible({ timeout: 30_000 });

        // Two pages on one machine connect direct, and the connection stays
        // open after the send, so the badge still shows its Info icon.
        await expect(senderPage.getByText('Direct', { exact: true })).toBeVisible();

        const learnMore = senderPage.getByRole('link', { name: 'Learn more' });
        const tooltip = learnMore.locator('xpath=ancestor::div[contains(@class, "transition-opacity")][1]');

        await expect(tooltip).toHaveCSS('opacity', '0');
        await learnMore.focus();
        await expect(tooltip).toHaveCSS('opacity', '1');
        await learnMore.blur();
        await expect(tooltip).toHaveCSS('opacity', '0');
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

// The connection tooltip covers part of the card while it shows. Escape takes
// down a tooltip that the pointer or a click showed, without moving the
// pointer (WCAG 2.2 SC 1.4.13, dismissible), as Floe Desktop's tooltips do,
// and it shows again the next time the pointer comes to it. While focus is on
// its Learn more link it stays shown: a focused link nobody can see is what
// #720 fixed.
async function directTooltip(senderPage: Page, receiverPage: Page) {
    const { path: fixturePath } = createFixture(512);
    // The receive is only here to connect: keep it out of the stats counter.
    await receiverPage.addInitScript(() => {
        try { localStorage.setItem('floe:report-stats', 'false'); } catch { /* ignore */ }
    });
    const link = await senderSetup(senderPage, fixturePath);
    await receiverPage.goto(link);
    await expect(senderPage.getByText('All Files Sent!').first()).toBeVisible({ timeout: 30_000 });
    await expect(senderPage.getByText('Direct', { exact: true })).toBeVisible();

    const learnMore = senderPage.getByRole('link', { name: 'Learn more' });
    const tooltip = learnMore.locator('xpath=ancestor::div[contains(@class, "transition-opacity")][1]');
    // Shown, and only then in the pointer's way: a box nobody can see must not
    // take a click meant for the card under it.
    const shown = async (yes: boolean) => {
        await expect(tooltip).toHaveCSS('opacity', yes ? '1' : '0');
        await expect(tooltip).toHaveCSS('pointer-events', yes ? 'auto' : 'none');
    };
    // The Info icon's box, which holds the tooltip.
    return { learnMore, icon: tooltip.locator('xpath=..'), shown };
}

test('Escape hides the connection tooltip under the pointer and after a click, until the pointer comes back', async ({ browser }) => {
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();

    try {
        const { icon, shown } = await directTooltip(senderPage, receiverPage);
        const away = () => senderPage.mouse.move(0, 0);

        // An Escape while it is down shows nothing and changes nothing after.
        await away();
        await senderPage.keyboard.press('Escape');
        await senderPage.waitForTimeout(300);
        await shown(false);
        await icon.hover();
        await shown(true);
        await senderPage.keyboard.press('Escape');
        await shown(false);
        // A move that stays on the icon keeps it down. Read past its 150 ms
        // fade, so a box on its way back up would be seen.
        await icon.hover({ position: { x: 1, y: 1 } });
        await senderPage.waitForTimeout(300);
        await shown(false);
        // The pointer leaves and comes back: it shows again.
        await away();
        await icon.hover();
        await shown(true);
        await away();
        await shown(false);

        // A click keeps it open once the pointer leaves, until Escape, and
        // the pointer coming back shows it again.
        await icon.click();
        await away();
        await shown(true);
        await senderPage.keyboard.press('Escape');
        await shown(false);
        await icon.hover();
        await shown(true);
        // The click no longer holds it open: it goes with the pointer.
        await away();
        await shown(false);
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});

test('Escape leaves the connection tooltip shown while its Learn more link has focus', async ({ browser }) => {
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();

    try {
        const { learnMore, icon, shown } = await directTooltip(senderPage, receiverPage);

        // Learn more reached with the keyboard.
        await learnMore.focus();
        await senderPage.keyboard.press('Shift+Tab');
        await expect(learnMore).not.toBeFocused();
        await senderPage.keyboard.press('Tab');
        await expect(learnMore).toBeFocused();
        await shown(true);

        // Escape leaves the box shown and focus on the link, with the pointer
        // away and with it on the icon. Read past the 150 ms fade, so a box on
        // its way down would be seen.
        await senderPage.keyboard.press('Escape');
        await senderPage.waitForTimeout(300);
        await shown(true);
        await expect(learnMore).toBeFocused();
        await icon.hover();
        await senderPage.keyboard.press('Escape');
        await senderPage.waitForTimeout(300);
        await shown(true);
        await expect(learnMore).toBeFocused();

        // Focus leaves and comes back: it goes, then shows again.
        await senderPage.mouse.move(0, 0);
        await senderPage.keyboard.press('Shift+Tab');
        await expect(learnMore).not.toBeFocused();
        await shown(false);
        await senderPage.keyboard.press('Tab');
        await expect(learnMore).toBeFocused();
        await shown(true);
    } finally {
        await senderCtx.close();
        await receiverCtx.close();
    }
});
