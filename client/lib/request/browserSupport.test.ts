import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { canPickFolders, hasDataChannelSupport, isCoarsePointer, hasRelayUrl, parseIceServers } from './browserSupport';

describe('hasDataChannelSupport', () => {
    it('no RTCPeerConnection is unsupported', () => {
        expect(hasDataChannelSupport({})).toBe(false);
        expect(hasDataChannelSupport({ RTCPeerConnection: undefined })).toBe(false);
        // A non-callable value under the name is not a constructor either.
        expect(hasDataChannelSupport({ RTCPeerConnection: {} })).toBe(false);
        expect(hasDataChannelSupport(undefined)).toBe(false);
        expect(hasDataChannelSupport(null)).toBe(false);
    });

    it('RTCPeerConnection without createDataChannel is unsupported', () => {
        // A media-only implementation, or a webview shim that installs the name
        // and nothing else. The page has no use for a peer connection that
        // cannot carry a data channel.
        class MediaOnly {}
        expect(hasDataChannelSupport({ RTCPeerConnection: MediaOnly })).toBe(false);
    });

    it('RTCPeerConnection with createDataChannel is supported', () => {
        class WithChannels {
            createDataChannel() {
                return {};
            }
        }
        expect(hasDataChannelSupport({ RTCPeerConnection: WithChannels })).toBe(true);
    });
});

describe('canPickFolders', () => {
    // A getter, so the name lands on the PROTOTYPE, which is where the browser
    // puts it and where the probe looks. A class field would sit on instances
    // and the detection would read false on a browser that supports it.
    class InputWithDirectory {
        get webkitdirectory() {
            return false;
        }
    }
    class InputWithoutDirectory {}

    const SUPPORTS = { HTMLInputElement: InputWithDirectory };

    const DESKTOP_CHROME =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
    const CHROME_ANDROID = (major: number) =>
        `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
    const IOS_SAFARI = (version: string) =>
        `Mozilla/5.0 (iPhone; CPU iPhone OS ${version.replace('.', '_')} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Mobile/15E148 Safari/604.1`;

    it('hides folder picking without webkitdirectory', () => {
        expect(canPickFolders({ HTMLInputElement: InputWithoutDirectory }, DESKTOP_CHROME)).toBe(
            false
        );
        expect(canPickFolders({}, DESKTOP_CHROME)).toBe(false);
        expect(canPickFolders(undefined, DESKTOP_CHROME)).toBe(false);
        expect(canPickFolders(null, DESKTOP_CHROME)).toBe(false);
    });

    it('hides folder picking on Chrome Android 131', () => {
        // 131 crashes when a directory is selected. The property is present,
        // so feature detection cannot see this and the user agent has to.
        expect(canPickFolders(SUPPORTS, CHROME_ANDROID(131))).toBe(false);
        // The same call carries every earlier version, which open the picker
        // and then offer files only. 132 is where it starts working.
        expect(canPickFolders(SUPPORTS, CHROME_ANDROID(130))).toBe(false);
        expect(canPickFolders(SUPPORTS, CHROME_ANDROID(90))).toBe(false);
        expect(canPickFolders(SUPPORTS, CHROME_ANDROID(132))).toBe(true);
        expect(canPickFolders(SUPPORTS, CHROME_ANDROID(141))).toBe(true);
    });

    it('hides folder picking on iOS Safari 18.3', () => {
        // Every browser on iOS is WebKit, so this is the platform's limit and
        // not Safari's: below 18.4 the property can be set and does nothing.
        expect(canPickFolders(SUPPORTS, IOS_SAFARI('18.3'))).toBe(false);
        expect(canPickFolders(SUPPORTS, IOS_SAFARI('17.6'))).toBe(false);
        expect(canPickFolders(SUPPORTS, IOS_SAFARI('18.4'))).toBe(true);
        expect(canPickFolders(SUPPORTS, IOS_SAFARI('19.0'))).toBe(true);
        // An iOS device whose version cannot be read is hidden, not allowed.
        expect(canPickFolders(SUPPORTS, 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15')).toBe(false);
    });

    it('allows folder picking on desktop Chrome', () => {
        expect(canPickFolders(SUPPORTS, DESKTOP_CHROME)).toBe(true);
        // Desktop Edge, which is the other browser the support line names.
        expect(
            canPickFolders(
                SUPPORTS,
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0'
            )
        ).toBe(true);
    });

    // Safari on an iPad asks for desktop sites by default, and its user agent
    // then names a Mac, so the iOS rule above never saw it. The touch points
    // tell the two apart, as isIosDevice in lib/receiveSummary.ts reads them:
    // a Mac reports none, Chrome's touch emulation one and an iPad five.
    const IPAD_AS_MAC = (version: string) =>
        `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Safari/605.1.15`;
    const IPAD_TOUCH_POINTS = 5;

    // Safari asks for desktop sites from iPadOS 13, and 17 is as far as the
    // 6th generation iPad and the iPad Pro 10.5 go.
    it.each(['13.1', '17.6', '17.7.1', '18.3.1'])('hides folder picking on an iPad that names a Mac, Safari %s', (version) => {
        expect(canPickFolders(SUPPORTS, IPAD_AS_MAC(version), IPAD_TOUCH_POINTS), `an iPad with Safari ${version}`).toBe(
            false
        );
    });

    it.each(['18.4', '18.6', '26.0'])('allows folder picking on an iPad that names a Mac, Safari %s', (version) => {
        expect(canPickFolders(SUPPORTS, IPAD_AS_MAC(version), IPAD_TOUCH_POINTS), `an iPad with Safari ${version}`).toBe(
            true
        );
    });

    it('allows folder picking on a Mac, whatever its Safari version', () => {
        // Safari on macOS has picked folders since 11.1.
        expect(canPickFolders(SUPPORTS, IPAD_AS_MAC('17.6'), 0), 'a Mac').toBe(true);
        expect(canPickFolders(SUPPORTS, IPAD_AS_MAC('17.6'), 1), "a Mac under Chrome's touch emulation").toBe(true);
        expect(canPickFolders(SUPPORTS, IPAD_AS_MAC('17.6')), 'a call with no touch points').toBe(true);
    });

    it("allows folder picking on an iPad whose browser does not say the system's version", () => {
        // When Chrome on an iPad asks for desktop sites, its Version is the
        // constant 11.1.1, whatever the iPadOS (ios/web/common/user_agent.mm
        // in Chromium). Only Safari's own Version is the system's.
        const CHROME_IPAD_AS_MAC =
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131 Version/11.1.1 Safari/605.1.15';
        expect(canPickFolders(SUPPORTS, CHROME_IPAD_AS_MAC, IPAD_TOUCH_POINTS), 'Chrome on an iPad').toBe(true);
        // Nor is a Version below 13 wherever it stands, since Safari asks for
        // desktop sites only from iPadOS 13: the same constant from a browser
        // that puts its own name elsewhere, or nowhere.
        expect(canPickFolders(SUPPORTS, IPAD_AS_MAC('11.1.1'), IPAD_TOUCH_POINTS), 'an iPad with Version/11.1.1').toBe(
            true
        );
        // The line is 13 itself, not just above Chrome's constant.
        expect(canPickFolders(SUPPORTS, IPAD_AS_MAC('12.5'), IPAD_TOUCH_POINTS), 'an iPad with Version/12.5').toBe(
            true
        );
        // No Version at all is unknown too, and unknown keeps the button.
        expect(
            canPickFolders(
                SUPPORTS,
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
                IPAD_TOUCH_POINTS
            ),
            'an iPad with no Version'
        ).toBe(true);
    });

    it('keeps the answers for an iPhone and an iPad that name themselves', () => {
        const IPAD_SAFARI = (version: string) =>
            `Mozilla/5.0 (iPad; CPU OS ${version.replace('.', '_')} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Mobile/15E148 Safari/604.1`;
        // Chrome on an iPhone names no Version, and its OS version still counts.
        const CHROME_IPHONE = (version: string) =>
            `Mozilla/5.0 (iPhone; CPU iPhone OS ${version.replace('.', '_')} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1`;
        // Edge on an iPhone sends a Version of its own, the system's major and
        // .0 (Version/17.0 on iOS 17.4), so the OS token still comes first.
        const EDGE_IPHONE = (version: string) =>
            `Mozilla/5.0 (iPhone; CPU iPhone OS ${version.replace('.', '_')} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/121.0.2277.34 Version/${version.split('.')[0]}.0 Mobile/15E148 Safari/604.1`;
        for (const [ua, what] of [
            [IOS_SAFARI, 'an iPhone with Safari'],
            [IPAD_SAFARI, 'an iPad that names itself'],
            [CHROME_IPHONE, 'an iPhone with Chrome'],
            [EDGE_IPHONE, 'an iPhone with Edge'],
        ] as const) {
            expect(canPickFolders(SUPPORTS, ua('17.6'), IPAD_TOUCH_POINTS), `${what} 17.6`).toBe(false);
            expect(canPickFolders(SUPPORTS, ua('18.3'), IPAD_TOUCH_POINTS), `${what} 18.3`).toBe(false);
            expect(canPickFolders(SUPPORTS, ua('18.4'), IPAD_TOUCH_POINTS), `${what} 18.4`).toBe(true);
        }
    });

    it('is what the request page asks, with the touch points', () => {
        const page = readFileSync(new URL('../../components/RequestVisitor.tsx', import.meta.url), 'utf8');
        // Read without white space, so the call reads the same when a formatter
        // wraps it, as Prettier does with the repository's .prettierrc.
        const calls = [...page.matchAll(/canPickFolders\([^)]*\)/g)].map((m) => m[0].replace(/\s+/g, ''));
        expect(calls, 'the calls in components/RequestVisitor.tsx').toEqual([
            'canPickFolders(window,navigator.userAgent,navigator.maxTouchPoints)',
        ]);
    });
});

describe('isCoarsePointer', () => {
    it('coarse pointer is detected from matchMedia', () => {
        const asked: string[] = [];
        const win = (matches: boolean) => ({
            matchMedia: (q: string) => {
                asked.push(q);
                return { matches };
            },
        });
        expect(isCoarsePointer(win(true))).toBe(true);
        expect(isCoarsePointer(win(false))).toBe(false);
        expect(asked).toEqual(['(pointer: coarse)', '(pointer: coarse)']);
        // No matchMedia, a throwing one, or a truthy non-boolean all read as
        // a fine pointer: the line is a courtesy, never a block.
        expect(isCoarsePointer({})).toBe(false);
        expect(isCoarsePointer(undefined)).toBe(false);
        expect(isCoarsePointer({ matchMedia: () => { throw new Error('no'); } })).toBe(false);
        expect(isCoarsePointer({ matchMedia: () => ({ matches: 'yes' as unknown as boolean }) })).toBe(false);
    });
});

describe('hasRelayUrl and parseIceServers', () => {
    it('hasRelayUrl finds turn and turns in string and array urls', () => {
        expect(hasRelayUrl([{ urls: 'turn:t.example:3478' }])).toBe(true);
        expect(hasRelayUrl([{ urls: 'turns:t.example:443?transport=tcp' }])).toBe(true);
        expect(hasRelayUrl([{ urls: ['stun:s.example:3478', 'turn:t.example:3478'] }])).toBe(true);
        expect(hasRelayUrl([{ urls: 'stun:stun.l.google.com:19302' }, { urls: ['stun:a', 'stun:b'] }])).toBe(false);
        expect(hasRelayUrl([])).toBe(false);
        // A scheme only counts at the start: a STUN host named turn is not a relay.
        expect(hasRelayUrl([{ urls: 'stun:turn:3478' }])).toBe(false);
        expect(hasRelayUrl([{ urls: 'TURN:t.example:3478' }])).toBe(true);
    });

    it('parseIceServers keeps well-formed entries and refuses anything else', () => {
        const good = [
            { urls: 'stun:s.example:3478' },
            { urls: ['turn:t.example:3478'], username: 'u', credential: 'c' },
        ];
        expect(parseIceServers(good)).toEqual(good);
        expect(parseIceServers([])).toBeNull();
        expect(parseIceServers(null)).toBeNull();
        expect(parseIceServers({ urls: 'stun:x' })).toBeNull();
        expect(parseIceServers('stun:x')).toBeNull();
        // One malformed entry and the whole answer is refused, so the page
        // falls back to its own STUN list rather than half of a strange one.
        expect(parseIceServers([{ urls: 'stun:x' }, { urls: 42 }])).toBeNull();
        expect(parseIceServers([{ urls: [] }])).toBeNull();
        expect(parseIceServers([{ urls: 'http://evil.example/' }])).toBeNull();
        expect(parseIceServers([{ urls: 'stun:x', username: 7 }])).toBeNull();
        // Extra keys are dropped rather than handed to the peer connection.
        expect(parseIceServers([{ urls: 'stun:x', extra: 'y' }])).toEqual([{ urls: 'stun:x' }]);
    });
});
