import {describe, expect, it} from 'vitest';
import * as settings from './settings';
import {advancedSummary, hostOf, webPlaceholder} from './settings';

describe('hostOf', () => {
    it('reduces a full address to its host', () => {
        expect(hostOf('https://files.example.com/')).toBe('files.example.com');
        expect(hostOf('https://files.example.com:8443')).toBe('files.example.com:8443');
        expect(hostOf('http://localhost:3001')).toBe('localhost:3001');
    });

    // The field is saved on blur but rendered on every keystroke, so every one of
    // these reaches hostOf while the user is still typing. new URL throws on all
    // of them; none may throw here or the whole Settings screen unmounts.
    it('survives half-typed input', () => {
        expect(hostOf('')).toBe('');
        expect(hostOf('   ')).toBe('');
        expect(hostOf('https://')).toBe('');
        expect(hostOf('files.exa')).toBe('files.exa');
        expect(hostOf('files.example.com/path')).toBe('files.example.com');
    });
});

// An address typed with no scheme. new URL does not throw on "localhost:3001":
// it reads the host name as a scheme and finds no host, so what is left has to
// tell a host name with a port from a scheme.
describe('hostOf, for an address with no scheme', () => {
    it.each([
        ['a name and a port', 'localhost:3001', 'localhost:3001'],
        ['a name and a port, then a slash', 'localhost:3001/', 'localhost:3001'],
        ['a domain and a port', 'floe.example.com:8443', 'floe.example.com:8443'],
        ['a domain and a port, then a path', 'floe.example.com:8443/floe', 'floe.example.com:8443'],
        ['a path with a colon in it', 'floe.example.com:8443/a:b', 'floe.example.com:8443'],
        ['a name with a hyphen', 'my-nas:3001', 'my-nas:3001'],
        ['capitals, which stay as typed', 'LOCALHOST:3001', 'LOCALHOST:3001'],
        ['port 443, which only https makes the default', 'files.example.com:443', 'files.example.com:443'],
        ['port 80, which only http makes the default', 'files.example.com:80', 'files.example.com:80'],
        ['spaces around it', '  localhost:3001  ', 'localhost:3001'],
        ['a port half typed', 'localhost:3', 'localhost:3'],
        ['a digit in the name and a port of five digits', 'nas2.local:32400', 'nas2.local:32400'],
        ['a port with a zero in front, which stays as typed', 'localhost:0080', 'localhost:0080'],
    ])('keeps the host and the port: %s', (_name, typed, want) => {
        expect(hostOf(typed)).toBe(want);
    });

    it('gives the lines that name a server its host and its port', () => {
        expect(advancedSummary('localhost:3001', '')).toBe("Uses localhost:3001, so people on floe.one can't reach you");
        expect(advancedSummary('', 'floe.example.com:8443')).toBe("Share links point to floe.example.com:8443, but transfers use Floe's server");
    });

    // Guards: each of these reads the same before and after the change.
    it.each([
        ['a bare name', 'localhost', 'localhost'],
        ['a bare domain in capitals', 'Files.Example.com', 'Files.Example.com'],
        ['a domain and a slash', 'files.example.com/', 'files.example.com'],
        ['an IPv4 address and a port', '192.168.1.5:3001', '192.168.1.5:3001'],
        ['an IPv4 address, a port and a path', '192.168.1.5:3001/floe', '192.168.1.5:3001'],
        ['an IPv6 address in brackets and a port', '[::1]:3001', '[::1]:3001'],
        ['an IPv6 address with no brackets', '2001:2::1', '2001:2::1'],
        ['https, a port and a path', 'https://files.example.com:8443/floe', 'files.example.com:8443'],
        ['http in capitals', 'HTTP://LOCALHOST:3001', 'localhost:3001'],
        ['https and its default port', 'https://files.example.com:443', 'files.example.com'],
        ['a user name and a password', 'https://user:pw@files.example.com:8443/x', 'files.example.com:8443'],
        ['https and an IPv6 address', 'https://[::1]:3001', '[::1]:3001'],
        ['http and an address new URL cannot read', 'http://192.168.1.500:3001', '192.168.1.500:3001'],
        ['a scheme half typed, at its colon', 'https:', ''],
        ['a scheme half typed, at its first slash', 'https:/', ''],
        ['http half typed', 'http:', ''],
        ['http half typed, in capitals', 'HTTP:', ''],
        ['spaces and a tab', ' \t ', ''],
    ])('reads %s as before', (_name, typed, want) => {
        expect(hostOf(typed)).toBe(want);
    });

    // Settings draws on every keystroke, so nothing typed may throw.
    it('never throws, whatever is typed', () => {
        for (const typed of ['mailto:x', 'C:\\path', 'localhost:', 'localhost:abc', 'localhost:99999', 'a:b:c', ':3001', ':', '[::1', 'https://[', 'https://%', 'http://a b']) {
            expect(() => hostOf(typed), typed).not.toThrow();
        }
    });
});

describe('advancedSummary', () => {
    it('offers the capability when nothing is overridden', () => {
        const s = advancedSummary('', '');
        expect(s).toBe("Uses Floe's server unless you set your own");
        expect(s).not.toMatch(/custom/i);
    });

    it('names the host and the consequence when a server is set', () => {
        const s = advancedSummary('https://files.example.com', '');
        expect(s).toContain('files.example.com');
        expect(s).toContain("can't reach you");
    });

    // The branch that matters. Overriding only the share link address leaves the
    // app signaling against Floe's own server, so the "people cannot connect to
    // you" warning would be false. Two of three independent designs for this
    // screen flattened these three states into a boolean and shipped that lie,
    // which is the entire reason this test exists.
    it('does not claim peers are unreachable when only the share link is custom', () => {
        const s = advancedSummary('', 'https://app.example.com');
        expect(s).toContain('app.example.com');
        expect(s).toContain("transfers use Floe's server");
        expect(s).not.toContain("can't reach you");
    });

    // A server override outranks a share-link override: the server is what
    // actually determines who you can reach.
    it('reports the server when both are set', () => {
        const s = advancedSummary('https://files.example.com', 'https://app.example.com');
        expect(s).toContain('files.example.com');
        expect(s).not.toContain('app.example.com');
    });

    it('treats whitespace as unset', () => {
        expect(advancedSummary('   ', '  ')).toBe(advancedSummary('', ''));
    });

    // House style, enforced rather than trusted: no em dashes anywhere in UI copy.
    it('uses no em dashes', () => {
        for (const s of [
            advancedSummary('', ''),
            advancedSummary('https://a.example.com', ''),
            advancedSummary('', 'https://b.example.com'),
        ]) {
            expect(s).not.toContain('—');
        }
    });
});

describe('webPlaceholder', () => {
    // One table for both implementations: this test runs webPlaceholder over
    // it, and TestWebMatchesTheDesktopPlaceholder in
    // cli/engine/serverurl/serverurl_test.go reads the rows between the two
    // markers and runs engine/serverurl.Web, the function that actually builds
    // the link, over the same rows. A row added here is checked on both sides;
    // keep each row on one line, in single quotes.
    // WEB-VECTORS-BEGIN
    it.each([
        ['production', 'https://api.floe.one', 'https://floe.one'],
        ['production with trailing slash', 'https://api.floe.one/', 'https://floe.one'],
        ['production in capitals', 'https://API.floe.one', 'https://floe.one'],
        ['production with its default port', 'https://api.floe.one:443', 'https://floe.one'],
        ['production in capitals with port and slash', 'HTTPS://Api.Floe.One:443/', 'https://floe.one'],
        ['production with the root dot', 'https://api.floe.one.', 'https://floe.one'],
        ['production with the root dot, port and slash', 'https://API.floe.one.:443/', 'https://floe.one'],
        ['production over http is not production', 'http://api.floe.one', 'http://api.floe.one'],
        ['local dev', 'http://localhost:3001', 'http://localhost:3000'],
        ['local dev with trailing slash', 'http://localhost:3001/', 'http://localhost:3000'],
        ['local dev in capitals', 'http://LocalHost:3001', 'http://localhost:3000'],
        ['local dev with the root dot', 'http://localhost.:3001', 'http://localhost:3000'],
        // One-domain self-hosting: the web app and the API share an origin, so
        // the server address is already the right link base, spelled the way
        // the engine spells it.
        ['self-hosted one domain', 'https://floe.example.com', 'https://floe.example.com'],
        ['self-hosted with trailing slash', 'https://floe.example.com/', 'https://floe.example.com'],
        ['self-hosted in capitals with its default port', 'https://Floe.Example.com:443', 'https://floe.example.com'],
        ['self-hosted on another port', 'https://floe.example.com:8443', 'https://floe.example.com:8443'],
        ['self-hosted path keeps its case', 'https://Floe.Example.com/Floe/', 'https://floe.example.com/Floe'],
        ['self-hosted with the root dot keeps it', 'https://floe.example.com.', 'https://floe.example.com.'],
        // A fragment goes, from its first #, before the trailing slashes do,
        // on any address, as Normalize cuts it: a link pasted into the field
        // carries one. A query stays, and a host keeps its letters.
        ['a link pasted as the server loses its fragment', 'https://api.floe.one/#k=AAECAwQFBgcICQoLDA0ODw&room=r', 'https://floe.one'],
        ['a fragment behind no slash goes', 'https://api.floe.one#room=r', 'https://floe.one'],
        ['a fragment goes from its first #', 'https://api.floe.one/#k=x#room=r', 'https://floe.one'],
        ['an empty fragment goes, and the slash before it', 'https://floe.example.com/#', 'https://floe.example.com'],
        ['local dev with a fragment', 'http://localhost:3001/#room=r', 'http://localhost:3000'],
        ['a self-hosted path loses its fragment and keeps its case', 'https://Floe.Example.com/Floe/#room=r', 'https://floe.example.com/Floe'],
        ['a fragment goes with no scheme', 'floe.example.com/#room=r', 'floe.example.com'],
        ['a query stays', 'https://floe.example.com/?a=1', 'https://floe.example.com/?a=1'],
        ['a query stays and its fragment goes', 'https://floe.example.com/?s=ab#room=r', 'https://floe.example.com/?s=ab'],
        ['an international host keeps its letters', 'https://Bücher.Example', 'https://bücher.example'],
    ])('%s', (_name, server, want) => {
        expect(webPlaceholder(server)).toBe(want);
    });
    // WEB-VECTORS-END

    // The one deliberate divergence from engine/serverurl.Web, where Web('')
    // is '', and the reason this case is outside the shared rows.
    // Go's callers pass an already-resolved server; this placeholder is shown
    // while the Server address field is still blank, and blank means Floe's
    // own server, so the field shows what that resolves to rather than nothing.
    it('shows the production link while the server field is blank', () => {
        expect(webPlaceholder('')).toBe('https://floe.one');
        expect(webPlaceholder('   ')).toBe('https://floe.one');
    });
});

// The Notifications rows (D-162). approvedCopy.test.ts ties these to the copy
// table when it runs; this pins the same words wherever it is skipped.
describe('notification settings copy', () => {
    it('is the approved words', () => {
        expect(settings.NOTIFICATIONS_HEADING).toBe('Notifications');
        expect(settings.SHOW_NOTIFICATIONS).toBe('Show notifications');
        expect(settings.SHOW_NOTIFICATIONS_ON).toBe('For requests and transfers while Floe is in the background');
        expect(settings.SHOW_NOTIFICATIONS_OFF).toBe('Requests still flash Floe on the taskbar');
        expect(settings.PLAY_SOUND).toBe('Play sound');
        expect(settings.WINDOWS_NOTIFICATIONS).toBe('Windows notification settings');
        expect(settings.WINDOWS_NOTIFICATIONS_DESCRIPTION).toBe('Banners, Notification Center and lock screen');
        expect(settings.OPEN_NOTIFICATION_SETTINGS).toBe('Open');
        expect(settings.OPEN_NOTIFICATION_SETTINGS_LABEL).toBe('Open Windows notification settings');
    });

    it('opens Windows notification settings by its settings URI', () => {
        expect(settings.NOTIFICATION_SETTINGS_URI).toBe('ms-settings:notifications');
    });
});
