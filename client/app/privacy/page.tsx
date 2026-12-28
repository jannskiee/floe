import type { Metadata } from 'next';
import {
    InlineCode,
    LegalCallout,
    LegalLedger,
    LegalLink,
    LegalList,
    LegalSection,
    LegalShell,
    sectionIndex,
} from '@/components/legal/LegalShell';
import { sharedOpenGraph, sharedTwitter } from '@/lib/socialMetadata';
import { REQUEST_REPORT_ADDRESS } from '@/lib/request/report';

export const metadata: Metadata = {
    // Bare title: the "%s - Floe" template in app/layout.tsx adds the suffix.
    title: 'Privacy Policy',
    description:
        'How Floe handles your data: files stream peer to peer and are never stored. What the signaling server, the relay, analytics and error monitoring each see.',
    alternates: {
        canonical: '/privacy',
    },
    // Spread before overriding: a bare object here would replace the root's
    // whole openGraph block and drop the images with it.
    openGraph: { ...sharedOpenGraph, title: 'Floe Privacy Policy' },
    twitter: { ...sharedTwitter, title: 'Floe Privacy Policy' },
};

// Every sentence below was checked against the code it describes on
// 2026-09-05 (server/server.js, server/turn.js, client/sentry.*.config.ts,
// client/app/layout.tsx, cli/, desktop/) and against docs/security-privacy.mdx.
// The request link sentences were checked on 2026-10-03 against feat cda29a4
// (server/server.js request rooms, client/lib/scrubUrl.ts,
// client/lib/analyticsPath.ts, client/lib/request/report.ts,
// client/lib/request/lostRecord.ts, desktop/transfer.go endRequestDrop,
// desktop/frontend/src/history.ts).
// The desktop paragraph's Make link clause and the Notifications row follow
// the H7 spec (no Beta switch, Settings > Notifications). They, the History
// row's Auto-accept clause (history.ts entry.auto), the ended mark and the
// open-link count (server.js endedLinks, liveByKey) and the reservation grace
// (10 to 11 minutes with the sweep, so "about 10") were rechecked on
// 2026-10-08 against rl/QA-FIX 04a5eee.
// The received-files paragraph and the device-memory item were rechecked on
// 2026-10-02 against client/lib/transfer/receiver.ts,
// client/components/P2PTransfer.tsx and Chromium's blob storage
// (blob_memory_controller.cc).
// Rechecked on 2026-10-11: when a code is retired (server.js forgetCode,
// destroyRoom), the relay credential window (turn.js CF_CACHE_MS), the room
// seal (server.js sealDigest, roomMeta.keys), the address a peer object holds
// while its socket is open (createSocketIOPeer, createWSPeer), the Sentry
// relayEnabled context, the Umami reason labels (lib/peerErrors.ts,
// lib/transfer/receiver.ts ReceiveFailure, P2PTransfer.tsx 'peer-reason') and
// the request link save folder (desktop/requestlink.go requestDefaultDirFn).
// Rechecked on 2026-10-19: nine reason labels, since ReceiveFailure gained
// 'storage-full' (lib/transfer/receiveFailure.ts).
// Rechecked on 2026-11-02, for the link key on a share link: what a link carries and
// what the receiving page checks (lib/linkKey.ts, lib/transfer/keyCheck.ts,
// lib/transfer/keySession.ts, components/P2PTransfer.tsx), the warning a failed check
// sends (lib/keyCheckReport.ts), and ten reason labels, with 'unverified'
// (TRANSFER_FAILED_REASONS in lib/peerErrors.ts, which lib/privacyText.test.ts ties
// to the word).
// Rechecked on 2026-11-03, for the link key on a request link: what the /r page reads
// and checks (lib/request/requestLink.ts, components/RequestVisitor.tsx,
// lib/request/visitorState.ts) and the warning it sends, the same one by the same helper
// (lib/keyCheckReport.ts, role visitor).
// Rechecked on 2026-11-05, for floe 1.12 and Floe Desktop 1.1, which make and check keyed
// links (cli/engine/linkkey, cli/engine/transfer/keycheck.go), and for the log sentence, read
// from the floe.one VM that day: the running Caddy has no access log on any server, and neither
// its journal over 7 days nor PM2's log held a /api/code/ path. A code travels in that path, so
// turning a request log on there has to change the sentence.
// Rechecked on 2026-10-14: the browser's Sentry reports carry breadcrumbs
// (the SDK's default clicks, navigations, fetch and XHR addresses and console
// lines), each scrubbed of the room link by beforeBreadcrumb
// (lib/scrubUrl.ts scrubBreadcrumb), so the Error monitoring list names them.
// The same day: the desktop paragraph's WebView2 sentence matches the GitHub
// installer, which downloads the runtime during setup, and the app's own
// check at start (desktop/main.go webview2Hint).
// Rechecked on 2026-10-16: a request link's two counts outlive the drop in a
// tab the browser discarded, until that tab loads again (takeLost always
// removes them) or is closed (sessionStorage goes with it), in
// lib/request/lostRecord.ts; the sentence says so (owner answer 11). The same
// day every Sentry send hook was made to fail closed (lib/failClosed.ts),
// which narrows what can leave and changes no sentence here. Also that day, for
// desktop-v0.3.2: the History row's sentence on a drop Floe was closed during
// (desktop/requestquit.go quitDrop, takeQuitDrop: label, counts and sizes,
// folder, at most 200 names, Auto-accept and the write time, beside desktop.json, removed when the drop ends or read once
// and removed at the next start).
// Rechecked on 2026-10-12: Sentry is sent no session data, from the browser
// (sentry.client.config.ts `integrations`) or from the server
// (sentry.server.config.ts `integrations`; see lib/sentryIntegrations.ts), so
// the Error monitoring section names none. If either line is ever removed, a
// sentence disclosing what it sends has to come back with it.
// The same day, under the same rule: Sentry is sent no client reports
// (`sendClientReports: false` in all three Sentry configs), no device or
// network hints on a traced page load (lib/deviceHints.ts) and no interaction
// timings (`enableInp: false`, lib/sentryIntegrations.ts), so the section
// names none of them. Nor does it name a location. Sentry's servers used to
// derive one from the address a report arrives from: measured in Sentry on
// 2026-10-12, in aggregate, stored page-load traces and error reports held a
// country, most of them a region and a city, and none an address. Every
// report, from the browser and from the site's own server, now leaves with an
// empty location field, which makes
// Sentry's servers skip that lookup (lib/noLocation.ts, measured against the
// real ingest on 2026-10-12), so the item that disclosed it is gone. If that
// line is ever removed, or a later check finds a location on a browser report
// again, the item comes back: "Approximate location (country, region, and
// city), which Sentry works out from the IP address a report arrives from".
// Interaction timings are off for a different reason: every stored one held
// the address it arrived from. The section makes no claim about what Sentry
// keeps of an address, only about what the page sends.
// Rechecked on 2026-10-19, for @sentry/nextjs 11.8.0: "no cookies and no IP
// address" now rests on the dataCollection block all three configs pass
// (lib/sentryDataCollection.ts, equal to what 10.x made of sendDefaultPii
// false), and the reports of base and head production builds, compared field
// by field, held nothing the section does not cover (the owner kept the text).
// Rechecked on 2026-12-03, for @sentry/nextjs 11.18.0: the same device and
// network hints, the same session, client-report and interaction-timing gates,
// and the same dataCollection resolution, read in the installed SDK by the
// tests of lib/sentryIntegrations.ts, lib/deviceHints.ts and
// lib/sentryDataCollection.ts. The LCP and INP subparts of 11.17 are numbers on
// spans Floe does not send, and the SDK configuration report of 11.14 is in no
// default integration list. The text is unchanged.
// Rechecked on 2026-12-28 for the tracker: the pinned copy in public/vendor
// (lib/umamiPin.ts, components/UmamiScript.tsx) reports to Umami's collector,
// keeps nothing on the device, and counts Back and Forward as page views in the
// same words as any other; umamiBeforeSend (lib/analyticsPath.ts) takes the
// title out of every payload.
// Rechecked on 2026-12-25: each side learns the other's address while the two
// look for a path, whichever path then carries the files; Umami's policy of
// 2026-10-19, which says that logs of its own and of its infrastructure
// providers may hold addresses and its analytics records do not; Share, which
// writes the clipboard after any failure but a cancel
// (P2PTransfer.tsx handleShare); the notification keys under CLSID (Wails and
// go-toast write one each when desktop/app.go calls InitializeNotifications,
// so the page gives no count of entries); and the private copy of the
// profile folder that Windows can give the Microsoft Store build and deletes
// with it.
// Rechecked on 2026-11-01: a click breadcrumb holds no aria-label, title or alt
// (lib/scrubUrl.ts dropSelectorWords, which also covers the page load's
// lcp.element and cls.source attributes). The worker (public/sw.js, floe-cache-v7)
// answers from its store only when fetch rejects, for documents and build files alike.
// When a flag, label, hostname or number changes, this page changes with it.
const toc = [
    { id: 'transfer', label: 'How the transfer works' },
    { id: 'collect', label: 'Information we collect' },
    { id: 'third-parties', label: 'Third-party services' },
    { id: 'relay', label: 'Relay server' },
    { id: 'errors', label: 'Error monitoring' },
    { id: 'analytics', label: 'Usage analytics' },
    { id: 'browser', label: 'The web app on your device' },
    { id: 'desktop', label: 'The desktop app' },
    { id: 'cli', label: 'The CLI' },
    { id: 'contact', label: 'Contact & reports' },
];

export default function PrivacyPolicy() {
    return (
        <LegalShell
            document="privacy"
            title="Privacy policy"
            dates={[{ label: 'Last updated', iso: '2026-12', text: 'December 2026' }]}
            historyHref="https://github.com/jannskiee/floe/commits/main/client/app/privacy/page.tsx"
            toc={toc}
            intro={
                <LegalCallout label="The short version" tone="summary">
                    <p>
                        Floe is a <strong>peer-to-peer</strong> file transfer service. Your files
                        stream directly from the sender&apos;s device to the receiver&apos;s device
                        whenever possible, encrypted from end to end.
                    </p>
                    <p>
                        <strong>We do not store, view, or process your files.</strong> In direct
                        connections, files never touch our servers. In relay connections, the
                        encrypted file data passes through a relay, a server that only forwards it
                        (a TURN relay; on floe.one, Cloudflare&apos;s network), and it cannot decrypt
                        or inspect the files.
                    </p>
                    <p>
                        The only lasting tally our own servers keep is one anonymous number: the
                        running total of bytes transferred across all users, shown by the counter on
                        our homepage. You can opt out of contributing to it.
                    </p>
                    <p>
                        The website also uses cookieless, anonymous analytics and error monitoring,
                        described below.
                    </p>
                    <p>
                        This policy describes floe.one and the servers we run for it. Floe is open
                        source, and an instance someone else hosts is theirs to run, under their own
                        policy.
                    </p>
                </LegalCallout>
            }
        >
            <LegalSection id="transfer" index={sectionIndex(toc, 'transfer')} title="How the transfer works">
                <p>
                    When you send a file, we use <strong>WebRTC</strong> to open a connection between
                    you and the recipient. Our signaling server introduces the two devices and then
                    steps aside. In most cases, data then flows directly between the two devices,
                    whether each one is a browser, Floe Desktop, or the CLI. When a direct path is not
                    available, a TURN relay (on floe.one, Cloudflare&apos;s network) bridges the
                    connection. Even through the relay, files remain encrypted, and the relay only
                    forwards them.
                </p>
                <p>
                    The encryption is WebRTC&apos;s own (DTLS), with keys that exist only on the two
                    devices for that one transfer. The codes the two devices use to recognize each
                    other (their certificate fingerprints) pass through our signaling server. A link
                    made in the web app, <InlineCode>floe</InlineCode> 1.12 or later, or Floe Desktop
                    1.1 or later also carries a random link key in its fragment, which no server
                    receives. Once the two devices connect, each one that holds the link key
                    proves it to the other, tied to the certificates actually in use, and the
                    receiving device stops the transfer before any file arrives if the sender cannot.
                    So a server that swaps the fingerprints on such a link is caught. A room code, and
                    a link made by an older <InlineCode>floe</InlineCode> or Floe Desktop, carries no
                    link key, and <InlineCode>floe</InlineCode> before 1.12 and Floe Desktop before 1.1
                    do not check the link key when receiving. A sender on a share link does not yet
                    refuse a receiver that cannot show the link key, unless you use{' '}
                    <InlineCode>floe send --link-only</InlineCode>, and it sends a file&apos;s name and
                    size before that check has finished, so in those cases you are still trusting that
                    server; the full list of what Floe
                    does not protect against is in{' '}
                    <LegalLink href="https://www.floe.one/docs/how-it-works/known-limitations">
                        Known limitations
                    </LegalLink>
                    .
                </p>
                <p>
                    Peer-to-peer means the two devices connect to each other, so each learns the
                    other&apos;s IP address, in the same way a video call does. They exchange addresses
                    while they look for a path, so this holds even when the files then go through the
                    relay. A receiver page joins the room as soon as the link opens, with no click, and
                    your browser begins exchanging its network addresses with the sender at that
                    point. If you would rather not reveal your address to the other person, turn on
                    &quot;Hide my IP address&quot; in Floe Desktop, or use the CLI&apos;s{' '}
                    <InlineCode>--relay-only</InlineCode> flag (or{' '}
                    <InlineCode>FLOE_RELAY_ONLY=1</InlineCode>). Your side then goes through the
                    relay, and the other person sees the relay&apos;s address instead of yours. The
                    cost: relayed transfers are slower and capped at 2 GB. The web app has no equivalent: its &quot;Network relay
                    fallback&quot; checkbox does the opposite, turning the relay off so only a direct
                    connection is attempted.
                </p>
                <p>
                    A request link works the other way around. You make it in Floe Desktop and send it
                    to someone, and they open it in their browser, or run{' '}
                    <InlineCode>floe send --to</InlineCode> with it, to send files to your PC. The
                    browser page joins nothing until they click Send. From that click, or from the
                    moment the command runs, the two of you learn each other&apos;s IP address,
                    before you accept or decline, unless that side hides it: the request link page
                    has its own &quot;Hide my IP (relay only, 2 GB per drop)&quot; checkbox, the CLI
                    has <InlineCode>--relay-only</InlineCode>, and Floe Desktop&apos;s setting covers
                    your side.
                </p>
            </LegalSection>

            <LegalSection id="collect" index={sectionIndex(toc, 'collect')} title="Information we collect">
                <LegalLedger
                    rows={[
                        {
                            term: 'Files',
                            body: <p>We do not collect or store any files.</p>,
                        },
                        {
                            term: 'Connection setup',
                            body: (
                                <>
                                    <p>
                                        To pair two devices, our signaling server receives the room id and
                                        relays the WebRTC connection messages (offers, answers, and ICE
                                        candidates, which carry each device&apos;s network addresses)
                                        between them. It checks each message&apos;s size and shape,
                                        forwards it from memory without keeping or logging it, and keeps
                                        nothing once the room closes. When the sender uses the CLI or Floe
                                        Desktop, the server also maps a random three-word code to the room
                                        id, and drops that mapping when the receiver joins or the room
                                        closes, or after about ten minutes if neither happens.
                                    </p>
                                    <p>
                                        A request link is the one exception: the server holds its room, with a hash
                                        of the link&apos;s secret token and never the token itself, while
                                        the link is open and for about 10 minutes after Floe Desktop
                                        disconnects. When a link that someone has connected through is
                                        closed, it keeps the link&apos;s room id with a mark saying it was
                                        used, for a day. For any other link it keeps the room id and the
                                        link&apos;s end time until a day after it ends, so a late visitor
                                        can be told it ended. All of it is in memory only.
                                    </p>
                                </>
                            ),
                        },
                        {
                            term: 'Metadata',
                            body: (
                                <p>
                                    Filenames and sizes travel between the two devices over the
                                    encrypted data channel so the receiver can see what is arriving.
                                    File names never reach our signaling server, and the only size it
                                    is ever told is the byte total in the next row. On a relayed
                                    transfer they pass through the relay in the same encrypted stream
                                    as the file data, which the relay cannot read.
                                </p>
                            ),
                        },
                        {
                            term: 'Byte total',
                            body: (
                                <>
                                    <p>
                                        When a transfer completes, the receiving side reports only the
                                        number of bytes it received. A request link drop that stops
                                        after it was accepted reports the bytes of the files it saved,
                                        once, unless you turned off the switch below. We add this to
                                        one shared, all-time counter of total bytes transferred, shown
                                        on our homepage and stored as a single number in a hosted
                                        Redis database (Upstash). The sender never reports. We do not
                                        store file names, file contents, or any link between this
                                        number and you.
                                    </p>
                                    <p>
                                        You can opt out: uncheck &quot;Contribute to global stats&quot;
                                        on the receiver view in the browser or in Floe Desktop&apos;s
                                        Settings, or use <InlineCode>--no-report</InlineCode> (or set{' '}
                                        <InlineCode>FLOE_NO_STATS=1</InlineCode>) with the CLI. This
                                        switch covers the public counter and nothing else: on floe.one
                                        the site analytics described under Usage analytics record a
                                        transfer&apos;s outcome separately, and the desktop app and the
                                        CLI send no such event.
                                    </p>
                                </>
                            ),
                        },
                        {
                            term: 'IP addresses',
                            body: (
                                <>
                                    <p>
                                        Our signaling server holds your IP address in memory while your
                                        app is connected to it and, to rate-limit abuse, for at most about
                                        two minutes after your last request, and the server itself writes
                                        no log of it. Like all web servers, the reverse proxy in front of
                                        it and the providers that host us may log connection request IP
                                        addresses for security and abuse prevention. We do not link any of
                                        this to your identity.
                                    </p>
                                    <p>
                                        While a room made by a share link or a code
                                        is open, the server also keeps a scrambled marker for each network
                                        in it, never the address itself, so that a device on a third
                                        network cannot take a seat. The marker is a keyed hash of the
                                        network address (an IPv4 address in full, an IPv6 address by its
                                        /64 prefix) of each device that has sent connection messages
                                        through that room, kept in memory only and deleted with the room.
                                    </p>
                                    <p>
                                        To hold each network to 20 new request links a day, the
                                        server keeps the times of new links for 24 hours under a keyed
                                        hash of the address, never the address itself, and under the same
                                        hash it counts the links each network has open, to hold it to 10
                                        at a time.
                                    </p>
                                    <p>
                                        Others can see your IP address too. The other person, and how to
                                        hide it from them, is under How the transfer works. Cloudflare is
                                        under Relay server, services such as Google and GitHub are under
                                        Third-party services, and Umami&apos;s logs are under Usage
                                        analytics.
                                    </p>
                                </>
                            ),
                        },
                    ]}
                />
            </LegalSection>

            <LegalSection id="third-parties" index={sectionIndex(toc, 'third-parties')} title="Third-party services">
                <p>
                    Floe uses third-party infrastructure providers for hosting and connection setup.
                    The web app is hosted on Vercel and the signaling server runs on Microsoft Azure.
                    Connection setup uses Cloudflare on every transfer, direct or relayed, and relayed
                    file data passes through Cloudflare&apos;s TURN network; Relay server below says
                    exactly what it sees. Your app may not get relay credentials from our signaling
                    server: the server can be unreachable, can have rate limited you, or can have
                    none to hand out at that moment. It then falls back to Google&apos;s public STUN
                    servers (<InlineCode>stun.l.google.com</InlineCode> and{' '}
                    <InlineCode>stun1.l.google.com</InlineCode>; STUN is a service that tells a
                    device its own public address) to learn its own public address. Google then sees your IP address and nothing about the transfer; STUN carries no
                    file data.
                </p>
                <p>
                    The running total behind the homepage counter is stored in a hosted Redis database
                    (Upstash); the only thing ever written there is that single number, by our server,
                    never by your device. Floe Desktop and the CLI contact GitHub only to check for or
                    download updates: Floe Desktop&apos;s GitHub build at most once a day after a check
                    succeeds (a failed check is tried again at the next start) unless you turn the
                    check off (Microsoft Store builds never check), and the CLI only when you run{' '}
                    <InlineCode>floe version</InlineCode>, <InlineCode>floe update</InlineCode>, or{' '}
                    <InlineCode>floe update --check</InlineCode>. Both are described in their own
                    sections below. The documentation at floe.one/docs is served by Mintlify, a
                    third-party documentation host: requests to those pages reach Mintlify, its pages
                    load Mintlify&apos;s own scripts, and Mintlify may collect page-view data there.
                </p>
                <p>
                    For usage analytics we use only Umami, which is cookieless and does not track you
                    across sites, and for error monitoring we use Sentry. Both apply to the floe.one
                    website only and are described below; the desktop app and the CLI have neither,
                    and a self-hosted copy of Floe ships with both turned off.
                </p>
                <p>
                    The link you share carries its room id, and on a link made in the web app,{' '}
                    <InlineCode>floe</InlineCode> 1.12 or later, or Floe Desktop 1.1 or later, a link
                    key, in the URL fragment (the part after the{' '}
                    <InlineCode>#</InlineCode>). Browsers never include the fragment in HTTP requests,
                    so it stays out of hosting logs and referrer headers, and our analytics script is
                    configured to drop it as well; what our error monitoring receives is described
                    under Error monitoring. Links from the web app and Floe Desktop also carry a short
                    random marker before the <InlineCode>#</InlineCode> (the{' '}
                    <InlineCode>?s=</InlineCode> part); it exists only so each link opens as a
                    distinct page, it says nothing about you or the room, and links printed by the CLI
                    do not carry one. Our signaling server receives the room id when your app joins
                    the room to be paired with your peer, and, for a transfer started from the CLI or
                    Floe Desktop, when it registers the three-word code that stands in for the link.
                    Both are held in memory only: the room is dropped when the last device leaves it,
                    and a code&apos;s mapping to its room id is dropped when the receiver joins or the
                    room closes, and about ten minutes after the code was made at the latest. Our
                    signaling server does not write either to its log, and the proxy in front of it
                    keeps no request log. Our signaling server never receives the link key, which stays
                    in the link and in the memory of the page that read it.
                </p>
                <p>
                    A request link looks like <InlineCode>floe.one/r/&lt;link id&gt;#&lt;room id&gt;</InlineCode>
                    . The room id after the <InlineCode>#</InlineCode> works like a share link&apos;s
                    and stays out of logs the same way. The link id before it is part of the page
                    address, so Vercel&apos;s request logs see it; it names one link without the room id,
                    so a report or a block can point at that one link, and our signaling server never
                    receives it. A request link that carries a link key holds it after the room id, as{' '}
                    <InlineCode>#&lt;room id&gt;.&lt;link key&gt;</InlineCode>. The page keeps it in
                    memory and never sends it to any server. It proves it to the computer that made the
                    link, and it names no file until that computer has proved it back; if that proof
                    does not come, it sends no file and says so. Our analytics script does not load on
                    a request link&apos;s page at all, and our error monitoring removes the link id from
                    the address before anything is sent. A link key check that does not pass on that
                    page sends the one warning described under Error monitoring, and nothing else about
                    the check. Mail security services that rewrite links may see the whole link.
                </p>
                <p>
                    Please refer to each provider&apos;s privacy policy regarding data handling:{' '}
                    <LegalLink href="https://vercel.com/legal/privacy-notice">Vercel</LegalLink>,{' '}
                    <LegalLink href="https://www.microsoft.com/privacy/privacystatement">
                        Microsoft
                    </LegalLink>
                    , <LegalLink href="https://www.cloudflare.com/privacypolicy/">Cloudflare</LegalLink>
                    , <LegalLink href="https://mintlify.com/legal/privacy">Mintlify</LegalLink>, and the
                    Sentry and Umami policies linked in the sections below.
                </p>
            </LegalSection>

            <LegalSection id="relay" index={sectionIndex(toc, 'relay')} title="Relay server">
                <p>
                    When a direct connection cannot be established, file data is routed through
                    Cloudflare&apos;s TURN relay network (<InlineCode>turn.cloudflare.com</InlineCode>
                    ). The relay forwards encrypted packets it cannot decrypt: the keys exist only on
                    the two devices. Cloudflare states that it only relays those packets and cannot
                    decrypt or inspect their content. Relay sessions are
                    limited to 2 GB per session, which for a request link means per drop.
                </p>
                <p>
                    Cloudflare is involved before the route is decided, not only when a relay is
                    needed. To find a working path, your app asks Cloudflare&apos;s STUN server (
                    <InlineCode>stun.cloudflare.com</InlineCode>) for its own public address and,
                    unless you turned relay fallback off in the browser or passed{' '}
                    <InlineCode>--no-relay</InlineCode> to the CLI, reserves a spot on the relay at{' '}
                    <InlineCode>turn.cloudflare.com</InlineCode> in case the direct path fails (a
                    standby relay allocation). That happens on every transfer,
                    whichever route wins, so Cloudflare sees your IP address and the timing of the
                    connection attempt on every transfer. File data crosses Cloudflare only when the
                    relay is the route that wins.
                </p>
                <p>
                    Before connecting, your app fetches relay credentials, a password for the relay,
                    from our signaling server. On floe.one the server gets a new set from Cloudflare
                    every few minutes, each valid for 24 hours, and gives the same set to everyone
                    who asks until it gets the next one. They are not tied to you, your device, or an
                    account.
                </p>
                <p>
                    The relay is a hop both devices connect to, so Cloudflare sees both IP addresses
                    and the timing and amount of data it forwards, and may log that for its own
                    security purposes. See{' '}
                    <LegalLink href="https://www.cloudflare.com/privacypolicy/">
                        Cloudflare&apos;s privacy policy
                    </LegalLink>{' '}
                    for its handling of that data.
                </p>
            </LegalSection>

            <LegalSection id="errors" index={sectionIndex(toc, 'errors')} title="Error monitoring">
                <p>
                    The <strong>web app</strong> uses Sentry to monitor application errors and a 10%
                    sample of page performance traces. This applies to the floe.one website only; the
                    desktop app and the CLI contain no error monitoring. Sentry is configured to
                    attach no cookies and no IP address to what it sends; each error report and trace
                    does carry the page address, your browser&apos;s user agent, and the page that
                    referred you. It may capture:
                </p>
                <LegalList
                    items={[
                        'Error stack traces and browser metadata (browser version, OS, device type, approximate device memory, language, and time zone)',
                        'Connection type (direct or relay), whether relay fallback was on, transfer progress, file count, and total size, sent with an error report or with a page performance trace that falls in the 10% sample',
                        'A short trail of what happened just before: clicks, page changes, the addresses of network requests, and console lines, with the room link removed from each',
                        'One warning when a link key check does not pass: which side it was, how the check read the certificate, the outcome, and whether the page was set to stop on it, each a fixed label, with no link, no key, and nothing the other device sent',
                    ]}
                />
                <p>
                    Session replay is <strong>not</strong> enabled. Floe used to record a sample of
                    browser sessions. A recording reported the page address, and on a receiver page
                    that address contains the room link, so replay was removed rather than kept: the
                    room link is the only thing protecting a transfer.
                </p>
                <p>
                    Sentry does <strong>not</strong> capture file names or file contents, and Floe
                    sends it nothing that names you: there are no accounts, so there is no name or
                    email address to send. A click is recorded without the label of what you clicked,
                    because the labels of Floe&apos;s Remove and Download buttons name a file. The room
                    link, its link key included, is stripped from every error
                    report, breadcrumb, and performance trace before it is sent, and on a request
                    link&apos;s page the link id in the address is removed as well.{' '}
                    <LegalLink href="https://sentry.io/privacy/">Sentry Privacy Policy</LegalLink>.
                </p>
            </LegalSection>

            <LegalSection id="analytics" index={sectionIndex(toc, 'analytics')} title="Usage analytics">
                <p>
                    The <strong>web app</strong> uses Umami Cloud, the hosted analytics service run by
                    Umami&apos;s makers, to understand how the service is used. This applies to the
                    floe.one website only; the desktop app and the CLI contain no analytics. Umami
                    collects:
                </p>
                <LegalList
                    items={[
                        'Transfer outcomes: for a completed transfer, the number of files, the total size in bytes, whether you were sending or receiving, whether the connection was direct or relayed, and, when you were sending, whether the receiver proved the link key (yes or no); for a failure, your role, one of ten fixed labels (for example "ice-failed" or "out-of-memory"), and, when you were sending, the file count and total size',
                        "Which download button you clicked on the download page, the homepage, or the navigation bar, and, when Floe opens inside another app's built-in browser (such as Facebook or Instagram), the name of that app and whether it was Android or iOS",
                        'Standard page view data: the page path, referring site, browser, operating system, device type, screen size, and language',
                        'Your approximate location (country, region, and city), which Umami works out from your IP address; its analytics records do not hold the address',
                    ]}
                />
                <p>
                    Umami does not use cookies and stores nothing on your device. Its analytics
                    records do not hold your IP address: the address and your browser signature are
                    hashed with a salt that rotates on a schedule, so Umami can count a returning
                    visitor for a while by that hash. The hash is tied to floe.one, so it cannot
                    follow you to other websites. Umami&apos;s policy says that Umami and its
                    infrastructure providers may also record IP addresses in operational and security
                    logs, which are separate from its analytics records. File names and file contents
                    are never recorded. Umami is configured to drop the URL fragment and the query string
                    before reporting a page view, so the room link never reaches it, and Floe takes the
                    page title out of everything it sends. Umami does not
                    load on a request link&apos;s page at all. If your browser sends the Do Not Track
                    signal, Umami records nothing at all for your visit.{' '}
                    <LegalLink href="https://umami.is/privacy">Umami Privacy Policy</LegalLink>.
                </p>
                <p>
                    The script that does this does not load from Umami. floe.one serves its own copy of
                    it, which we read through before using, and your browser refuses to run that copy
                    if any of its bytes have changed. Its reports still go from your browser to
                    Umami&apos;s service.
                </p>
            </LegalSection>

            <LegalSection id="browser" index={sectionIndex(toc, 'browser')} title="The web app on your device">
                <p>
                    The web app keeps a few small things in your browser, and none of them leave it.
                    So that floe.one can open without a network, your browser caches the app&apos;s
                    pages and build files, the same files every visitor downloads, and uses those copies
                    only when it cannot reach the network; that
                    cache never holds file data, anything from our API, or a request link&apos;s page. Your &quot;Contribute to
                    global stats&quot; choice is remembered in this browser&apos;s local storage, and a
                    timestamp is kept for the life of the tab to avoid reload loops after a new version
                    is deployed.
                </p>
                <p>
                    Files you receive stay with your browser until you close or leave the page: in
                    memory, or, for large files in Chrome and Edge, partly in the browser&apos;s own
                    temporary files on your disk, which it deletes when the page closes or, if it
                    quits unexpectedly, the next time it starts. Closing the tab discards anything
                    you did not save. Nothing about a transfer&apos;s files is written to the storage
                    a website can read back, with one exception: while a request link&apos;s page is
                    sending, it keeps two numbers in the tab&apos;s own storage, how many files
                    arrived and how many there are, so it can still say how far the drop got if the
                    browser discards the tab. It never stores the link, the room, or a file name, and
                    it clears them when the drop ends; if the browser discarded the tab first, they
                    stay in that tab until it loads again or you close it. While a transfer is running
                    the app asks your browser to keep the screen awake and releases that when the
                    transfer ends. The app writes to your clipboard only when you press Copy, or when
                    you press Share and your browser cannot share the link. It never reads your
                    clipboard, and it never asks for notification permission.
                </p>
            </LegalSection>

            <LegalSection id="desktop" index={sectionIndex(toc, 'desktop')} title="The desktop app">
                <p>
                    Floe Desktop runs the same peer-to-peer engine as the CLI and speaks the same
                    protocol as the web app, as a Windows application. It talks to the same servers
                    the web app does. It contacts our signaling server:
                </p>
                <LegalList
                    items={[
                        'to pair you with your peer, and to register the three-word code it shows;',
                        "only when you click Make link, to check that the server offers request links and to hold the link's room while the link is open;",
                        'to fetch relay credentials.',
                    ]}
                />
                <p>
                    It then streams file data directly between devices, or through the relay
                    described above when no direct path exists or when &quot;Hide my IP address&quot;
                    is on. One more
                    request happens only when you ask for it: the Test button in Settings contacts
                    only the server address you typed. If the Microsoft WebView2 runtime that draws
                    the interface is missing, the installer from GitHub downloads it from Microsoft
                    during setup, and the app offers to download it from Microsoft before it starts.
                    It contains{' '}
                    <strong>no analytics, no error monitoring, and no telemetry</strong>.
                </p>
                <p>
                    It makes two optional requests, each with its own off switch: the same anonymous
                    byte total described above, which you can turn off with &quot;Contribute to global
                    stats&quot; in Settings, and an update check, at most once a day once a check has
                    succeeded (a check that fails is not kept, and the app asks again the next time it
                    starts). The update check (GitHub
                    builds 0.2.3 and later) asks GitHub whether a newer release exists; it carries
                    nothing about you beyond what any web request reveals (your IP address and a user
                    agent), nothing about your files or transfers is in it, and nothing downloads or
                    installs by itself. Turn off &quot;Check for updates&quot; in Settings (or set{' '}
                    <InlineCode>FLOE_NO_UPDATE_CHECK=1</InlineCode>, the same variable the CLI honors)
                    and no request is made at all. Microsoft Store builds never check; the Store
                    updates them itself.
                </p>
                <p>
                    It also adds one privacy switch the web app does not have. The other device learns
                    your IP address while the two connect, as in any peer-to-peer connection. Turn
                    on &quot;Hide my IP address&quot; in Settings and the app uses only the relay, so
                    the other person sees the relay&apos;s address instead; relayed transfers are
                    slower and capped at 2 GB.
                </p>
                <p>Everything else it does stays on your device:</p>
                <LegalLedger
                    rows={[
                        {
                            term: 'Clipboard',
                            body: (
                                <p>
                                    The app reads your clipboard only when you paste (Ctrl+V) to stage
                                    copied files or a screenshot for sending. It never reads the
                                    clipboard in the background.
                                </p>
                            ),
                        },
                        {
                            term: 'Files',
                            body: (
                                <p>
                                    Received files are written to the folder you choose (your Downloads
                                    folder by default). A drop through a request link goes into a new
                                    folder of its own inside the folder you choose for that link (a
                                    Floe folder inside Downloads by default). Nothing is uploaded
                                    anywhere.
                                </p>
                            ),
                        },
                        {
                            term: 'History',
                            body: (
                                <p>
                                    The app keeps a list of your last 50 transfers on your device: for
                                    each one, the direction, the file names (for a received transfer,
                                    the names as saved and the folder they went to), the file count,
                                    the total size, and the time. A drop through a request link that
                                    saved files adds one row too, with your label, how many files
                                    matched their SHA-256 or were renamed, whether Auto-accept took
                                    the drop, and why it stopped if it did; the link itself is never
                                    kept. While a drop arrives, the app also keeps its label, its
                                    counts and sizes, its folder, up to 200 saved file names, and when
                                    it was last written in a small file beside your settings, so a drop the app was closed during still
                                    gets its row; the file is deleted when the drop ends, or read and
                                    deleted the next time the app starts. It never leaves your device. Remove one entry
                                    with Remove inside its row, or all of them with Clear in the History
                                    view. Reset in Settings leaves the list in place. So does uninstalling
                                    the app, except that Windows can delete the list together with the
                                    Microsoft Store build.
                                </p>
                            ),
                        },
                        {
                            term: 'Settings',
                            body: (
                                <p>
                                    Your preferences are stored locally in your user profile.
                                    Uninstalling the app does not remove them, except that Windows can
                                    delete them together with the Microsoft Store build.
                                </p>
                            ),
                        },
                        {
                            term: 'Right-click menu',
                            body: (
                                <p>
                                    The GitHub build can add a &quot;Send with Floe&quot; entry to the
                                    File Explorer right-click menu. To turn it off, use &quot;Show in
                                    right-click menu&quot; in Settings, and the entry is removed. The
                                    installer build turns it on by default: each time the app starts
                                    and the entry is missing, it writes one per-user registry key (with
                                    a command subkey) that holds the app&apos;s location, unless you
                                    have turned the switch off. The portable zip adds the entry only
                                    after you turn the switch on. When it starts, Floe leaves alone an
                                    entry that belongs to another copy of the app, and repairs or
                                    removes one whose program is gone. Turning the switch on in one
                                    copy moves the entry to that copy. The installer&apos;s uninstall
                                    removes the key too. The portable zip has no uninstaller, so turn the switch
                                    off before deleting that build. The Microsoft Store build does not
                                    offer this entry.
                                </p>
                            ),
                        },
                        {
                            term: 'Notifications',
                            body: (
                                <p>
                                    The app shows standard Windows notifications when a transfer
                                    completes or fails and its window is in the background, when
                                    someone wants to send you files through your request link, and
                                    when a drop starts by itself through a link made with
                                    Auto-accept.
                                    A notification never shows a file name, your label, or anything
                                    the sender chose. &quot;Notifications&quot; in Settings turns
                                    them off or makes them silent; a request then still flashes the
                                    taskbar button and shows in the window title. The GitHub
                                    build writes per-user registry entries (under{' '}
                                    <InlineCode wrap>
                                        HKCU\<wbr />Software\<wbr />Classes\<wbr />AppUserModelId
                                    </InlineCode>{' '}
                                    and{' '}
                                    <InlineCode wrap>
                                        HKCU\<wbr />Software\<wbr />Classes\<wbr />CLSID
                                    </InlineCode>
                                    )
                                    and a small icon file in your temp folder, so that Windows can
                                    show Floe&apos;s name and icon on its notifications and can tell
                                    which program they belong to. Uninstalling the app does not remove
                                    those registry entries or the icon file.
                                </p>
                            ),
                        },
                    ]}
                />
                <p>
                    Everything the app keeps on your PC, with where it is and how long it stays, its
                    update check&apos;s last answer and its temporary folders included, is listed in{' '}
                    <LegalLink href="https://www.floe.one/docs/security-privacy#on-your-device-desktop">
                        the security and privacy docs
                    </LegalLink>
                    .
                </p>
                <p>
                    When installed from the Microsoft Store, installation and automatic updates are
                    handled by Microsoft; see{' '}
                    <LegalLink href="https://www.microsoft.com/privacy/privacystatement">
                        Microsoft&apos;s privacy statement
                    </LegalLink>{' '}
                    for what the Store itself collects.
                </p>
            </LegalSection>

            <LegalSection id="cli" index={sectionIndex(toc, 'cli')} title="The CLI">
                <p>
                    The <InlineCode>floe</InlineCode> command line tool runs the same peer-to-peer
                    engine as Floe Desktop. <InlineCode>floe send</InlineCode> and{' '}
                    <InlineCode>floe receive</InlineCode> contact our signaling server (api.floe.one,
                    or the server you name with <InlineCode>--server</InlineCode> or{' '}
                    <InlineCode>FLOE_SERVER</InlineCode>) to register or look up a short code, fetch
                    relay credentials, and pair you with your peer, and then stream file data directly
                    between devices, or through the relay described above when no direct path exists.
                    The CLI contains no analytics, no error monitoring, and no telemetry, and it keeps
                    no history or log of your transfers. It makes two optional requests, each with its
                    own off switch:
                </p>
                <LegalLedger
                    rows={[
                        {
                            term: 'Byte total',
                            body: (
                                <p>
                                    After a transfer completes, <InlineCode>floe receive</InlineCode>{' '}
                                    sends the number of bytes it received to the signaling server it
                                    used, so on a self-hosted server the count goes to that server and
                                    not to us. Pass <InlineCode>--no-report</InlineCode>, or set{' '}
                                    <InlineCode>FLOE_NO_STATS=1</InlineCode>, and no request is made.{' '}
                                    <InlineCode>floe send</InlineCode> never reports.
                                </p>
                            ),
                        },
                        {
                            term: 'Update check',
                            body: (
                                <p>
                                    <InlineCode>floe version</InlineCode> asks GitHub whether a newer
                                    release exists when you run it. An answer is kept for 24 hours in
                                    a small file in your user configuration folder, so once a check
                                    has succeeded it asks at most once a day. A check that fails is
                                    not kept, and the next <InlineCode>floe version</InlineCode> asks
                                    again. The request carries nothing about you beyond what any web
                                    request reveals (your IP address and a generic user agent); nothing
                                    about your files or transfers is in it, and nothing downloads or
                                    installs by itself. Set <InlineCode>FLOE_NO_UPDATE_CHECK=1</InlineCode>{' '}
                                    and no request is made. <InlineCode>floe send</InlineCode> and{' '}
                                    <InlineCode>floe receive</InlineCode> never check, and a build
                                    compiled from source never checks.
                                </p>
                            ),
                        },
                    ]}
                />
                <p>
                    <InlineCode>floe update</InlineCode> is you asking for an update: it fetches the
                    latest release, its checksum file, and the archive for your platform from GitHub,
                    verifies the SHA-256 checksum, and replaces the binary. On an install managed by
                    Homebrew, Scoop, or Winget it stops before any request and points you at your
                    package manager instead.
                </p>
                <p>
                    Received files go to the folder you pass with <InlineCode>-o</InlineCode> (the
                    folder you ran the command in, by default).
                </p>
                <p>
                    <InlineCode>--relay-only</InlineCode> (or{' '}
                    <InlineCode>FLOE_RELAY_ONLY=1</InlineCode>) routes your side through the relay,
                    so the other device sees the relay&apos;s address instead of yours.
                </p>
            </LegalSection>

            <LegalSection id="contact" index={sectionIndex(toc, 'contact')} title="Contact & reports">
                <p>
                    Questions about this policy, bug reports, and abuse reports go to our public
                    issue tracker:{' '}
                    <LegalLink href="https://github.com/jannskiee/floe/issues">
                        github.com/jannskiee/floe/issues
                    </LegalLink>
                    . Two things should not go there. If you have found a security vulnerability,
                    report it privately through GitHub&apos;s{' '}
                    <LegalLink href="https://github.com/jannskiee/floe/security/advisories/new">
                        Report a vulnerability
                    </LegalLink>{' '}
                    form or the email address in our{' '}
                    <LegalLink href="https://github.com/jannskiee/floe/security/policy">
                        security policy
                    </LegalLink>
                    , so the problem is not public before there is a fix. If an abuse report includes
                    personal details about anyone, or copies of the content itself, send it through
                    those same private channels instead of opening a public issue.
                </p>
                <p>
                    Because Floe is peer-to-peer, transferred content never sits on our servers: a
                    direct transfer never touches them, and a relayed one passes through the relay only
                    as encrypted packets it cannot read. We cannot see, store, or remove files that
                    users send to each other. What we can do in response to a report is limited, and
                    we would rather say so plainly. Our signaling server keeps no record of who joined
                    which room once that room has closed, and the relay credentials it hands out are
                    shared by everyone who asks within the same few minutes rather than issued per
                    person, so we cannot identify a particular sender after the fact or cut off their
                    relay access alone. Per-address rate limits and a few fixed caps apply to everyone
                    automatically, and that is the extent of what the service does on its own.
                </p>
                <p>
                    To report a request link, use &quot;Report this link&quot; at the bottom of its page,
                    or write to{' '}
                    <LegalLink href={`mailto:${REQUEST_REPORT_ADDRESS}`}>{REQUEST_REPORT_ADDRESS}</LegalLink>{' '}
                    with the part of the link before the <InlineCode>#</InlineCode>. Never post a whole
                    request link anywhere public: the part after the <InlineCode>#</InlineCode> lets
                    anyone use it. What we can do about a reported request link is limited as well: we
                    can turn request links off for everyone, or wait for the link to
                    end on its own, which it does within about 7 days of being made. We still cannot tell who made it
                    or who used it.
                </p>
                <p>
                    If you believe Floe is being used to send you illegal or harmful content, do not
                    open further links or codes from that sender (a transfer only starts when you open
                    one, and the command line asks before it accepts) and report the details as
                    described above. If someone you did not expect tries to send you files through
                    your request link, click Decline (or Cancel drop, on a link made with
                    Auto-accept), close the link, and report it.
                </p>
            </LegalSection>
        </LegalShell>
    );
}
