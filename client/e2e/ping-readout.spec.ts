import { test, expect, type Page } from '@playwright/test';

// The readout beside the Wifi icon on the sending card is the round trip of a
// 'ping' the page sends Floe's server every 2 s (hooks/useSignaling.ts). Until
// one is answered on the connection there is no round trip to show, so it
// reads --, as it does while the page is not connected.

/**
 * Records the badge each time it changes, as `word|readout`: Offline, Ready,
 * Direct or Relay, then what is beside the Wifi icon. The state before the
 * first answer lasts up to 2 s, so the page records each state as it is
 * drawn. The function returned reads them back with each round trip other
 * than 0 written `<n>ms` and repeats left out. Install before the first
 * navigation.
 */
async function recordBadge(page: Page): Promise<() => Promise<string[]>> {
    await page.addInitScript(() => {
        const states: string[] = [];
        (window as unknown as { badgeStates: string[] }).badgeStates = states;
        new MutationObserver(() => {
            const wifi = document.querySelector('svg.lucide-wifi');
            const badge = wifi?.parentElement?.parentElement;
            if (!wifi || !badge) return;
            const word = [...badge.querySelectorAll('span')]
                .map((span) => span.textContent)
                .find((text) => text === 'Offline' || text === 'Ready' || text === 'Direct' || text === 'Relay');
            const state = `${word}|${wifi.nextElementSibling?.textContent}`;
            if (state !== states[states.length - 1]) states.push(state);
        }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    return async () => {
        const states = await page.evaluate(() => (window as unknown as { badgeStates: string[] }).badgeStates);
        return states
            .map((state) => state.replace(/\|(?!0ms$)\d+(\.\d+)?ms$/, '|<n>ms'))
            .filter((state, i, all) => state !== all[i - 1]);
    };
}

/**
 * Keeps the page on long-polling and stands between it and the server, so
 * every packet the page receives passes through here. While `held` is set,
 * each answer to a ping (a Socket.IO acknowledgement, a packet that starts
 * 43) is swapped for a no-op packet (6) and counted. Install before the first
 * navigation.
 */
async function pingAnswers(page: Page): Promise<{ held: boolean; withheld: number }> {
    const wire = { held: false, withheld: 0 };
    // No upgrade: an answer on a WebSocket would pass the swap by.
    await page.routeWebSocket(/socket\.io/, (ws) => {
        void ws.close();
    });
    await page.route(/\/socket\.io\/\?.*transport=polling/, async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        let response;
        let text: string;
        try {
            response = await route.fetch();
            text = await response.text();
        } catch {
            // The page went offline or closed with this poll in flight.
            return route.abort().catch(() => {});
        }
        const packets = text.split('\x1e').map((packet) => {
            if (!wire.held || !packet.startsWith('43')) return packet;
            wire.withheld += 1;
            return '6';
        });
        await route.fulfill({ response, body: packets.join('\x1e') }).catch(() => {});
    });
    return wire;
}

test('the ping readout reads -- until a ping is answered, on load and after an outage', async ({ page, context }) => {
    const wire = await pingAnswers(page);
    const badge = await recordBadge(page);

    // Connected, and no answer yet: two pings, 2 s apart, go unanswered.
    wire.held = true;
    await page.goto('/');
    await expect.poll(() => wire.withheld, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(await badge()).toEqual(['Offline|--', 'Ready|--']);

    // The next answer is shown.
    wire.held = false;
    await expect.poll(badge, { timeout: 10_000 }).toEqual(['Offline|--', 'Ready|--', 'Ready|<n>ms']);

    // An outage: the page sees it because its signaling address is 127.0.0.1
    // (playwright.config.ts). Connected again, it reads -- until an answer.
    await context.setOffline(true);
    await expect(page.getByText('Offline', { exact: true })).toBeVisible({ timeout: 15_000 });
    await context.setOffline(false);
    await expect
        .poll(badge, { timeout: 20_000 })
        .toEqual(['Offline|--', 'Ready|--', 'Ready|<n>ms', 'Offline|--', 'Ready|--', 'Ready|<n>ms']);
});

test('the ping readout shows a round trip that measures 0 as 0ms', async ({ page }) => {
    // On a clock that stands still every round trip measures 0, as a short
    // one does on a clock that counts in steps: Firefox's counts in steps of
    // 16.667 ms with privacy.resistFingerprinting on.
    await page.addInitScript(() => {
        const frozen = performance.now();
        performance.now = () => frozen;
    });
    const badge = await recordBadge(page);

    await page.goto('/');
    await expect.poll(badge, { timeout: 15_000 }).toEqual(['Offline|--', 'Ready|--', 'Ready|0ms']);
});
