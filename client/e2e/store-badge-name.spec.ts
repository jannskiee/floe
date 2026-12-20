import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP_STORE_URL } from '../lib/desktopRelease';

// The download page's main button is Microsoft's Store badge, a picture
// (app/download/DownloadCta.tsx). public/ms-store-badge.svg draws its words as
// shapes, "Download from the" on one line and "Microsoft Store" under it, so a
// browser finds no text in it, and its alt is the whole name of the link. The
// alt was the text in OLD, and someone who speaks to their computer says the
// words they see. A control's name has to hold those words as they stand
// (WCAG 2.5.3, Label in Name), best first. The app's name comes after them,
// since the badge does not say what it gets you.
const LABEL = 'Download from the Microsoft Store';
const NAME = `${LABEL}: Floe Desktop`;
const OLD = 'Get Floe Desktop from the Microsoft Store';

const ROOT = join(__dirname, '..', '..');
const badge = (page: Page) => page.locator('a', { has: page.locator('img[src="/ms-store-badge.svg"]') });

test("the Store badge's link is named by the words on the badge, then the app", async ({ page }) => {
    await page.goto('/download');
    await expect(badge(page)).toHaveAccessibleName(NAME, { timeout: 5_000 });
    // No second name is left on the picture itself, and neither the link nor
    // the picture gets a tooltip, which would show words the badge does not draw.
    await expect(page.getByAltText(OLD)).toHaveCount(0, { timeout: 5_000 });
    await expect(badge(page), 'a tooltip on the link').not.toHaveAttribute('title', { timeout: 5_000 });
    await expect(badge(page).locator('img'), 'a tooltip on the picture').not.toHaveAttribute('title', { timeout: 5_000 });
    // The message list, which docs/messages.mdx is printed from, has the same words.
    const rows: { source: string; text: string }[] = JSON.parse(
        readFileSync(join(ROOT, '.claude/skills/docs-verify/references/messages.json'), 'utf8')
    );
    const texts = rows.filter((row) => row.source === 'client/app/download/DownloadCta.tsx').map((row) => row.text);
    expect(texts, 'the row in messages.json').toContain(NAME);
    expect(texts, 'the old row in messages.json').not.toContain(OLD);
});

// LABEL is what a person reads in the picture. If this fails because the
// picture was changed, read its words again and change LABEL with it.
test("the Store badge is Microsoft's picture at the size and opacity it had, and opens the same Store page in a new tab", async ({ page }) => {
    await page.goto('/download');
    const picture = badge(page).locator('img');
    await expect(picture).toBeVisible({ timeout: 5_000 });
    const box = await picture.boundingBox();
    expect([Math.round(box?.width ?? 0), Math.round(box?.height ?? 0)], 'its size').toEqual([220, 60]);
    // It looks as it did at rest, and the link still opens the same Store page in a new tab.
    await expect(badge(page), 'its opacity at rest').toHaveCSS('opacity', '0.95', { timeout: 5_000 });
    await expect(badge(page), 'where it goes').toHaveAttribute('href', DESKTOP_STORE_URL, { timeout: 5_000 });
    await expect(badge(page), 'a new tab').toHaveAttribute('target', '_blank', { timeout: 5_000 });
    const svg = readFileSync(join(ROOT, 'client/public/ms-store-badge.svg'), 'utf8').replace(/\r\n/g, '\n');
    expect(createHash('sha256').update(svg).digest('hex'), 'the SHA-256 of ms-store-badge.svg').toBe(
        'e7e6f8b2df6b51d5343f86000b387b176145efb0ab82e2ef1954cc04f922e21e'
    );
});