import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    BROWSER_SESSION_INTEGRATION,
    HTTP_INTEGRATION,
    PROCESS_SESSION_INTEGRATION,
    BROWSER_TRACING_INTEGRATION,
    withoutBrowserSession,
    withoutInteractionSpans,
    withoutServerSessions,
} from './sentryIntegrations';

type SdkPackage = 'nextjs' | 'node' | 'core' | 'browser' | 'vercel-edge';

// Where each package resolves from the client, by walking the dependency
// chain the client loads it through. The browser SDK ships a dev and a prod
// build of the same source, and resolves to one of them (build/npm/cjs/dev
// under vitest), so a walk from there stays inside that one build.
const sdkEntry = (pkg: SdkPackage) => {
    const nextEntry = createRequire(import.meta.url).resolve('@sentry/nextjs');
    if (pkg === 'nextjs') return nextEntry;
    const fromNext = createRequire(nextEntry);
    if (pkg === 'browser') return createRequire(fromNext.resolve('@sentry/react')).resolve('@sentry/browser');
    return fromNext.resolve(`@sentry/${pkg}`);
};

// Most reads below are of the installed SDK's own code, as text. Since 11.13
// Sentry builds with rolldown: @sentry/node and @sentry/core ship flat
// CommonJS bundles (getsentry/sentry-javascript#25968), so a module no longer has a file of its own, and
// every package prints a `// src/<path>.ts` line above each module it holds.
// A module is found by that line, in whichever file of the package holds it,
// and read up to the next such line, so a string from another module cannot
// satisfy a read. Exactly one match is required: a module that leaves the
// package, splits or loses its line fails here, and the read has to be moved
// by someone who has read the guarded code again.
const packageFiles = new Map<string, string[]>();
const sdkModule = (pkg: SdkPackage, src: string): string => {
    const root = dirname(sdkEntry(pkg));
    let files = packageFiles.get(root);
    if (!files) {
        files = readdirSync(root, { recursive: true, encoding: 'utf8' })
            .filter((rel) => rel.endsWith('.js'))
            .map((rel) => '\n' + readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n'));
        packageFiles.set(root, files);
    }
    const marker = `\n// ${src}\n`;
    const found: string[] = [];
    for (const text of files) {
        for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + 1)) {
            const start = at + marker.length;
            const next = text.indexOf('\n// src/', start);
            found.push(text.slice(start, next === -1 ? undefined : next));
        }
    }
    expect(found, `${src} in @sentry/${pkg}`).toHaveLength(1);
    return found[0];
};

describe('withoutBrowserSession', () => {
    const named = (...names: string[]) => names.map((name) => ({ name }));

    it('drops the session integration and keeps every other one, in order', () => {
        // Order is part of the contract: EventFilters has to stay ahead of the
        // integrations that rewrite frames, which is what denyUrls relies on
        // (see lib/browserExtensions.ts).
        const defaults = named('InboundFilters', 'EventFilters', 'BrowserSession', 'HttpContext', 'Dedupe');
        expect(withoutBrowserSession(defaults).map((i) => i.name)).toEqual([
            'InboundFilters',
            'EventFilters',
            'HttpContext',
            'Dedupe',
        ]);
    });

    it('returns the same integrations when there is no session integration to drop', () => {
        const defaults = named('EventFilters', 'HttpContext');
        expect(withoutBrowserSession(defaults)).toEqual(defaults);
        expect(withoutBrowserSession([])).toEqual([]);
    });

    it('keeps the objects themselves, not copies', () => {
        const [filters, session, http] = named('EventFilters', 'BrowserSession', 'HttpContext');
        const out = withoutBrowserSession([filters, session, http]);
        expect(out[0]).toBe(filters);
        expect(out[1]).toBe(http);
    });

    // The filter matches by name, and a name is a string the SDK is free to
    // change. If it does, the filter silently stops matching and every page
    // load sends a session record again, while the privacy page lists none.
    // This reads the name from the SDK that is actually installed, by
    // walking the dependency chain the client resolves it through.
    //
    // The explicit timeout is for the load itself. Requiring the SDK's
    // CommonJS build takes under a second alone and took 7.9 s once inside the
    // full suite on a cold disk, past vitest's 5 s default.
    it('names the session integration the installed SDK ships', () => {
        const fromHere = createRequire(import.meta.url);
        const fromNext = createRequire(fromHere.resolve('@sentry/nextjs'));
        const fromReact = createRequire(fromNext.resolve('@sentry/react'));
        const browser = fromReact('@sentry/browser') as { browserSessionIntegration: () => { name: string } };
        expect(browser.browserSessionIntegration().name).toBe(BROWSER_SESSION_INTEGRATION);
    }, 30_000);

    // The config imports the SDK and cannot load here, so its wiring is read as
    // text, as traceSampling.test.ts does. The function form matters: an array
    // is ADDED to the defaults, so `integrations: []` would leave the session
    // integration in place.
    it('sentry.client.config.ts hands it to init in the function form', () => {
        const src = readFileSync(fileURLToPath(new URL('../sentry.client.config.ts', import.meta.url)), 'utf8');
        expect(src).toContain("import { withoutBrowserSession, withoutInteractionSpans } from './lib/sentryIntegrations';");
        expect(src).toContain('    integrations: (defaults) =>');
        expect(src).toContain('withoutInteractionSpans(withoutBrowserSession(defaults), () =>');
        expect(src).not.toContain('integrations: [');
    });
});

describe('withoutServerSessions', () => {
    const named = (...names: string[]) => names.map((name) => ({ name }));

    it('drops the process session and swaps the Http integration where it stood', () => {
        const replacement = { name: 'Http' };
        const defaults = named('InboundFilters', 'Http', 'NodeFetch', 'ProcessSession', 'Modules');
        const out = withoutServerSessions(defaults, () => replacement);
        expect(out.map((i) => i.name)).toEqual(['InboundFilters', 'Http', 'NodeFetch', 'Modules']);
        expect(out[1]).toBe(replacement);
        expect(out[0]).toBe(defaults[0]);
    });

    it('builds no replacement when the defaults hold no Http integration', () => {
        let built = 0;
        const out = withoutServerSessions(named('InboundFilters', 'ProcessSession'), () => {
            built += 1;
            return { name: 'Http' };
        });
        expect(out.map((i) => i.name)).toEqual(['InboundFilters']);
        expect(built).toBe(0);
    });

    // Everything below is read as text from the SDK that is installed, without
    // loading it: the Node SDK pulls in OpenTelemetry, and none of it is needed
    // to read three names and one call. If a release renames an integration or
    // changes how @sentry/nextjs builds its Http integration, these fail here
    // instead of the server quietly sending session counts again. Since 11.0
    // @sentry/node holds what @sentry/node-core held, both integrations
    // included. The bundle gives a module-level name a numbered suffix when
    // two of its modules declare the same one (INTEGRATION_NAME$14), so the
    // name reads allow one.
    it('names the two integrations as the installed SDK does', () => {
        expect(sdkModule('node', 'src/integrations/http/index.ts')).toMatch(
            new RegExp(`const INTEGRATION_NAME(?:\\$\\d+)? = "${HTTP_INTEGRATION}";`)
        );
        expect(sdkModule('node', 'src/integrations/processSession.ts')).toMatch(
            new RegExp(`const INTEGRATION_NAME(?:\\$\\d+)? = "${PROCESS_SESSION_INTEGRATION}";`)
        );
    });

    // The Http integration hands its options to the server half, which
    // defaults sessions to true, and core records a request session unless
    // the option it was handed is false.
    it('the installed SDK still reads the option that turns request sessions off', () => {
        expect(sdkModule('node', 'src/integrations/http/index.ts')).toContain(
            'const server = httpServerIntegration(options);'
        );
        expect(sdkModule('node', 'src/integrations/http/httpServerIntegration.ts')).toContain(
            'sessions: options.sessions ?? true,'
        );
        expect(sdkModule('core', 'src/integrations/http/server-subscription.ts')).toContain(
            'if (sessions) recordRequestSession(client, {'
        );
    });

    it('sentry.server.config.ts keeps the Http options @sentry/nextjs passes, and adds sessions off', () => {
        // What the SDK builds for itself, and replaces by name.
        const server = sdkModule('nextjs', 'src/server/index.ts');
        expect(server).toMatch(/integration\.name !== "Http"/);
        expect(server).toMatch(/\bhttpIntegration\)?\(\{\s*disableIncomingRequestSpans: true\s*\}\)/);

        const src = readFileSync(fileURLToPath(new URL('../sentry.server.config.ts', import.meta.url)), 'utf8');
        expect(src).toMatch(/import \{ withoutServerSessions \} from '\.\/lib\/sentryIntegrations';/);
        expect(src).toMatch(/^\s+integrations: \(defaults\) =>$/m);
        expect(src).toMatch(
            /Sentry\.httpIntegration\(\{\s*disableIncomingRequestSpans: true,\s*sessions: false,?\s*\}\)/
        );
        expect(src).not.toMatch(/^\s*integrations:\s*\[/m);
    });
});

// Not an integration, but the same kind of default: with sendClientReports on,
// the SDK counts every event it decides not to send (an unsampled trace, a
// filtered error, a request made outside a trace) and posts the counts to
// Sentry, from the browser each time the tab is hidden and from the server
// once a minute. That reached Sentry from nearly every visit, where the
// privacy page describes errors and a 10% sample of traces, so it is off in
// all three configs. Read as text, for the reason given above.
describe('client reports are off', () => {
    const config = (name: string) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8');

    it.each(['sentry.client.config.ts', 'sentry.server.config.ts', 'sentry.edge.config.ts'])('%s sets the option to false', (name) => {
        expect(config(name)).toMatch(/^\s+sendClientReports: false,$/m);
    });

    // If a release renames the option or stops reading it where it is read
    // today, the three lines above would go on passing while the counts came
    // back. Each runtime's gate is pinned to the installed SDK instead.
    it('the installed SDK still records a dropped event only when the option is set', () => {
        expect(sdkModule('core', 'src/client.ts')).toContain('if (this._options.sendClientReports) {');
    });

    it('the installed browser SDK still defaults it to true and flushes only when it is set', () => {
        const browser = sdkModule('browser', 'src/client.ts');
        expect(browser).toContain('sendClientReports: true,');
        expect(browser).toContain('const { sendClientReports } = this._options;');
        expect(browser).toContain('if (sendClientReports) this._flushOutcomes();');
    });

    it('the installed Node SDK still keeps an explicit false, and starts its flush timer only when it is set', () => {
        expect(sdkModule('node', 'src/sdk/index.ts')).toContain(
            'sendClientReports: options.sendClientReports ?? true,'
        );
        const client = sdkModule('node', 'src/sdk/client.ts');
        expect(client).toContain('if (this.getOptions().sendClientReports) this._flushOutcomes();');
        expect(client).toContain('if (clientOptions.sendClientReports) {');
    });

    it('the installed edge SDK still flushes only when it is set', () => {
        expect(sdkModule('vercel-edge', 'src/client.ts')).toContain(
            'if (this.getOptions().sendClientReports) this._flushOutcomes();'
        );
    });
});

// Interaction timings (INP) are the one thing the browser SDK sends on its
// own, outside any page-load trace: a "standalone span" per timed click or key
// press. Sentry's servers store the address such a span arrives from as
// client.address, whatever the SDK is told to collect, which they do not do for an
// error report or a page-load trace. Measured in Sentry on 2026-10-12: all 24
// stored interaction spans of the last 30 days held one. So the tracing
// integration is rebuilt with them off, and nothing standalone leaves the page.
describe('withoutInteractionSpans', () => {
    const named = (...names: string[]) => names.map((name) => ({ name }));
    const config = () => readFileSync(fileURLToPath(new URL('../sentry.client.config.ts', import.meta.url)), 'utf8');

    it('puts the rebuilt tracing integration where the default one stood', () => {
        const rebuilt = { name: 'BrowserTracing' };
        const defaults = named('EventFilters', 'HttpContext', 'BrowserTracing', 'Dedupe');
        const out = withoutInteractionSpans(defaults, () => rebuilt);
        expect(out.map((i) => i.name)).toEqual(['EventFilters', 'HttpContext', 'BrowserTracing', 'Dedupe']);
        expect(out[2]).toBe(rebuilt);
        expect(out[0]).toBe(defaults[0]);
    });

    it('builds nothing when the defaults hold no tracing integration', () => {
        let built = 0;
        const defaults = named('EventFilters', 'HttpContext');
        const out = withoutInteractionSpans(defaults, () => {
            built += 1;
            return { name: 'BrowserTracing' };
        });
        expect(out).toEqual(defaults);
        expect(built).toBe(0);
    });

    it('names the tracing integration as the installed SDK does', () => {
        expect(sdkModule('browser', 'src/tracing/browserTracingIntegration.ts')).toContain(
            'const BROWSER_TRACING_INTEGRATION_ID = "' + BROWSER_TRACING_INTEGRATION + '";'
        );
    });

    // On by default, and off only through this option: if a release renames it
    // or stops reading it here, the config line below would go on passing while
    // the spans, and the addresses, came back. Since 11.0 the timings come from
    // a WebVitals integration that browserTracing adds, and enableInp false
    // reaches it as "inp" in its ignore list. Since 11.14 the default sits in
    // DEFAULT_FORWARDED_OPTIONS, spread ahead of the options a config passes,
    // so an explicit false still wins; the spread order is read too. With "inp"
    // ignored, neither the span nor the interaction listener is set up.
    it('the installed SDK still sends interaction spans unless enableInp is false', () => {
        const tracing = sdkModule('browser', 'src/tracing/browserTracingIntegration.ts');
        expect(tracing).toContain('enableInp: true,');
        expect(tracing).toMatch(/\.\.\.DEFAULT_FORWARDED_OPTIONS,\s*\.\.\.options\s*\}/);
        expect(tracing).toContain(
            'ignore: enableInp || ignore.includes("inp") ? ignore : [...ignore, "inp"]'
        );
        const vitals = sdkModule('browser', 'src/integrations/webVitals.ts');
        expect(vitals).toMatch(/if \(!ignored\.has\("inp"\)\) \(0, _sentry_browser_utils\.trackInpAsSpan\)\(/);
        expect(vitals).toMatch(
            /if \(!ignored\.has\("inp"\)\) \(0, _sentry_browser_utils\.registerInpInteractionListener\)\(/
        );
    });

    it('@sentry/nextjs still builds its own with no options, so it has to be replaced', () => {
        expect(sdkModule('nextjs', 'src/client/index.ts')).toContain(
            'customDefaultIntegrations.push(require_browserTracingIntegration.browserTracingIntegration());'
        );
    });

    // The two other standalone spans the SDK can send (layout shift and
    // largest paint) were experiments in 10.x, off unless a config asked for
    // them. In 11.x they are sent as spans of their own only when spans
    // stream; under traceLifecycle 'static' they stay on the page-load span.
    it('sentry.client.config.ts rebuilds it with interaction spans off and turns no experiment on', () => {
        const src = config();
        expect(src).toContain('Sentry.browserTracingIntegration({ enableInp: false })');
        expect(src).not.toContain('_experiments');
        expect(src).toMatch(/^\s+traceLifecycle: 'static',\r?$/m);
        const vitals = sdkModule('browser', 'src/integrations/webVitals.ts');
        expect(vitals).toContain(
            'const trackClsOnPageloadSpan = !spanStreamingEnabled && !ignored.has("cls");'
        );
        expect(vitals).toContain(
            'const trackLcpOnPageloadSpan = !spanStreamingEnabled && !ignored.has("lcp");'
        );
        expect(vitals).toMatch(
            /if \(spanStreamingEnabled\) \{\s*if \(!ignored\.has\("lcp"\)\) \(0, _sentry_browser_utils\.trackLcpAsSpan\)\([^)]*\);\s*if \(!ignored\.has\("cls"\)\) \(0, _sentry_browser_utils\.trackClsAsSpan\)\(/
        );
    });
});
