// Load server/.env into process.env for direct (non-Docker) runs. dotenv does not
// override variables already set in the environment, so Docker/platform-injected
// values take precedence.
//
// quiet is explicit because dotenv 17 flipped its default to false. Without it,
// every start prints "injected env (N) from .env" followed by a rotating
// advertisement for the maintainer's paid product. That line is emitted even when
// no .env exists, which is exactly the case in our containers, so it would be the
// first thing in every self-hoster's logs and in every crash-loop iteration.
require('dotenv').config({ quiet: true });

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { WebSocketServer, WebSocket } = require('ws');
const cors = require('cors');
const helmet = require('helmet');
const crypto = require('crypto');
const { rateKey } = require('./ratekey');
const { envLimit } = require('./envlimit');
const { HOST_TOKEN_REGEX, hostTokenHash, roomIdFromToken } = require('./hosttoken');

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------

const app = express();
// HSTS for this host only. helmet's default adds includeSubDomains, which a
// self-hosted server on a bare domain would push onto every subdomain of its
// operator; one year is helmet's default max-age, kept.
app.use(helmet({ strictTransportSecurity: { maxAge: 31536000, includeSubDomains: false } }));

// Trust N proxy hops so req.ip resolves to the real client IP.
// Set TRUSTED_PROXY_COUNT=0 for direct exposure, 1 (default) behind one proxy (Render/Fly/Vercel).
const TRUSTED_PROXY_COUNT = parseInt(process.env.TRUSTED_PROXY_COUNT || '1', 10);
app.set('trust proxy', TRUSTED_PROXY_COUNT);

// Logged once at startup when the variable is unset or empty, the two cases
// the `||` above fills in. The right count depends on what stands in front of
// this server, which only its operator knows, so a count nobody chose gets one
// line that says which is in use. Compose, the Unraid template and
// server/.env.example each pass one, so those starts log nothing. Null when a
// value was given; the text is fixed and carries only the count.
const PROXY_COUNT_UNSET_LINE = process.env.TRUSTED_PROXY_COUNT
    ? null
    : `TRUSTED_PROXY_COUNT is not set, so the default of ${TRUSTED_PROXY_COUNT} is in use. ` +
      'Set it to the number of reverse proxies in front of this server, or 0 if there are none.';

// Logged once at startup when a value was given that cannot be a count, a word
// or a negative number. parseInt reads it as NaN or below 0, which trusts no
// proxy, so behind one every visitor shares the proxy's address. Never the
// value: an operator can paste a secret into the wrong field.
const PROXY_COUNT_INVALID_LINE = process.env.TRUSTED_PROXY_COUNT && !(TRUSTED_PROXY_COUNT >= 0)
    ? 'TRUSTED_PROXY_COUNT is not a whole number, so the default of 0 is in use. ' +
      'Set it to the number of reverse proxies in front of this server, or 0 if there are none.'
    : null;

// Each of these features needs both of its variables, and with only one of
// them set it stays off: turn.js and stats.js test each one for truthiness,
// so the empty string Compose passes for a variable left out counts as unset
// here too. One fixed line per half-set pair, naming the variables and never
// a value, since an operator can paste a secret into the wrong field. Read by
// name with brackets on purpose: docs-check's env scan takes every dotted
// read in server/ for a setting and its default.
const HALF_SET_PAIRS = [
    [
        'TURN_SECRET',
        'TURN_DOMAIN',
        'Only one of TURN_SECRET and TURN_DOMAIN is set, so the coturn relay is off. Set both, or neither.',
    ],
    [
        'CLOUDFLARE_TURN_KEY_ID',
        'CLOUDFLARE_TURN_KEY_API_TOKEN',
        'Only one of CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_KEY_API_TOKEN is set, so Cloudflare TURN is off. Set both, or neither.',
    ],
    [
        'UPSTASH_REDIS_REST_URL',
        'UPSTASH_REDIS_REST_TOKEN',
        'Only one of UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN is set, so the transfer counter is kept in memory and resets to 0 on restart. Set both, or neither.',
    ],
];
const HALF_SET_LINES = HALF_SET_PAIRS
    .filter(([a, b]) => !process.env[a] !== !process.env[b])
    .map(([, , line]) => line);

// Extract the real client IP from an X-Forwarded-For header, discarding
// client-supplied spoofed entries by only trusting the rightmost N hops.
function getClientIp(xffHeader, socketAddr) {
    if (!xffHeader) return socketAddr || 'unknown';
    const hops = String(xffHeader).split(',').map(s => s.trim()).filter(Boolean);
    if (hops.length === 0) return socketAddr || 'unknown';
    // The rightmost TRUSTED_PROXY_COUNT entries were appended by trusted proxies;
    // the entry just before them is the genuine client.
    const idx = Math.max(0, hops.length - TRUSTED_PROXY_COUNT);
    return hops[idx] || socketAddr || 'unknown';
}

// A room id must be a UUID. Every socket join (rejectBadRoomId below) and POST
// /api/code check it, and client/lib/roomLink.ts mirrors the pattern, so keep
// the two in step.
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The first check of each socket join: anything but a UUID string is answered
// 'Invalid room ID' and goes no further.
function rejectBadRoomId(peer, roomId) {
    if (typeof roomId === 'string' && UUID_REGEX.test(roomId)) return false;
    peer.send('error', { message: 'Invalid room ID' });
    return true;
}

// The one origin CLIENT_URL may add, read the way a browser writes its own
// Origin: the scheme, the hostname in lower case, and the port only when it
// is not the scheme's default. Letter case, a spelled-out default port, a
// path and a trailing slash then make no difference, so an address pasted
// from a location bar still matches. Only http: and https: count: new URL()
// gives a file:, data: or javascript: address the origin "null", and "null"
// is the Origin a sandboxed iframe sends, so without the scheme check such
// a value would let that page in. A value that does not parse lets no
// browser in either, so it adds nothing.
function clientUrlOrigin(value) {
    if (!value) return null;
    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
}

const allowedOrigins = [
    clientUrlOrigin(process.env.CLIENT_URL),
    'https://www.floe.one',
    'https://floe.one',
    'http://localhost:3000',
].filter(Boolean);

app.use(
    cors({
        origin: (origin, callback) => {
            if (!origin) return callback(null, true);
            if (allowedOrigins.includes(origin)) return callback(null, true);
            // A 403 through errorHandler: the generic body and one log line. With
            // no status it read as a 500 and logged a stack per request.
            return callback(Object.assign(new Error('Not allowed by CORS'), { status: 403 }));
        },
        credentials: true,
    })
);

// Who may open a WebSocket, on /ws and on Socket.IO. cors above covers HTTP
// reads only: a browser opens a WebSocket to any host without asking, so without
// this any page on any site could hold signaling sockets here, spending its
// visitors' connection budget from their own addresses.
//
// Three ways in. No Origin at all: any non-browser client may leave it out, so
// requiring it would only stop our own users. The allow-list above. And an
// Origin whose host is this server's own Host header, which is what every
// installed CLI and desktop app sends a self-hosted server
// (cli/engine/signaling/client.go originFromServer); an allow-list of
// CLIENT_URL alone would refuse all of them. Host only, never the scheme: TLS
// usually ends at the proxy.
//
// The host names must match; the ports only when the Host header still carries
// one (D-114). nginx `proxy_set_header Host $host`, the docs' own example and
// the usual Nginx Proxy Manager default, forwards the name without its port, so
// a CLI pointed at https://api.example.com:8443 arrives as that Origin with
// Host api.example.com. The Host is parsed as a URL with the Origin's scheme,
// which lowercases its name (hostnames are case-insensitive, and the Go client
// sends the case typed in --server) and normalizes a default port spelled out on
// either side (:80, :443). What this admits beyond an exact match is a page on
// another port of the same host name, which only that host's owner can serve.
function isAllowedOrigin(origin, host) {
    if (origin === undefined || origin === '') return true;
    if (allowedOrigins.includes(origin)) return true;
    if (!host) return false;
    try {
        const o = new URL(origin);
        const h = new URL(`${o.protocol}//${host}`);
        return o.hostname === h.hostname && (h.port === '' || h.port === o.port);
    } catch {
        return false;
    }
}

// One line per path for the life of the process, so an operator whose proxy
// rewrites Host learns why every CLI is refused, and a page that retries
// forever gets no flood lever. A Set rather than one flag, or the first path
// refused would silence the other; it holds at most the two literal paths.
// It names the Host the Origin was compared with, because a proxy that rewrites
// Host shows up as the server's own address being refused, and only the Host
// says why. Both are quoted and cut so a newline in either cannot forge a line.
const warnedOriginPaths = new Set();
function warnRejectedOrigin(path, origin, host) {
    if (warnedOriginPaths.has(path)) return;
    warnedOriginPaths.add(path);
    const quoted = (value) => JSON.stringify(String(value).slice(0, 200));
    console.warn(
        `Refused a connection on ${path} from Origin ${quoted(origin)} (Host ${quoted(host)}): ` +
        `not CLIENT_URL, a floe.one origin, or this server's own host. Further refusals on ${path} are not logged.`
    );
}

// After cors on purpose. A malformed body makes this middleware throw, and the
// error short-circuits straight to the error handler; if cors ran later, that
// response would carry no Access-Control-Allow-Origin and the browser would
// surface a readable 400 as an opaque CORS failure instead.
app.use(express.json());

app.get('/', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
// `features` is read from the policy store on every request, never cached, so
// it flips in the same cleanup tick as the handlers the store gates. Always
// present: [] tells a client "new server, request links off" apart from an old
// server, which has no key at all. `relay` is turn.js's relayState(), last so
// that status stays first and exactly 'healthy' (Floe Desktop's Test button
// compares it). Read at request time, after the require below has run.
function healthHandler(_req, res) {
    res.json({
        status: 'healthy',
        uptime: process.uptime(),
        features: policyStore.requestLinks() ? ['request-1'] : [],
        relay: relayState(),
    });
}
app.get('/health', healthHandler);

// ---------------------------------------------------------------------------
// TURN credential generation (server/turn.js)
//
// Required after dotenv.config() above: turn.js reads the two Cloudflare keys
// at require time, and above the dotenv call both would read undefined.
// ---------------------------------------------------------------------------

const {
    turnRateLimits,
    TURN_RATE_WINDOW,
    selectMinimalIceUrls,
    turnCredentialsHandler,
    coturnDomainOk,
    relayState,
} = require('./turn');

// A TURN_DOMAIN with a scheme, a port or a path turns the coturn relay off
// (generateCoturnCredentials returns null). Say so at startup, never the value.
const TURN_DOMAIN_INVALID_LINE = process.env.TURN_SECRET && process.env.TURN_DOMAIN && !coturnDomainOk(process.env.TURN_DOMAIN)
    ? 'TURN_DOMAIN holds more than a host name, so the coturn relay is off. ' +
      'Set it to the host name alone, such as turn.example.com.'
    : null;

app.get('/api/turn-credentials', turnCredentialsHandler);

// ---------------------------------------------------------------------------
// Global stats counter (server/stats.js)
//
// Required after dotenv.config() above for the same reason as turn.js:
// stats.js reads the two Upstash keys and MAX_REPORT_BYTES at require time.
// ---------------------------------------------------------------------------

const {
    statsRateLimits,
    STATS_RATE_WINDOW,
    initStats,
    validateReportBytes,
    statsHandler,
    statsReportHandler,
} = require('./stats');

app.get('/api/stats', statsHandler);
app.post('/api/stats/report', statsReportHandler);

// ---------------------------------------------------------------------------
// Request-link policy (server/policy.js)
//
// The kill switch for request links. POLICY_FILE is an absolute path read from
// the environment once, here; the file's CONTENT is re-read on every cleanup
// tick, so flipping the feature needs no restart. Unset or empty means no file,
// which means request links are off. Read once now, before server.listen, so
// /health is right from the first request.
// ---------------------------------------------------------------------------

const { createPolicyStore } = require('./policy');

const policyStore = createPolicyStore({
    path: process.env.POLICY_FILE || '',
    onChange: applyPolicyChange,
});
// The first read can only go from off to on or stay off, and applyPolicyChange
// returns before touching rooms or roomMeta unless the flag goes from on to
// off, so it never reaches the registry below before its declaration. A purge
// that runs on any change would have to move this read below the registry.
try { policyStore.reload(); } catch { /* fails closed: the store starts off */ }

// ---------------------------------------------------------------------------
// Code phrase API  (/api/code)
// The CLI and Floe Desktop use this to generate and resolve short human-readable codes.
// ---------------------------------------------------------------------------

// Per-IP limiter for the code endpoints (register + resolve). These were the
// only unauthenticated HTTP routes without a limiter: unbounded POSTs grow
// codeToRoom (a memory-exhaustion vector) and unbounded GETs allow brute-force
// enumeration of active codes. Default 60/min is far above the 1-2 requests a
// real transfer makes; raise via MAX_CODE_REQUESTS_PER_IP for CI/staging.
const codeRateLimits = new Map();
const CODE_RATE_WINDOW = 60000;
const CODE_MAX_REQUESTS = envLimit('MAX_CODE_REQUESTS_PER_IP', 60);
// Hard ceiling on simultaneously-live codes, bounding memory regardless of how
// requests are spread across IPs.
const MAX_ACTIVE_CODES = envLimit('MAX_ACTIVE_CODES', 10000);
// A second, much tighter budget for FAILED resolves only, on the same 60 s
// window and the same key as the limiter above. The shared 60/min ceiling is a
// volume control, not a guessing control: it lets one address try 60 phrases a
// minute forever. A real receiver never misses more than a handful of times (a
// typo, a stale code), so charging only misses costs legitimate use nothing
// while cutting an address's guessing rate by six.
const codeFailures = new Map(); // rate key → [timestamps of failed resolves]
const CODE_FAIL_MAX = envLimit('MAX_FAILED_CODE_RESOLVES', 10);

// Generic per-IP sliding-window limiter as Express middleware. req.ip resolves
// correctly via the `trust proxy` setting above, matching the turn/stats logic.
function makeRateLimiter(map, windowMs, max) {
    return (req, res, next) => {
        const now = Date.now();
        const key = rateKey(req.ip);
        const timestamps = (map.get(key) || []).filter(t => now - t < windowMs);
        if (timestamps.length >= max) {
            return res.status(429).json({ error: 'Too many requests' });
        }
        timestamps.push(now);
        map.set(key, timestamps);
        next();
    };
}
const codeRateLimiter = makeRateLimiter(codeRateLimits, CODE_RATE_WINDOW, CODE_MAX_REQUESTS);

const words = require('./words.json');
const codeToRoom = new Map(); // code → { roomId, expires }
// Reverse index, so a room can retire its own code without scanning codeToRoom.
// It holds only room ids the server already knows; it is never serialized into a
// response, so it cannot leak a room id to a caller.
const roomToCode = new Map(); // roomId → code

// Both directions verify the other side before deleting. generateCode reuses a
// code whose entry has expired but has not been swept yet, so for up to a
// cleanup interval the same phrase can be the live code of a new room while it
// is still the stale reverse entry of an old one. Without these checks,
// retiring the old room would delete the new room's working code.
function dropCode(code, roomId) {
    codeToRoom.delete(code);
    if (roomToCode.get(roomId) === code) roomToCode.delete(roomId);
}

// Retire whatever code a room currently owns. Idempotent, and a no-op for a
// room that never registered one (a browser-to-browser link transfer).
function forgetCode(roomId) {
    const code = roomToCode.get(roomId);
    if (code === undefined) return;
    roomToCode.delete(roomId);
    const entry = codeToRoom.get(code);
    if (entry && entry.roomId === roomId) codeToRoom.delete(code);
}

// Retire every code registered for id in any spelling of its case, for a
// request room being created there (CP-QA F1-Q5, VR1-16). registerCodeHandler
// refuses an id a reservation holds, whatever its case, but a code registered
// while the id was free (a link whose reservation ended, then its holder asked
// for a code) outlived the host re-creating the room, and request-join
// lowercases, so an upper-case alias reached the room too. forgetCode(id)
// alone finds only the exact spelling. What bounds it: one walk of the code
// table, which MAX_ACTIVE_CODES bounds, on a create only. How often creates run
// is not bounded per caller past REQUEST_CREATE_KEYS_MAX rate keys (the note
// above that constant), so a caller holding very many keys (the IPv6 /64 case
// of E-15) while the code table is kept full can make creates slow; accepted
// with E-15.
function forgetCodesFor(id) {
    for (const [code, entry] of codeToRoom) {
        if (entry.roomId.toLowerCase() === id) dropCode(code, entry.roomId);
    }
    // Tidying only: dropCode above already removed every live reverse entry.
    // This drops a stale one, left when generateCode reused an expired code
    // before its sweep; correctness does not depend on it.
    for (const roomId of roomToCode.keys()) {
        if (roomId.toLowerCase() === id) roomToCode.delete(roomId);
    }
}

// `pick` is injectable so tests can force deterministic collisions; production
// uses crypto.randomInt (a CSPRNG, and free of modulo bias) because the code
// phrase is the only secret guarding a transfer.
function generateCode(pick = () => words[crypto.randomInt(words.length)]) {
    for (let i = 0; i < 10; i++) {
        const code = `${pick()}-${pick()}-${pick()}`;
        const existing = codeToRoom.get(code);
        if (!existing || Date.now() > existing.expires) return code;
    }
    // Extremely unlikely collision after 10 attempts; add a 4th word to widen the space.
    return `${pick()}-${pick()}-${pick()}-${pick()}`;
}

// POST /api/code: register a code for a room ID (called by a CLI or Floe Desktop sender)
//
// One live code per room. A sender that registers twice (a retry, a restart)
// used to leave both phrases working, so a guess against either opened the same
// room and the room's exposure grew with every retry. Retiring first also frees
// the room's own MAX_ACTIVE_CODES slot, so a re-registration can never be the
// request that pushes the table over its ceiling.
function registerCodeHandler(req, res) {
    const { roomId } = req.body || {};
    // A string first: RegExp.test stringifies anything else, so a deeply
    // nested array threw RangeError (a 500 with a stack trace) and a
    // one-element array holding a UUID passed as the room id.
    if (typeof roomId !== 'string' || !UUID_REGEX.test(roomId)) {
        return res.status(400).json({ error: 'Invalid room ID' });
    }
    // A request room is seated by its host token and request-join, never by a
    // code, so no phrase may ever alias one. Same answer as a malformed id.
    const reserved = roomMeta.get(roomId.toLowerCase());
    if (reserved && reserved.kind === 'request') {
        return res.status(400).json({ error: 'Invalid room ID' });
    }
    forgetCode(roomId);
    if (codeToRoom.size >= MAX_ACTIVE_CODES) {
        return res.status(503).json({ error: 'Server busy, try again shortly' });
    }
    const code = generateCode();
    codeToRoom.set(code, { roomId, expires: Date.now() + 600000 }); // 10 min TTL
    roomToCode.set(roomId, code);
    res.json({ code });
}
app.post('/api/code', codeRateLimiter, registerCodeHandler);

// GET /api/code/:code: resolve a code to a room ID (called by a CLI or Floe Desktop receiver)
//
// The budget is spent before the lookup, never after, so a caller that has run
// out learns nothing from the answer: the 429 is byte-identical whether the
// phrase it asked about is live, expired or was never registered, and it never
// carries a room id. A hit costs nothing, so a receiver holding a real code is
// never turned away by its own retries. A miss costs one.
//
// No log line when the budget runs out: the key is derived from a client
// address, so logging it logs addresses, and logging without it hands an
// anonymous caller a line-per-request flood lever.
function resolveCodeHandler(req, res) {
    const now = Date.now();
    const key = rateKey(req.ip);
    const failures = (codeFailures.get(key) || []).filter(t => now - t < CODE_RATE_WINDOW);
    if (failures.length >= CODE_FAIL_MAX) {
        return res.status(429).json({ error: 'Too many requests' });
    }
    const entry = codeToRoom.get(req.params.code);
    if (!entry || now > entry.expires) {
        // Sweep an expired entry through dropCode so the reverse index cannot
        // outlive the forward one.
        if (entry) dropCode(req.params.code, entry.roomId);
        failures.push(now);
        codeFailures.set(key, failures);
        // Body unchanged: cli/engine/code/client.go branches on this 404.
        return res.status(404).json({ error: 'Code not found or expired' });
    }
    res.json({ roomId: entry.roomId });
}
app.get('/api/code/:code', codeRateLimiter, resolveCodeHandler);

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

/**
 * Final error handler. Registered last so it catches anything the routes or the
 * body parser throw.
 *
 * Express's built-in handler is not safe to rely on here. It serialises
 * err.stack into the response body whenever app.get('env') is anything other
 * than exactly 'production', and it never consults err.expose, so the leak is
 * not limited to 5xx: a malformed JSON body is enough to return the absolute
 * path of every frame on the server's filesystem. Getting NODE_ENV right is
 * necessary but it is a single misconfigured environment variable away from
 * regressing, and a blank NODE_ENV= reads the same as unset.
 *
 * So the response never depends on the environment: always JSON (every client
 * in this repo calls resp.json()), always a generic message. A 5xx stack still
 * goes to the process log, which is the only place it is useful.
 *
 * A 4xx is the caller's doing, so its stack says nothing and would let any
 * caller grow the log by a kilobyte a request. It gets one line built from the
 * checked status alone, never err.message: body-parser's 400 carries the
 * request body in it (V8's JSON.parse quotes its input, newlines included), so
 * printing it would let a request forge log lines.
 */
function errorHandler(err, _req, res, _next) {
    const raw = err && err.status;
    const status = Number.isInteger(raw) && raw >= 400 && raw < 600 ? raw : 500;

    if (status < 500) console.error(`Refused a request with ${status}.`);
    else console.error(err && err.stack ? err.stack : err);

    // Headers already flushed means a route failed mid-response; anything we
    // write now would corrupt it.
    if (res.headersSent) return;

    res.status(status).json({ error: status < 500 ? 'Bad request' : 'Internal server error' });
}

app.use(errorHandler);

// ---------------------------------------------------------------------------
// Rate limiting (Socket.IO connections + WebSocket connections share this map)
// ---------------------------------------------------------------------------

const connectionCounts = new Map();
const RATE_LIMIT_WINDOW = 60000;
// Configurable so test/staging environments (which drive many connections from a
// single IP) can raise the ceiling. Production keeps the default of 30.
const MAX_CONNECTIONS_PER_IP = envLimit('MAX_CONNECTIONS_PER_IP', 30);

// Counts admitted connections only: a refused attempt is not recorded. Recording
// it (the old push-then-compare) let a client that retries faster than the limit,
// or many clients behind one address reconnecting after a restart or a proxy
// reload, keep its own window full and stay blocked for as long as it retried.
function checkRateLimit(ip) {
    const key = rateKey(ip);
    const now = Date.now();
    const timestamps = (connectionCounts.get(key) || []).filter(t => now - t < RATE_LIMIT_WINDOW);
    if (timestamps.length >= MAX_CONNECTIONS_PER_IP) {
        connectionCounts.set(key, timestamps);
        return false;
    }
    timestamps.push(now);
    connectionCounts.set(key, timestamps);
    return true;
}

// Connections one key holds open at once, across Socket.IO and /ws. The rate
// limit above bounds how fast connections arrive, not how many stay: at 30 a
// minute, a key that never closes one holds 1,800 after an hour, each a socket
// and a peer object in this process. Only an admitted connection is counted,
// and each is released once, by the one event that ends it on its transport.
// An Engine.IO session that never connects to a namespace is not counted (nor
// rate limited); Socket.IO's connectTimeout closes it after 45 s. One whose
// client leaves the namespace is closed by the connection handler instead.
const openSocketsByKey = new Map();
const MAX_SOCKETS_PER_IP = envLimit('MAX_SOCKETS_PER_IP', 60);

// Read-only, and checked before checkRateLimit, so a client retrying against
// the cap spends nothing from its rate window.
function socketCapReached(key) {
    return (openSocketsByKey.get(key) || 0) >= MAX_SOCKETS_PER_IP;
}

function holdSocket(key) {
    const held = (openSocketsByKey.get(key) || 0) + 1;
    openSocketsByKey.set(key, held);
    return held;
}

// At zero the entry goes, so the map holds only keys with a connection open
// and needs no sweep.
function releaseSocket(key) {
    const held = (openSocketsByKey.get(key) || 0) - 1;
    if (held > 0) openSocketsByKey.set(key, held);
    else openSocketsByKey.delete(key);
}

// One limiter map's sweep: the timestamps past its window go, and an entry
// with none left goes with them.
function sweepWindow(map, windowMs, now) {
    for (const [key, timestamps] of map) {
        const valid = timestamps.filter(t => now - t < windowMs);
        if (valid.length === 0) map.delete(key);
        else map.set(key, valid);
    }
}

// The 60 s sweep: the limiter windows, expired codes, the policy file, request
// reservations, the create log and ended links.
function cleanupTick(now = Date.now()) {
    sweepWindow(connectionCounts, RATE_LIMIT_WINDOW, now);
    sweepWindow(turnRateLimits, TURN_RATE_WINDOW, now);
    sweepWindow(statsRateLimits, STATS_RATE_WINDOW, now);
    sweepWindow(codeRateLimits, CODE_RATE_WINDOW, now);
    sweepWindow(codeFailures, CODE_RATE_WINDOW, now);
    // dropCode, not codeToRoom.delete: the reverse index has to go in step.
    for (const [code, entry] of codeToRoom.entries()) {
        if (now > entry.expires) dropCode(code, entry.roomId);
    }
    // In its own try/catch: a throw inside a setInterval callback reaches the
    // process backstop (crashguard.test.js fails on that line).
    try { policyStore.reload(); } catch { /* keep the last good policy */ }
    // A reservation ends here when its host has been gone for longer than the
    // grace, so the effective grace is 10 to 11 minutes (exactly 10 on a
    // reclaim attempt, the lazy check in handleHostJoin), or when it is older
    // than the age ceiling, sealed or not, and leaves no used marker (only
    // request-close does, D-130). It leaves an ended link instead from the
    // link's own end when its host named one, and at once past the age ceiling,
    // which no link outlives (lapseReservation, W3 R1-02). A marker ends
    // REQUEST_USED_MARKER_MS after its closedAt and is read by nothing else
    // here: it has no host to be absent and no creation time. Each entry in its
    // own try/catch, so one bad entry can never stop the sweep of the rest.
    for (const [roomId, meta] of roomMeta) {
        try {
            if (meta.kind !== 'request') continue;
            if (meta.used) {
                if (now - meta.closedAt > REQUEST_USED_MARKER_MS) endReservation(roomId, now);
                continue;
            }
            const graceOver = meta.hostPeerId === null && now - meta.hostAbsentSince > REQUEST_GRACE_MS;
            const tooOld = now - meta.createdAt > REQUEST_MAX_AGE_MS;
            if (graceOver || tooOld) lapseReservation(roomId, meta, now, tooOld);
        } catch { /* the next tick tries this entry again */ }
    }
    for (const [key, ts] of requestCreates) {
        try {
            const valid = ts.filter(t => now - t < REQUEST_CREATE_WINDOW_MS);
            if (valid.length === 0) requestCreates.delete(key);
            else requestCreates.set(key, valid);
        } catch { /* the next tick tries this entry again */ }
    }
    for (const [roomId, at] of endedLinks) {
        if (now - at > REQUEST_ENDED_MARKER_MS) endedLinks.delete(roomId);
    }
}

// .unref() so the interval doesn't prevent the process from exiting (e.g. in tests).
const cleanupInterval = setInterval(() => cleanupTick(), 60000).unref();

// ---------------------------------------------------------------------------
// Unified room registry
//
// Both Socket.IO (browser) and WebSocket (CLI and Floe Desktop) peers share this registry.
// Each "peer" is a plain object with:
//   { id, key, roomId, send(type, data) }
// where key is the rateKey of the address the connection was admitted under.
//
// This means a browser and a CLI can be in the same room and exchange
// WebRTC signals through the same routing logic.
// ---------------------------------------------------------------------------

const rooms = new Map(); // roomId → [peer, peer]

// One record per live room, created with the room and deleted with it in
// destroyRoom, so it can never outlive the room or hold more entries than
// `rooms` does. `keys` holds the sealDigest of every rate key whose peer has
// routed a signal in the room (handleSignal), including peers that have since
// left: that history is what the seal in handleJoinRoom reads.
const roomMeta = new Map(); // roomId → { keys: Set<sealDigest(rateKey)> }

// The seal tells keys apart without keeping them. A rate key is an address (an
// IPv4 address in full, an IPv6 /64), a room can live for hours, and the privacy page
// promises an address is held only while its socket is open and about two minutes past
// its last request. So a room keeps an HMAC-SHA256 of each key under a secret drawn once
// per process: equal keys still match within this process, hashing every IPv4 address
// does not reverse a digest, and every digest means nothing after a restart. The
// secret lives in this binding only. Never log, print, export or persist it.
const SEAL_SECRET = crypto.randomBytes(32);

// String() so a missing key digests as 'undefined' (one shared key, which the
// seal fails open for) instead of throwing inside update() on the
// unauthenticated join and signal paths.
function sealDigest(key) {
    return crypto.createHmac('sha256', SEAL_SECRET).update(String(key)).digest('base64');
}

// The single way an ordinary room stops existing. A room that is gone must not
// leave a working code behind it: the phrase is the whole secret, and a code
// that outlives its room can be guessed for whatever is created at that id
// next. Request-room paths call rooms.delete directly: such a room has no code.
//
// A request room is the one exception to "the record dies with the room": its
// reservation outlives the empty room so the host can reclaim its seat with the
// token, and only the request-room paths end it (grace expiry, the age
// ceiling, request-close, a policy purge; spec 04 5.12). A sealed request-close
// leaves a used marker in its place for a day first (D-130).
function destroyRoom(roomId) {
    rooms.delete(roomId);
    const meta = roomMeta.get(roomId);
    if (!(meta && meta.kind === 'request')) roomMeta.delete(roomId);
    forgetCode(roomId);
}

// ---------------------------------------------------------------------------
// Request rooms (Request link, Stage 1)
//
// A room reserved by a host token rather than by join order. Floe Desktop joins
// /ws with join-room {roomId, hostToken}; the room id must be the derivation of
// the token (server/hosttoken.js), and the server keeps only SHA-256(token).
// Seat 0 is whoever presents the token, never array position; the visitor comes
// in through request-join, which never creates a room.
//
// A reservation is a bounded exception to "no room metadata outliving its
// room": created only by a token join, at most REQUEST_CREATES_PER_DAY per rate
// key per rolling 24 h, REQUEST_LIVE_PER_KEY live per key and MAX_REQUEST_ROOMS
// live in all, and ended REQUEST_GRACE_MS after its host socket closes or
// REQUEST_MAX_AGE_MS after its creation, whichever comes first. Live
// reservations are NOT bounded by live host sockets: a reservation in grace
// needs no socket, and one socket can keep a key's reservations alive by
// reclaiming each inside its grace. So filling MAX_REQUEST_ROOMS takes
// MAX_REQUEST_ROOMS / REQUEST_LIVE_PER_KEY = 500 keys, each keeping its links
// alive (D-176; used markers hold no slot, W3 R1-01). A flood of the cap
// refuses only new request links (busy), never ordinary rooms, codes or the
// room seal.
//
// A used link (D-130, deciding spec 04 5.16 c, gap G5). When the host sends
// request-close for a SEALED room (Floe Desktop does at every end it knows:
// done, stopped, Close link, expiry, quit), the room goes and the reservation
// is swapped for a marker that says only that: { kind, sealed, used, closedAt }.
// No token digest, no key digest, no seating times, no peer id; the id itself
// is the Map key. For REQUEST_USED_MARKER_MS after the close, a request-join
// answers room-full ("This link has already been used") where it would
// otherwise have answered host-absent, and a host join is refused; then the
// sweep ends the marker for good (it never re-arms), and a restart forgets it
// (memory only). Every other end (an unsealed close, which is Close link while
// waiting or the desktop's own end of the link's life; the grace; the age
// ceiling; a lazy expiry) still forgets the reservation outright, sealed or not
// (review 1 F1): a room is sealed from its pairing through the prompt and a
// Decline, so a sealed room whose host went away may have delivered nothing,
// and its host must be able to re-create it. An unsealed close leaves an
// ended link behind, outside roomMeta (endedLinks, D-176), and so do a lapse
// (lapseReservation: from the end the host named, at once past the age
// ceiling) and the kill switch (applyPolicyChange, and a request-reopen of a
// sealed room while it is off, both through endRequestRoomOff). A request-close lost with
// its socket therefore reads host-absent until the link's end, and for good
// from a desktop that names no end (OD-28).
//
// E-15 with the marker (W3 R1-01): a marker holds no MAX_REQUEST_ROOMS slot.
// It gives its key's live place back and takes one of REQUEST_USED_MAX places
// instead, so the cap bounds live reservations alone. Had markers kept their
// slots, 250 keys spending their 20 daily creates on links they used
// themselves (create, seat their own visitor, one signal each way, close)
// would fill the cap for a day with no socket held, the bound
// REQUEST_LIVE_PER_KEY is there to raise. Markers are bounded by count: past
// REQUEST_USED_MAX the oldest is forgotten, which only turns its answer from
// room-full into host-absent, as a restart does, and lets its own host make the
// link again. A key whose history was dropped at REQUEST_CREATE_KEYS_MAX gets a
// fresh daily budget; both ceilings still hold.
//
// Privacy: the record holds a digest of the host's rate key (sealDigest), never
// the key, and requestCreates is keyed the same way; a reservation can live for
// days and the privacy page promises an address is held only while its socket is
// open and about two minutes past its last request. Nothing here logs: no id,
// token, key or address, and no per-attempt line (a flood lever).
// ---------------------------------------------------------------------------

// FLOE_TEST_REQUEST_GRACE_MS is a test knob like HEARTBEAT_MS, not an
// operator setting: server/crashguard.test.js shortens the grace so a spawned
// server's real sweep ends reservations on its first cleanup tick. It can only
// shorten the grace, never lengthen it; production leaves it unset.
const REQUEST_GRACE_FULL_MS = 10 * 60 * 1000;
const REQUEST_GRACE_MS = (() => {
    const n = parseInt(process.env.FLOE_TEST_REQUEST_GRACE_MS, 10);
    return Number.isSafeInteger(n) && n >= 0 && n < REQUEST_GRACE_FULL_MS ? n : REQUEST_GRACE_FULL_MS;
})();
const REQUEST_CREATES_PER_DAY = 20;
const REQUEST_CREATE_WINDOW_MS = 24 * 60 * 60 * 1000;
// A constant, not an env var (D-088 G6).
const MAX_REQUEST_ROOMS = 5000;
// Per socket, per 60 s window opened by the first frame (D-023): a fixed
// window, so at most 60 can land across one boundary, still at most 60 in any
// minute. The window lives on the peer object,
// so it dies with the socket and needs no map and no sweep.
const REQUEST_JOINS_PER_MINUTE = 30;
const REQUEST_JOIN_WINDOW_MS = 60 * 1000;
// Per reservation, in any rolling 60 s (CP-SE F1-1): how many times a visitor
// can be seated. Every seating sends the host user-connected, and Floe Desktop
// answers each one with a GET /api/turn-credentials from its own address,
// whose budget is 20 a minute for everyone behind it (turn.js). Seat 1 frees
// on the visitor's own leave, so without this one link holder paced the
// host's fetches: 30 a minute per socket, and the probe drew 10 429s in 4 s.
// 6 leaves the host's network 14 of its 20. A real visitor needs 1 to 3 a
// minute (a blip and Try again, its own old seat's room-full retry, an
// eviction on reopen; a room-full answer is no seating), the S1-WEB-05 cells
// need at most 2 per link, and all of them pressed into 40 s are 5.
const REQUEST_SEATINGS_PER_MINUTE = 6;
const REQUEST_SEATING_WINDOW_MS = 60 * 1000;
// A reservation older than the longest link life (7 days) plus the grace ends
// at the next sweep, sealed or not (D-021): a drop is capped at 24 h, and a
// modified desktop could otherwise hold one for as long as its socket lives.
const REQUEST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000 + 10 * 60 * 1000;
// How long a used link keeps saying so after its sealed request-close (D-130),
// from the close, not from the create. The sweep's 60 s interval makes it 24 h
// to 24 h and one minute.
const REQUEST_USED_MARKER_MS = 24 * 60 * 60 * 1000;
// At most this many used markers at once (W3 R1-01). A marker holds no
// MAX_REQUEST_ROOMS slot, so it needs a bound of its own; past it the oldest is
// forgotten (noteUsedMarker). Twice MAX_REQUEST_ROOMS: forgetting a real marker
// early takes 500 keys spending a whole day's creates on used links, the same
// 500 that could fill the cap. Measured cost at the ceiling (Node 22, heapUsed
// after gc, both maps): about 6.7 MB, 666 B a marker.
const REQUEST_USED_MAX = 10000;
// roomId -> closedAt of every used marker in roomMeta, oldest first: the
// ceiling's order. Kept in step at the swap (endReservation) and the one end
// (forgetReservation).
const usedMarkers = new Map();
// At most this many live reservations per rate key (D-176). The create budget
// alone let a network hold 20 links a day and about 160 across a link's seven
// days, so 250 networks could fill MAX_REQUEST_ROOMS for everyone on the first
// day and about 30 within a week. Ten keeps an office behind one address
// making links; filling the cap now takes 500 keys, each keeping its links
// alive (a used marker holds no slot, W3 R1-01). Like the global cap, a refusal
// here answers busy, which names no policy of the joiner's own (limited is its
// daily create budget).
const REQUEST_LIVE_PER_KEY = 10;
// sealDigest(rate key) -> live reservations made from it. Kept in step at the
// one create and the two ends (forgetReservation, the used-marker swap), so the
// cap is one read and never a walk.
const liveByKey = new Map();
// A link closed or ended before anyone used it (an unsealed request-close: Close
// link while waiting, or the desktop's own end of the link's life) answers
// link-ended for a day (D-176), instead of host-absent's promise that the host
// may come back. So does a link whose host was away at its end, from that end
// (W3 R1-02): such an entry can be noted before its end and starts answering
// only once the end has passed. In their own map, never roomMeta: an ended link holds no
// MAX_REQUEST_ROOMS slot, or a create-and-close loop could fill the cap with no
// socket held. Bounded by count; past the ceiling the oldest is dropped, which
// only turns its answer back into host-absent. Lost on a restart, like the used
// markers.
const REQUEST_ENDED_MARKER_MS = 24 * 60 * 60 * 1000;
const REQUEST_ENDED_MAX = 20000;
const endedLinks = new Map(); // roomId -> when it ended, oldest noted first

function noteEndedLink(roomId, at) {
    endedLinks.delete(roomId);
    while (endedLinks.size >= REQUEST_ENDED_MAX) endedLinks.delete(endedLinks.keys().next().value);
    endedLinks.set(roomId, at);
}

// The end a host join names for its link (endsIn, its remaining life in
// milliseconds), as a server time so the host's clock cannot skew it, or null:
// endsIn must be a whole number inside the longest link life. Anything else
// is ignored, as an older desktop's missing field is (W3 R1-02).
function linkEndsAt(endsIn, now) {
    return Number.isSafeInteger(endsIn) && endsIn > 0 && endsIn <= REQUEST_MAX_AGE_MS ? now + endsIn : null;
}

// Whether a reservation's link has passed the end its host named.
function linkOver(meta, now) {
    return typeof meta.endsAt === 'number' && now >= meta.endsAt;
}

// A reservation ending without its host's request-close (the grace, the age
// ceiling, a lazy expiry), with the end its link had (W3 R1-02). A host
// asleep, offline or off at that end never sends request-close, and its link
// used to answer host-absent, "They may have closed Floe", with a Try again
// that could not work. Past the age ceiling every link has ended.
function lapseReservation(roomId, meta, now, tooOld = false) {
    const endsAt = meta.endsAt;
    endReservation(roomId, now);
    if (tooOld) noteEndedLink(roomId, Math.min(typeof endsAt === 'number' ? endsAt : now, now));
    else if (typeof endsAt === 'number') noteEndedLink(roomId, endsAt);
}

function isEndedLink(roomId, now) {
    const at = endedLinks.get(roomId);
    return at !== undefined && now >= at && now - at <= REQUEST_ENDED_MARKER_MS;
}

// A live reservation's place on its key is given back when it ends or becomes
// a used marker; a marker never held one.
function releaseLivePlace(meta) {
    if (!meta || meta.kind !== 'request' || meta.used || !meta.ownerDigest) return;
    const n = (liveByKey.get(meta.ownerDigest) || 0) - 1;
    if (n > 0) liveByKey.set(meta.ownerDigest, n);
    else liveByKey.delete(meta.ownerDigest);
}

// sealDigest(rateKey) -> timestamps of successful creates inside the window, at
// most REQUEST_CREATES_PER_DAY each. Written only on a successful create, which
// already took an admitted connection; trimmed by cleanupTick.
//
// At most REQUEST_CREATE_KEYS_MAX keys (D-116). The per-key budget cannot bind
// an attacker holding many keys (IPv6 /64s, or any X-Forwarded-For on a
// self-host exposed directly), and a reservation frees its MAX_REQUEST_ROOMS
// slot as soon as it ends (a sealed request-close too: its used marker holds
// none), so without a ceiling the log grows by one entry per key per day.
// Past the ceiling the least recently created key is dropped (an expired one
// first, since the Map is kept in last-create order):
// never a limited answer to a new key, which would let one many-key caller
// stop every request link for a day. Dropping a key's history can only give
// that key a fresh budget; MAX_REQUEST_ROOMS stays the global bound on live
// reservations, and REQUEST_USED_MAX on used markers.
// Measured cost at the ceiling (Node 22, heapUsed after gc): about 3.0 MB with
// one timestamp per key (299 B a key) and about 5.0 MB with the full 20.
const REQUEST_CREATE_KEYS_MAX = 10000;
const requestCreates = new Map();

function createsInWindow(key, now = Date.now()) {
    const ts = requestCreates.get(sealDigest(key));
    if (!ts) return 0;
    let n = 0;
    for (const t of ts) if (now - t < REQUEST_CREATE_WINDOW_MS) n++;
    return n;
}

function recordCreate(key, now = Date.now()) {
    const digest = sealDigest(key);
    const ts = (requestCreates.get(digest) || []).filter(t => now - t < REQUEST_CREATE_WINDOW_MS);
    ts.push(now);
    // Re-inserted at the back, so the Map stays in last-create order and its
    // first key is always the one to drop.
    requestCreates.delete(digest);
    while (requestCreates.size >= REQUEST_CREATE_KEYS_MAX) {
        requestCreates.delete(requestCreates.keys().next().value);
    }
    requestCreates.set(digest, ts);
}

// The live request-room ids, kept in step with roomMeta so the global cap in
// handleHostJoin is one size read: a refused create at a full cap would
// otherwise walk every room (ordinary ones too) on every frame, and it spends
// no budget, so one socket could repeat it. A request meta enters roomMeta
// only in handleHostJoin and leaves through forgetReservation, or as a marker
// past REQUEST_USED_MAX (noteUsedMarker). A sealed request-close
// (endReservation with markUsed) swaps it in place for its used marker and
// takes the id out of here: a marker holds no slot (W3 R1-01).
const requestRoomIds = new Set();

// Walks, kept as the test oracles for requestRoomIds and usedMarkers.
function countRequestRooms() {
    let n = 0;
    for (const meta of roomMeta.values()) if (meta.kind === 'request' && !meta.used) n++;
    return n;
}

function countUsedMarkers() {
    let n = 0;
    for (const meta of roomMeta.values()) if (meta.kind === 'request' && meta.used) n++;
    return n;
}

function forgetReservation(roomId) {
    releaseLivePlace(roomMeta.get(roomId));
    roomMeta.delete(roomId);
    requestRoomIds.delete(roomId);
    usedMarkers.delete(roomId);
}

// Makes room for one more used marker: past REQUEST_USED_MAX the oldest goes
// from both maps.
function noteUsedMarker(roomId, now) {
    usedMarkers.delete(roomId);
    while (usedMarkers.size >= REQUEST_USED_MAX) {
        const oldest = usedMarkers.keys().next().value;
        usedMarkers.delete(oldest);
        const meta = roomMeta.get(oldest);
        if (meta && meta.kind === 'request' && meta.used) roomMeta.delete(oldest);
    }
    usedMarkers.set(roomId, now);
}

// Silent: a sealed visitor's drop runs on its data channel and needs nothing
// more from this server.
//
// Every end of a reservation comes through here: request-close, the grace and
// age sweeps, a lazy expiry in handleHostJoin (the policy purge ends only
// unsealed ones, on its own). Only request-close passes markUsed, and only a
// SEALED reservation it ends leaves a used marker (D-130): the host saying the
// link is finished, after a pairing, is what "used" means. Every other end
// forgets, sealed or not (review 1 F1). A room is sealed from its pairing
// through the prompt and a Decline, so a sealed room whose host went away past
// the grace (a laptop asleep during the prompt) may have delivered nothing,
// and its host must be able to re-create it. A marker at the end of its own
// day is forgotten too: `!meta.used` keeps a marker from ever re-arming.
function endReservation(roomId, now = Date.now(), { markUsed = false } = {}) {
    for (const p of rooms.get(roomId) || []) p.roomId = null;
    rooms.delete(roomId);
    const meta = roomMeta.get(roomId);
    if (markUsed && meta && meta.kind === 'request' && meta.sealed && !meta.used) {
        // A fresh object, not the reservation with fields deleted, so nothing
        // personal can ride along. The id leaves requestRoomIds: a marker holds
        // a REQUEST_USED_MAX place, not a MAX_REQUEST_ROOMS slot (W3 R1-01).
        releaseLivePlace(meta);
        requestRoomIds.delete(roomId);
        noteUsedMarker(roomId, now);
        roomMeta.set(roomId, { kind: 'request', sealed: true, used: true, closedAt: now });
    } else {
        forgetReservation(roomId);
    }
}

// A member of a request room leaves it: its socket closed (handleDisconnect)
// or it joined somewhere else. Spec 04 5.6.8.
//
// The host leaving starts the grace: hostPeerId is cleared and
// hostAbsentSince stamped, and the reservation stays. An unsealed visitor is
// sent back to Host absent and loses its seat, because the host's Go client
// never reconnects within a session and a reclaiming host is a new peer that an
// old half-negotiated visitor could not answer; its Try again pairs cleanly. A
// sealed visitor keeps its seat and hears peer-disconnected: its drop runs on
// the data channel, which needs nothing from this server.
//
// The visitor leaving frees seat 1 and tells the host peer-disconnected. A
// sealed room stays sealed, so a later request-join answers room-full until the
// host reopens.
function leaveRequestRoom(peer, meta, now = Date.now()) {
    const roomId = peer.roomId;
    const remaining = (rooms.get(roomId) || []).filter(p => p.id !== peer.id);
    if (peer.id === meta.hostPeerId) {
        meta.hostPeerId = null;
        meta.hostAbsentSince = now;
        if (!meta.sealed) {
            for (const v of remaining) {
                v.roomId = null;
                try { v.send('host-absent', {}); } catch { /* undeliverable */ }
            }
            rooms.delete(roomId);
        } else {
            for (const v of remaining) {
                try { v.send('peer-disconnected', {}); } catch { /* undeliverable */ }
            }
            if (remaining.length) rooms.set(roomId, remaining);
            else rooms.delete(roomId);
        }
    } else {
        for (const h of remaining) {
            try { h.send('peer-disconnected', {}); } catch { /* undeliverable */ }
        }
        if (remaining.length) rooms.set(roomId, remaining);
        else rooms.delete(roomId);
    }
    peer.roomId = null;
}

// The leave-first step of every join.
function leaveCurrentRoom(peer, now = Date.now()) {
    if (!peer.roomId) return;
    const current = roomMeta.get(peer.roomId);
    if (current && current.kind === 'request') {
        leaveRequestRoom(peer, current, now);
        return;
    }
    const oldRoom = rooms.get(peer.roomId);
    if (oldRoom) {
        const remaining = oldRoom.filter(p => p.id !== peer.id);
        if (remaining.length === 0) destroyRoom(peer.roomId);
        else rooms.set(peer.roomId, remaining);
    }
    peer.roomId = null;
}

// Newest valid host wins. After a laptop sleeps, the host's old socket can
// survive 30 to 60 s; the token holder's new socket replaces that ghost rather
// than being locked out by it. The ghost's roomId is cleared, so its later
// close is a no-op in handleDisconnect. No user-connected is re-sent.
//
// A replacement is the host departure the server never saw (D-116), so an
// UNSEALED room loses its visitor exactly as leaveRequestRoom would have done
// it: host-absent, seat cleared. That visitor was paired with the dead socket
// and cannot answer the new host's offer; left seated, it would hold seat 1
// against the invited person while the new host waits for a user-connected
// that never comes. Its Try again then pairs cleanly. A sealed visitor stays:
// its drop runs on the data channel.
function reclaimHostSeat(peer, roomId, meta, now = Date.now()) {
    if (peer.roomId && peer.roomId !== roomId) leaveCurrentRoom(peer, now);
    const room = rooms.get(roomId) || [];
    const old = room.find(p => p.id === meta.hostPeerId);
    if (old && old.id !== peer.id) {
        room.splice(room.indexOf(old), 1);
        old.roomId = null;
    }
    if (!meta.sealed && meta.hostPeerId !== peer.id) {
        for (const v of room.filter(p => p.id !== peer.id)) {
            room.splice(room.indexOf(v), 1);
            v.roomId = null;
            try { v.send('host-absent', {}); } catch { /* undeliverable */ }
        }
    }
    if (!room.includes(peer)) room.push(peer);
    rooms.set(roomId, room);
    peer.roomId = roomId;
    meta.hostPeerId = peer.id;
    meta.hostAbsentSince = null;
    peer.send('room-joined', { role: 'host' });
}

// A request room seals by itself once both seats have routed a signal
// (D-116), the signal-time rule the room seal uses for ordinary rooms
// (D-113): a pair that has exchanged an offer and an answer is the pair the
// drop runs between. request-seal stays the host's explicit, idempotent
// confirmation, but it cannot be the only seal: if the visitor's socket drops
// between the data channel opening and the host's seal frame, that seal finds
// seat 1 empty, and a third party could be seated (and the host sent
// user-connected) in the middle of the drop.
//
// `signaled` holds the ids of seated peers that have routed a signal in the
// current pairing, at most the host and one visitor: it is cleared when a
// visitor is seated and on reopen, and nothing is added once sealed. A visitor
// offered to that leaves before answering has received nothing, so the room
// stays open for the next one.
function noteRequestSignal(meta, sender, target) {
    if (meta.sealed) return;
    meta.signaled.add(sender.id);
    if (meta.signaled.has(target.id)) meta.sealed = true;
}

// The per-socket request-join budget. A frame past it is dropped before any
// lookup: no reply, no room change, no log line, so a flooder gets nothing to
// tune against and one socket can make the server do at most 30 lookups and
// 30 small replies a minute.
function requestJoinAllowed(peer, now = Date.now()) {
    const budget = peer.joinBudget;
    if (!budget || now - budget.windowStart >= REQUEST_JOIN_WINDOW_MS) {
        peer.joinBudget = { windowStart: now, count: 1 };
        return true;
    }
    if (budget.count >= REQUEST_JOINS_PER_MINUTE) return false;
    budget.count++;
    return true;
}

// The per-reservation seating budget. `seatedAt` holds the times of the last
// REQUEST_SEATINGS_PER_MINUTE seatings, oldest first, so it is a constant few
// numbers on the reservation's own record and ends with it: no map, no sweep.
// A rolling window, so never more than the budget in any 60 s. Nothing resets
// it but time: not a reopen (Floe Desktop sends one after every leave), not a
// reclaim.
function seatingAllowed(meta, now) {
    const seatedAt = meta.seatedAt;
    return seatedAt.length < REQUEST_SEATINGS_PER_MINUTE || now - seatedAt[0] >= REQUEST_SEATING_WINDOW_MS;
}

function recordSeating(meta, now) {
    meta.seatedAt.push(now);
    if (meta.seatedAt.length > REQUEST_SEATINGS_PER_MINUTE) meta.seatedAt.shift();
}

// request-join over Socket.IO (the /r page) or /ws (a CLI visitor). Never
// creates a room and never takes seat 0. Precedence (spec 04 5.6.4): the
// budget, the id's shape, the kill switch (which wins over every other
// answer), then host-absent for an unknown or ordinary id alike (no existence
// oracle), or link-ended for a day after its host closed it unused (D-176), an
// idempotent re-join, room-full for a sealed link (the truthful
// answer while its host is briefly away) and for a used one (its marker is
// sealed, D-130), host-absent for an empty seat 0,
// room-full for a full room, room-full past the link's seating budget, and
// only then the seat. The two-key room seal is not applied here: seat 0 is
// token-held and seat 1 is closed by request-seal, so a visitor sharing the
// host's address is seated.
function handleRequestJoin(peer, roomId, now = Date.now()) {
    if (!requestJoinAllowed(peer, now)) return;
    if (rejectBadRoomId(peer, roomId)) return;
    if (!policyStore.requestLinks()) {
        peer.send('disabled', {});
        return;
    }
    const id = roomId.toLowerCase();
    const meta = roomMeta.get(id);
    if (!meta || meta.kind !== 'request') {
        // An unknown id and an ordinary room's id answer alike (no oracle); a
        // link its host ended unused says so for a day (D-176).
        peer.send(isEndedLink(id, now) ? 'link-ended' : 'host-absent', {});
        return;
    }
    if (peer.roomId === id) return; // already seated here: no second user-connected
    if (meta.sealed) {
        peer.send('room-full', {});
        return;
    }
    if (meta.hostPeerId === null) {
        // In its grace: the host may come back, unless the link has ended.
        peer.send(linkOver(meta, now) ? 'link-ended' : 'host-absent', {});
        return;
    }
    const room = rooms.get(id);
    if (!room || room.length >= 2) {
        peer.send('room-full', {});
        return;
    }
    const host = room.find(p => p.id === meta.hostPeerId);
    if (!host) {
        peer.send('host-absent', {}); // defensive: a seated host is always in the array
        return;
    }
    // Last, so it never changes another case's answer, and before the leave,
    // so a refused peer keeps whatever seat it had and the reservation is
    // untouched. The shipped room-full: a full link, as far as anyone can tell.
    if (!seatingAllowed(meta, now)) {
        peer.send('room-full', {});
        return;
    }

    leaveCurrentRoom(peer, now);
    room.push(peer);
    peer.roomId = id;
    recordSeating(meta, now);
    meta.signaled.clear(); // a new pairing: both seats must signal again
    peer.send('request-joined', { role: 'visitor' });
    try {
        host.send('user-connected', { id: peer.id });
    } catch {
        // Undeliverable; the host times out on its own.
    }
}

// request-seal, request-reopen and request-close over /ws, from the host only
// (spec 04 5.6.6). Silent on any mismatch, like handleSignal: no oracle and no
// reply to amplify. The length check keeps a 1 MB id from being lowercased.
// The reservation is looked up before the membership check, so the lookup's
// null check is the guard between an unknown room and a property read.
//
// seal: the data channel is open; a later request-join answers room-full.
// A no-op without a seated visitor.
// reopen: after a Decline the owner chose to keep waiting on, or a failed
// setup. A seated visitor (a squatter, or a declined page that never leaves:
// there is no leave message) is evicted with room-full, and the room unseals.
// close: the room is gone. An unsealed room's reservation goes with it, and
// for REQUEST_ENDED_MARKER_MS a later request-join answers link-ended (Close
// link while waiting, or the link's own end; D-176). A sealed room has been
// used, so its reservation becomes a used marker for REQUEST_USED_MARKER_MS
// (D-130): a later request-join answers room-full, and a host join is refused.
// Of the host's own messages, these are the only ends that leave a marker; a
// lapse and the kill switch leave ended links too (lapseReservation,
// applyPolicyChange). An unsealed visitor hears link-ended; a sealed one is
// left to its data channel. Nobody is seated in a marker and it has no host,
// so no control frame reaches one: a reopen can never unseal a used link.
function handleRequestControl(peer, type, roomId, now = Date.now()) {
    if (typeof roomId !== 'string' || roomId.length !== 36) return;
    const id = roomId.toLowerCase();
    const meta = roomMeta.get(id);
    if (!meta || meta.kind !== 'request' || meta.hostPeerId !== peer.id || peer.roomId !== id) return;
    const room = rooms.get(id) || [];
    const visitor = room.find(p => p.id !== peer.id);

    if (type === 'request-seal') {
        if (visitor) meta.sealed = true;
        return;
    }
    if (type === 'request-reopen') {
        // A sealed room outlives the switch going off (applyPolicyChange
        // leaves it to finish), and reopening it then would wait on a room
        // no request-join can reach. End it the way the switch ends an
        // unsealed one: the host hears refused disabled, which every released
        // Floe Desktop already handles on an open link.
        if (!policyStore.requestLinks()) {
            endRequestRoomOff(id, meta, now);
            return;
        }
        if (visitor) {
            room.splice(room.indexOf(visitor), 1);
            visitor.roomId = null;
            try { visitor.send('room-full', {}); } catch { /* undeliverable */ }
        }
        meta.sealed = false;
        meta.signaled.clear();
        return;
    }
    if (type === 'request-close') {
        const unused = !meta.sealed;
        if (visitor && unused) {
            try { visitor.send('link-ended', {}); } catch { /* undeliverable */ }
        }
        // Unseats both, and leaves the used marker when sealed (the one end
        // that does, D-130); an unsealed close leaves an ended link (D-176).
        endReservation(id, now, { markUsed: true });
        if (unused) noteEndedLink(id, now);
    }
}

// join-room {roomId, hostToken} over /ws. The check order is a security
// property (spec 04 5.6.2): shape checks first, the token regex before any
// hash, then the derivation (one SHA-256) BEFORE the policy check so a
// malformed or foreign token never learns the flag state, then the policy,
// then the lookup with a constant-time compare of two 32-byte digests (a used
// link's marker answers room-full before it), and the limits before anything
// is created. Replies are server constants only. endsIn, the link's remaining
// life, is read only by a create (linkEndsAt); a reclaim keeps the end it has.
function handleHostJoin(peer, roomId, hostToken, now = Date.now(), endsIn = undefined) {
    if (rejectBadRoomId(peer, roomId)) return;
    if (typeof hostToken !== 'string' || !HOST_TOKEN_REGEX.test(hostToken)) {
        peer.send('error', { message: 'Invalid host token' });
        return;
    }
    // Lowercase, the derivation's own spelling, is the one key the room lives
    // under, whatever case the host sent.
    const id = roomIdFromToken(hostToken);
    if (roomId.toLowerCase() !== id) {
        peer.send('error', { message: 'Invalid host token' });
        return;
    }
    if (!policyStore.requestLinks()) {
        peer.send('refused', { code: 'disabled' });
        return;
    }

    const presented = hostTokenHash(hostToken);
    const meta = roomMeta.get(id);
    if (meta && meta.kind === 'request') {
        // A used link (D-130): never reclaimed, never re-created, until its
        // marker ends. Before the compare, which a marker has no digest for.
        // room-full is the answer a host join already gives for an id it may
        // not take (an ordinary room there): it asserts nothing false, where
        // each refused code names a policy that does not hold here (disabled,
        // limited) and that Floe Desktop shows its own copy for. Only the
        // token's holder gets this far (the derivation above), and that its
        // own link was used is nothing it did not already know.
        if (meta.used) {
            peer.send('room-full', {});
            return;
        }
        if (!crypto.timingSafeEqual(presented, meta.hostTokenHash)) {
            peer.send('room-full', {});
            return;
        }
        if (meta.hostPeerId === null && now - meta.hostAbsentSince > REQUEST_GRACE_MS) {
            // Lazy expiry, sealed or not: the reservation goes (no used marker;
            // only request-close leaves one) and a fresh (counted) create
            // follows, which forgets the end it keeps if it succeeds.
            lapseReservation(id, meta, now);
        } else {
            reclaimHostSeat(peer, id, meta, now); // not counted against the daily budget
            return;
        }
    }
    // An ordinary room at the token's own derived id can only be there because
    // someone read the id off the link (an honest collision is 2^-122), most
    // likely to deny it once the reservation lapsed (a restart, or the host
    // away past the grace). The token's holder takes it back: its occupants
    // hear room-full and lose their seats. (A used link never reaches this
    // line: its marker answered room-full above.)
    if (roomMeta.has(id) || rooms.has(id)) {
        for (const p of rooms.get(id) || []) {
            p.roomId = null;
            try { p.send('room-full', {}); } catch { /* undeliverable */ }
        }
        destroyRoom(id);
    }
    if (createsInWindow(peer.key, now) >= REQUEST_CREATES_PER_DAY) {
        peer.send('refused', { code: 'limited' });
        return;
    }
    const ownerDigest = sealDigest(peer.key);
    if ((liveByKey.get(ownerDigest) || 0) >= REQUEST_LIVE_PER_KEY || requestRoomIds.size >= MAX_REQUEST_ROOMS) {
        peer.send('refused', { code: 'busy' });
        return;
    }

    leaveCurrentRoom(peer, now);
    roomMeta.set(id, {
        keys: new Set(), // the room seal's field; a join never counts (handleSignal)
        kind: 'request',
        hostTokenHash: presented,
        hostPeerId: peer.id,
        sealed: false,
        signaled: new Set(), // peer ids, not keys: who has signaled in this pairing (noteRequestSignal)
        seatedAt: [], // times of the last few seatings (seatingAllowed)
        createdAt: now,
        hostAbsentSince: null,
        ownerDigest, // the creating key's digest, for REQUEST_LIVE_PER_KEY; never the key
        endsAt: linkEndsAt(endsIn, now), // the link's own end, or null (W3 R1-02)
    });
    requestRoomIds.add(id);
    liveByKey.set(ownerDigest, (liveByKey.get(ownerDigest) || 0) + 1);
    endedLinks.delete(id); // a link made again is no longer ended
    forgetCodesFor(id); // no phrase may alias a request room
    rooms.set(id, [peer]);
    peer.roomId = id;
    recordCreate(peer.key, now);
    peer.send('room-joined', { role: 'host' });
}

// Runs after the policy store swapped in a new policy whose effective flag
// changed. When request links go from on to off, every UNSEALED request room is
// ended: the seated host is told refused {code:'disabled'}, a seated visitor
// disabled, and both lose their seat. A sealed room is left alone, because its
// drop runs on its data channel and needs nothing more from this server.
// Nothing here logs: the store already wrote its one fixed line.
//
// An ended room leaves the mark a close or a lapse would (C1-07), for when
// request links are back on: a seated host takes refused {disabled} as its
// link's end (requestlink.go), so that link answers link-ended at once, and a
// host away in its grace heard nothing and may come back to make its link
// again, so that link answers from the end it named, as a lapse does.
function applyPolicyChange(prev, next, now = Date.now()) {
    if (!(prev && prev.requestLinks === true) || (next && next.requestLinks === true)) return;
    for (const [roomId, meta] of roomMeta) {
        if (meta.kind !== 'request' || meta.sealed) continue;
        endRequestRoomOff(roomId, meta, now);
    }
}

// endRequestRoomOff ends one request room because request links are off: the
// seated host is sent refused {code:'disabled'}, a seated visitor disabled,
// the reservation is forgotten, and the id answers link-ended for 24 hours
// (from now when the host was told, else from the end its host named). The
// switch going off (applyPolicyChange) and a reopen while off
// (handleRequestControl) both end a room this one way.
function endRequestRoomOff(roomId, meta, now) {
    let hostTold = false;
    for (const p of rooms.get(roomId) || []) {
        p.roomId = null;
        try {
            if (p.id === meta.hostPeerId) {
                p.send('refused', { code: 'disabled' });
                hostTold = true;
            } else {
                p.send('disabled', {});
            }
        } catch {
            // Undeliverable; the peer times out on its own.
        }
    }
    rooms.delete(roomId);
    const endsAt = meta.endsAt;
    forgetReservation(roomId);
    if (hostTold) noteEndedLink(roomId, now);
    else if (typeof endsAt === 'number') noteEndedLink(roomId, endsAt);
}

// The Socket.IO twin of WS_SEND_BUFFER_CEILING below: one full inbound packet
// (maxHttpBufferSize). engine.io queues a session's packets in its writeBuffer
// while the transport is still writing the last batch, and a websocket
// transport's ws holds what the kernel has not taken, so everything aimed at a
// browser peer that stopped reading stays in this process until engine.io's
// ping timeout ends the session, about 45 s in (pingInterval 25 s plus
// pingTimeout 20 s, the defaults, since neither is set here). Measured before
// this bound (median of three, one flooder and a partner that paused its
// socket, 60 KB signals): the server's resident memory grew 185 MiB in the 42 s
// before the ping timeout closed the target, for 154 MiB offered and all of it
// accepted, and only that close freed it. With the bound the target was cut
// off 0.34 s in, after 1.4 MiB, and the server peaked 4 MiB above where it
// started.
const SIO_SEND_BUFFER_CEILING = 1e6;
// A reading peer's queue holds a few packets at most (a whole signaling
// exchange is a few dozen), so more than this many means it is not reading
// whatever their size. It also bounds the walk below: without it a flood of
// tiny signals would cost every send a walk the length of the queue, about
// 20,000 packets before a megabyte of them adds up.
const SIO_SEND_QUEUE_CEILING = 1000;

// Whether one Socket.IO connection holds more unsent than the ceilings allow:
// the packets in its engine.io writeBuffer, plus what its websocket has handed
// to ws that the kernel has not taken. These are engine.io 6 internals
// (Socket.writeBuffer, a packet's data, the transport's socket), so every read
// is guarded: a field that is not there counts as nothing queued, and an
// upgrade of either library can only switch the bound off, never cut off a
// peer that reads. A packet's data is the encoded string Socket.IO wrote, or a
// Buffer for a binary attachment; characters and bytes are summed alike.
function sioSendBacklogOver(socket) {
    const conn = socket.conn;
    if (!conn) return false;
    const queue = Array.isArray(conn.writeBuffer) ? conn.writeBuffer : [];
    if (queue.length > SIO_SEND_QUEUE_CEILING) return true;
    const ws = conn.transport && conn.transport.socket;
    let held = ws && typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
    for (const packet of queue) {
        const data = packet && packet.data;
        if (data && typeof data.length === 'number') held += data.length;
    }
    return held > SIO_SEND_BUFFER_CEILING;
}

// What one engine.io session queues on its own behalf, outside
// createSocketIOPeer().send and so outside sioSendBacklogOver: the ack of the
// app-level 'ping', the CONNECT_ERROR a refused connect to '/' gets, and
// engine.io's own heartbeat ping. engine.io 6 takes any pong as a heartbeat,
// asked for or not, so a client that stops reading and keeps sending unasked
// pongs never reaches the ping timeout, and every such reply would wait in its
// writeBuffer for the life of the connection. The ping ack has a lower bound
// of its own (answerSocketIOPing); this is the backstop for the rest, and for
// anything Socket.IO answers on its own later. packetCreate fires just before
// a packet joins writeBuffer, so the session closes once more than
// SIO_SEND_QUEUE_CEILING packets wait and one more is made. A burst that one
// read sets off counts as well, since the transport writes one batch at a
// time. More than, not at: sioSendBacklogOver refuses at the same count, so a
// flood aimed at a page reaches the peer path's disconnect(true) first, which
// frees that page's seat and tells its partner. If the page has stopped
// reading, the DISCONNECT packet disconnect(true) makes is then the one more,
// so the session closes here too and the page never receives that packet. A
// page that still reads, cut off by a partner's burst that arrived in one
// read, has handed its queue to the transport by then and receives it (both
// measured with engine.io 6.6.11). close(true) clears writeBuffer at once,
// where close() would wait for a 'drain' a stalled client never gives; the
// batch already handed to ws stays until ws's 30 s close timeout, which bounds
// it. A page closed here sees a transport close, or "ping timeout" if it reads
// again only after the ping timeout, and its socket reconnects by itself
// (socket.io-client 4.8.4 with getSocket()'s options in useSignaling.ts),
// except on /r before its channel opens, where the attempt ends and the
// socket stays down until Try again. What a page the peer path cut off sees
// is in createSocketIOPeer. On the next tick, never inside sendPacket, which
// still pushes and flushes the packet after this returns. writeBuffer is an
// engine.io 6 internal: missing, it counts as empty, so an upgrade can only
// switch the bound off.
function guardSessionBacklog(conn) {
    let closing = false;
    conn.on('packetCreate', () => {
        if (closing) return;
        const queue = conn.writeBuffer;
        if (!Array.isArray(queue) || queue.length <= SIO_SEND_QUEUE_CEILING) return;
        closing = true;
        process.nextTick(() => conn.close(true));
    });
}

// The ack of the app-level 'ping', which feeds the page's latency readout and
// nothing else (useSignaling.ts). socket.io-client buffers that 2 s ping while
// the page is offline and sends the whole buffer on reconnect, about 1,000
// after 33 minutes, and any client can send pings as fast as it likes. Each
// ack joins writeBuffer while the transport is still writing the last batch,
// so no ack while more than SIO_PING_ACK_QUEUE_MAX packets already wait: a
// burst costs those pings their readout, never the session, and a flood
// queues no more than this many acks. A reading page has none or one waiting.
const SIO_PING_ACK_QUEUE_MAX = 32;

function answerSocketIOPing(socket, callback) {
    if (typeof callback !== 'function') return;
    const queue = socket.conn && socket.conn.writeBuffer;
    if (Array.isArray(queue) && queue.length > SIO_PING_ACK_QUEUE_MAX) return;
    callback();
}

// Packets Floe's pages never send, refused before socket.io acts on them.
// - A binary frame, or the text header of a BINARY_EVENT (5) or BINARY_ACK (6):
//   socket.io-parser holds every attachment such a header announces until the
//   last one arrives, up to its maxAttachments of 10 at up to maxHttpBufferSize
//   each, about 10 MB one session could park for as long as it stays connected.
// - A CONNECT to any namespace but '/' (a packet that starts '0/'; the client
//   writes a bare '0' for '/'): Floe has one namespace, and the CONNECT_ERROR
//   echoes the name asked for, so each request could make the server queue up
//   to maxHttpBufferSize of the client's own choosing.
// engine.io emits 'packet' before 'data', and the close runs socket.io's
// onclose synchronously, which removes its 'data' listener, so the refused
// packet never reaches the decoder.
function refuseUnusedPackets(conn) {
    conn.on('packet', (packet) => {
        if (!packet || packet.type !== 'message') return;
        const data = packet.data;
        if (typeof data !== 'string' || data[0] === '5' || data[0] === '6' || (data[0] === '0' && data[1] === '/')) {
            conn.close(true);
        }
    });
}

function createSocketIOPeer(socket, key) {
    return {
        id: socket.id,
        key,
        roomId: null,
        send(type, data) {
            // Checked before every send, as createWSPeer does, and cut off the
            // same way: a peer this far behind has stopped being a peer.
            // disconnect(true) leaves the namespace and closes the engine.io
            // session too (which first drains what it already holds, for at most
            // the ping timeout, unless guardSessionBacklog drops it), so
            // handleDisconnect frees the seat and tells the partner, and nothing
            // more is queued for it. What the page sees depends on whether the
            // DISCONNECT this makes reaches it (measured with engine.io 6.6.11
            // and socket.io-client 4.8.4). If the page has stopped reading: past
            // SIO_SEND_QUEUE_CEILING packets it is one packet too many for
            // guardSessionBacklog, which drops it with the queue, and the page
            // sees a transport close, or "ping timeout" if it reads again only
            // after the ping timeout; past SIO_SEND_BUFFER_CEILING bytes it
            // waits behind the queue, and the page is told "io server
            // disconnect" if it reads again before the ping timeout, or sees
            // "ping timeout" if it reads later. A page that still reads, cut off
            // by a partner's burst that arrived in one read, is told "io server
            // disconnect": its queue has gone to the transport by the next tick.
            // After "io server disconnect" neither the main page nor /r
            // reconnects by itself; after a transport close or "ping timeout"
            // the socket does, except on /r before its channel opens, where the
            // attempt ends and the socket stays down until Try again. Silent, as
            // on /ws. On the next tick,
            // never inside send: socket.io runs handleDisconnect inside
            // disconnect(true), and a send can come from inside the partner's
            // handleDisconnect, which would then seat this peer again after its
            // own disconnect had run. A send before that tick drops here too, and
            // disconnect does nothing to a socket that has already closed.
            if (socket.connected && sioSendBacklogOver(socket)) {
                process.nextTick(() => socket.disconnect(true));
                return;
            }
            // 'user-connected' historically sent just the peer ID string in the
            // Socket.IO version. Keep this for browser backward compatibility.
            if (type === 'user-connected') {
                socket.emit(type, typeof data === 'object' ? data.id : data);
            } else {
                socket.emit(type, data);
            }
        },
    };
}

// One full inbound frame (the wss maxPayload below). A whole signaling exchange
// is under 10 KB, so a /ws target holding more than one frame's worth of undrained
// output is not reading, and everything further aimed at it accumulates in this
// process's heap. Measured before this bound: one attacker pair, the flooder and
// a partner that paused its socket, grew the server's working set by 157 MB in
// about 3.2 seconds and was still climbing when the probe stopped itself. With
// the bound in place the same probe ran its full 30 seconds instead of stopping
// itself: 2600 frames offered, 94 MB peak, 30 MB above where it started.
const WS_SEND_BUFFER_CEILING = 1e6;

function createWSPeer(ws, key) {
    return {
        id: ws.peerId,
        key,
        roomId: null,
        send(type, data) {
            if (ws.readyState !== WebSocket.OPEN) return;
            // Checked before every send, so what one peer can aim at another
            // through this path is bounded at the ceiling plus the one frame in
            // flight, about 2 MB. That is the bound on this path alone: the
            // app-level ping reply answers on the socket's own behalf without
            // coming through here, and answerPing bounds that backlog by its
            // own count. Terminate rather than drop: a peer
            // this far behind has already stopped being a peer, and dropping
            // alone would leave the queued megabyte held for the life of the
            // socket. Silent, though not for a rate reason: terminate() moves
            // readyState to CLOSING synchronously, so the guard above swallows
            // every later send and this branch can fire at most once per socket,
            // which connection creation already bounds. It stays silent because
            // this change is scoped to the bound itself, which leaves the path
            // with no counter and no log line for an operator to see.
            if (ws.bufferedAmount > WS_SEND_BUFFER_CEILING) {
                ws.terminate();
                return;
            }
            // Spread data into the top-level object alongside "type"
            ws.send(JSON.stringify({ type, ...data }));
        },
    };
}

// The reply to a /ws app-level ping, byte for byte what every released CLI and
// Floe Desktop waits for.
const PONG_FRAME = JSON.stringify({ type: 'pong' });
// Pongs handed to ws whose writes have not completed. ws runs a send's
// callback on a later tick even when the kernel took the bytes at once, and it
// handles a whole read in one go, so this counts the pongs one read can queue
// before any write completes as well as those a client that stopped reading
// leaves behind: 61 pings in one read end the socket either way. Honest /ws
// clients never come near it: only the desktop request lane and e2ehost send
// app-level pings, one every 25 s, and the CLI sends none. Counted rather
// than weighed: WS_SEND_BUFFER_CEILING would let about 60,000 of these 15-byte
// frames through, each held with its own write request. The heartbeat still
// ends a socket that stops reading within two ticks; this bounds what it can
// queue meanwhile. The same count and the same answer ws 8.23.0 gives its own
// automatic pongs to protocol pings (maxPendingAutoPongs,
// GHSA-37g9-w4hg-h9qr): terminate, and the readyState guard below swallows
// every later ping.
const WS_PONGS_IN_FLIGHT_MAX = 60;

function answerPing(ws) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const inFlight = ws.pongsInFlight || 0;
    if (inFlight >= WS_PONGS_IN_FLIGHT_MAX) {
        ws.terminate();
        return;
    }
    ws.pongsInFlight = inFlight + 1;
    ws.send(PONG_FRAME, () => { ws.pongsInFlight--; });
}

function handleJoinRoom(peer, roomId) {
    if (rejectBadRoomId(peer, roomId)) return;

    // Never seat by join order in a request room, host present or in grace:
    // without this, a plain join-room into a reservation whose room array is
    // gone would create the room and take seat 0. Before the leave-first block,
    // so a refused peer keeps whatever seat it had. Named `reserved`: `meta`
    // below is the seal's.
    const reserved = roomMeta.get(roomId.toLowerCase());
    if (reserved && reserved.kind === 'request') {
        peer.send('room-full', {});
        return;
    }

    // If already in a room, leave it first, a request-room member through the
    // request rules (a host's departure starts the grace). Here, before the
    // seal and the full-room refusals below; the request handlers leave last.
    leaveCurrentRoom(peer);

    // The seal. Once two distinct keys have routed signals in a room, a third
    // key is refused for as long as the room exists, so a stranger holding the
    // link cannot take the receiver's seat after the receiver leaves or drops.
    //
    // Counted in signaling keys, never in seats and never as a "has been
    // paired" flag. The browser re-joins a reconnecting sender with a bare
    // join-room (P2PTransfer.tsx, the socket reconnect handler), which can land
    // in seat two beside its own ghost, and under a new key when the sender's
    // network changed while it waited. A flag or a seat count would then have
    // the sender seal its own room against the real receiver. Neither the ghost
    // nor the waiting sender routes a signal, while a real pair always has
    // before any file byte moves (handleSignal).
    //
    // Fails open, on purpose, for peers that share a key (one NAT, one IPv6
    // /64): they never reach two keys, so a stranger behind the receiver's own
    // address is not refused. Closing that needs a per-room token, and the
    // released clients have no field to send one in. The e2e suite runs every
    // peer on one host, which can reach two keys on a dual-stack loopback
    // (127.0.0.1 keys as itself, ::1 as its /64) but cannot present a third, so
    // it is never refused.
    const meta = roomMeta.get(roomId);
    if (meta && meta.keys.size >= 2 && !meta.keys.has(sealDigest(peer.key))) {
        peer.send('room-full', {});
        return;
    }

    const room = rooms.get(roomId) || [];

    if (room.length === 0) {
        room.push(peer);
        rooms.set(roomId, room);
        roomMeta.set(roomId, { keys: new Set() });
        peer.roomId = roomId;
        peer.send('room-joined', { role: 'sender' });
    } else if (room.length === 1) {
        room.push(peer);
        rooms.set(roomId, room);
        peer.roomId = roomId;
        // The code has done its job: both seats are taken, so retire it. Burning
        // here rather than on the first GET is what keeps a pre-join failure
        // recoverable. A receiver that resolves the code and then cannot reach
        // the room (a 429 on ICE credentials, an output path it cannot write,
        // --relay-only against a relay-less server, desktop Hide my IP) never
        // took a seat, so it must be able to retry the same code.
        forgetCode(roomId);
        peer.send('room-joined', { role: 'receiver' });
        // Tell the first peer that a second peer has joined
        room[0].send('user-connected', { id: peer.id });
    } else {
        peer.send('room-full', {});
    }
}

// The signal a peer relays, bounded before this server serializes it (W3 R5
// O-1). A whole signaling exchange is under 10 KB: an offer or answer with
// every candidate of a many-adapter PC, or one candidate. Relaying
// re-serializes the signal, and that can grow it past the frame it came in: a
// number written 9e20 comes out 21 characters long, and a Socket.IO binary
// attachment as a JSON array of byte values, about four times its size.
// Measured before this bound: a 1 MB /ws frame went out as 4.4 MB, and one
// Socket.IO event with ten 1 MB attachments (socket.io-parser's ceiling) made
// the server build a 40 MB frame for a /ws target, stalling it for about
// 350 ms and taking 170 MB. A signal is relayed only when it is plain JSON
// (objects, arrays, strings, finite numbers, booleans, null), at most
// SIGNAL_MAX_DEPTH deep and at most SIGNAL_MAX_CHARS characters (UTF-16
// units) long as JSON.stringify writes it for the target, keys and escapes
// included; anything else is dropped, silently, like any undeliverable
// signal. A character is at most three bytes on the wire, so a relayed
// signal is at most 192 KiB, far inside the 2 MiB a Go peer reads. The walk
// stops at the first level or character past a bound, so a refused signal
// costs no more than the bound to look at.
const SIGNAL_MAX_CHARS = 64 * 1024;
const SIGNAL_MAX_DEPTH = 8;

function signalFits(signal) {
    let left = SIGNAL_MAX_CHARS;
    // A string, value or key, with its quotes. An escape is at most six
    // characters as JSON.stringify writes it (C1-09: keys were counted raw).
    const text = (value) => {
        left -= 2;
        for (let i = 0; i < value.length && left >= 0; i++) {
            const c = value.charCodeAt(i);
            left -= c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff) ? 6 : 1;
        }
        return left >= 0;
    };
    const fits = (value, depth) => {
        if (value === null || typeof value === 'boolean') return (left -= 5) >= 0;
        if (typeof value === 'number') return Number.isFinite(value) && (left -= String(value).length) >= 0;
        if (typeof value === 'string') return text(value);
        if (typeof value !== 'object' || depth >= SIGNAL_MAX_DEPTH) return false;
        if (Array.isArray(value)) {
            left -= 2;
            for (const item of value) {
                if ((left -= 1) < 0 || !fits(item, depth + 1)) return false;
            }
            return left >= 0;
        }
        // A Buffer, a typed array, an ArrayBuffer or any class instance is not
        // what a signal is; Socket.IO hands binary attachments over as Buffers.
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return false;
        left -= 2;
        for (const key of Object.keys(value)) {
            // The key, then its colon and a comma.
            if (!text(key) || (left -= 2) < 0 || !fits(value[key], depth + 1)) return false;
        }
        return left >= 0;
    };
    return fits(signal, 0);
}

// A relay candidate also names the address its sender reached the relay from,
// raddr and rport. No peer uses it, it is there for diagnosis, and a relay-only
// connection promises the other side the relay's address alone, so none is
// passed on with it, whatever build it comes from. The values are the ones
// RFC 8839, 5.1, asks for when that address stays private.
const RELAY_ORIGIN = /^(candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ relay )raddr \S+ rport \d+/i;

function withoutRelayOrigin(signal) {
    const line = signal.candidate?.candidate;
    if (typeof line !== 'string') return signal;
    const blank = line.replace(RELAY_ORIGIN, (all, head, address) =>
        `${head}raddr ${address.includes(':') ? '::' : '0.0.0.0'} rport 9`);
    if (blank === line) return signal;
    return { ...signal, candidate: { ...signal.candidate, candidate: blank } };
}

function handleSignal(senderPeer, signal, targetId) {
    if (!signal) return;

    // A peer may only signal within the room it has actually joined. Use the
    // server-tracked roomId (never a client-supplied one) so a peer cannot
    // route signals into a room it is not a member of.
    if (!senderPeer.roomId) return;
    const room = rooms.get(senderPeer.roomId);
    if (!room) return;

    // Every room holds exactly two peers, so the target is always "the other
    // peer in my room". If the client named a specific target, it must match
    // that peer; otherwise the signal is dropped.
    const targetPeer = room.find(p => p.id !== senderPeer.id);
    if (!targetPeer) return;
    if (targetId && targetPeer.id !== targetId) return;
    // Before the seal counts it: a dropped signal was never routed.
    if (!signalFits(signal)) return;

    // From here the signal goes to the other seat, and only now does the
    // sender's key count toward the room seal (handleJoinRoom). A sender and a
    // receiver each route one (the offer, the answer) before any file byte can
    // move; a ghost never routes one, and a lone sender has no seat to route to.
    // Only the sender of the signal counts: a receiver that was offered to and
    // left before answering has received nothing. The key comes from the
    // connection, never from the frame. At most three keys: once two count, only
    // a peer already seated then can add one more.
    //
    // Not in a request room (D-116): nothing reads its keys (the reserved guard
    // in handleJoinRoom returns first), and its seat 1 frees on the visitor's
    // own disconnect, so the three-key bound above does not hold there and a
    // digest per visitor would pile up for the life of the reservation.
    const meta = roomMeta.get(senderPeer.roomId);
    if (meta && meta.kind !== 'request') meta.keys.add(sealDigest(senderPeer.key));
    else if (meta) noteRequestSignal(meta, senderPeer, targetPeer);

    // signal is the only peer-supplied value this server serializes: roomId is
    // UUID-checked and target is only compared. JSON.stringify recurses, so a
    // nested-array signal overflows the stack (measured: 2235 levels, a 4.4 KB
    // frame) inside createWSPeer.send for a CLI target or socket.io's encoder
    // for a browser one, and throws where nothing catches it. Silent on purpose:
    // logging per attempt is a flood lever at a rate the caller picks.
    try {
        targetPeer.send('signal', { signal: withoutRelayOrigin(signal), sender: senderPeer.id });
    } catch {
        // Undeliverable. The peers time out on their own.
    }
}

function handleDisconnect(peer, now = Date.now()) {
    // Also covers a ghost host that newest-host-wins replaced: its roomId was
    // cleared, so its late close changes nothing.
    if (!peer.roomId) return;
    const meta = roomMeta.get(peer.roomId);
    if (meta && meta.kind === 'request') {
        leaveRequestRoom(peer, meta, now);
        return;
    }
    const room = rooms.get(peer.roomId);
    if (!room) return;

    // Remove only the disconnecting peer (same shape as the leave-old-room
    // block in handleJoinRoom). The remaining peer keeps its seat and roomId,
    // so the room survives a one-sided drop: the departed side can rejoin the
    // same room id after a Socket.IO auto-reconnect, and a stale socket's late
    // ping-timeout disconnect removes just its own ghost entry instead of
    // tearing down a room the same user has already rejoined.
    const remaining = room.filter(p => p.id !== peer.id);
    remaining.forEach(p => p.send('peer-disconnected', {}));
    if (remaining.length === 0) destroyRoom(peer.roomId);
    else rooms.set(peer.roomId, remaining);
    peer.roomId = null;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const server = http.createServer(app);

// ---------------------------------------------------------------------------
// Socket.IO (browser web app — unchanged protocol, new routing backend)
// ---------------------------------------------------------------------------

const io = new Server(server, {
    cors: {
        origin: allowedOrigins,
        methods: ['GET', 'POST'],
        credentials: true,
    },
    // The Origin check for both Socket.IO transports, run by engine.io on the
    // handshake before any session exists (io.use would run after one has been
    // opened). A refused websocket upgrade gets engine.io's 400 with this
    // message as its body, a refused polling handshake a 403. cors above stays
    // as it is: it only decides which answers a browser may read.
    allowRequest: (req, callback) => {
        if (isAllowedOrigin(req.headers.origin, req.headers.host)) return callback(null, true);
        warnRejectedOrigin('/socket.io', req.headers.origin, req.headers.host);
        callback('Origin not allowed', false);
    },
    maxHttpBufferSize: 1e6, // Signaling only: SDP/ICE < 10 KB
    // Nothing loads Socket.IO's own client files from this server: the web app
    // bundles socket.io-client, and the e2e specs inject the copy in
    // client/node_modules. With them off, /socket.io/ serves the transports only.
    serveClient: false,
});

// Every engine.io session, in the same synchronous emit as socket.io's own
// 'connection' listener (registered inside new Server() above, so it runs
// first): these bound what a session can make this process hold, whether or
// not it ever joins the namespace.
io.engine.on('connection', (conn) => {
    guardSessionBacklog(conn);
    refuseUnusedPackets(conn);
});

// Both limits refuse here, not in allowRequest. A middleware refusal reaches
// the browser as connect_error with this message and leaves the socket
// inactive, which the main page's banner and retry and /r's SOCKET_REFUSED
// wait for; an allowRequest refusal is a transport error the manager retries
// with neither. The open-socket cap uses the rate limit's words for the same
// reason: both pages show that banner for it.
io.use((socket, next) => {
    const ip = getClientIp(socket.handshake.headers['x-forwarded-for'], socket.handshake.address);
    const key = rateKey(ip);
    if (socketCapReached(key) || !checkRateLimit(ip)) return next(new Error('Rate limit exceeded'));
    // The key the room seal counts this peer under (handleJoinRoom), and the
    // one the connection handler holds an open-socket place under.
    socket.data.rateKey = key;
    next();
});

io.on('connection', (socket) => {
    // Held here, not in io.use: Socket.IO acts on next() a tick later and
    // drops a socket whose session closed in between with no 'disconnect', so
    // a place taken in io.use could never be given back. 'disconnect' fires
    // once, and only for a socket that reached this handler.
    const key = socket.data.rateKey;
    const held = holdSocket(key);
    socket.on('disconnect', (reason) => {
        releaseSocket(key);
        // A client that leaves the namespace keeps its Engine.IO session, which
        // this cap no longer counts and connectTimeout no longer closes (the
        // connect cleared it): at a cap of 3, one address kept 10 such sessions
        // open past 55 s. Floe has one namespace, and socket.io-client closes
        // the session itself once its last namespace socket leaves.
        if (reason === 'client namespace disconnect') socket.conn.close();
    });
    // One session can ask for the namespace many times in one read (a polling
    // POST carries many packets, one TCP read many WebSocket frames), and
    // io.use runs for all of them before this handler runs for any, so each
    // passed the cap check with the same count. Whatever lands past the cap
    // leaves at once. socket.io-client asks once per session.
    if (held > MAX_SOCKETS_PER_IP) {
        socket.disconnect();
        return;
    }

    const peer = createSocketIOPeer(socket, key);

    socket.on('ping', (callback) => answerSocketIOPing(socket, callback));

    socket.on('join-room', (roomId) => {
        handleJoinRoom(peer, roomId);
    });

    // The visitor's only way in; the host is always on /ws (no Socket.IO host
    // path). handleRequestJoin checks the budget, then the type, first.
    socket.on('request-join', (roomId) => {
        handleRequestJoin(peer, roomId);
    });

    socket.on('signal', (data) => {
        if (!data || typeof data !== 'object' || !data.signal) return;
        handleSignal(peer, data.signal, data.target || null);
    });

    socket.on('disconnecting', () => {
        handleDisconnect(peer);
    });
});

// ---------------------------------------------------------------------------
// WebSocket server, used by the CLI and Floe Desktop
// Path: /ws
// ---------------------------------------------------------------------------

// maxPayload caps inbound frames at 1 MB to match Socket.IO's maxHttpBufferSize.
// Signaling carries only SDP/ICE (< 10 KB); larger frames are rejected (close 1009).
const wss = new WebSocketServer({ noServer: true, maxPayload: 1e6 });

// Heartbeat period. A test knob, not an operator setting: production and every
// self-host leave it unset and run at 30 s. server/crashguard.test.js sets it so
// the reap it asserts happens in under two seconds instead of 86.
// Clamped, because setInterval takes a 32-bit signed delay and turns anything
// below 1 or above that range into 1 ms: an unset or unparsable value is 30 s,
// but HEARTBEAT_MS=1, a negative number or one past the 32-bit range would
// otherwise ping and reap every peer within milliseconds of it connecting, and
// by design neither kill path says so. The floor is 100 ms; the crash-guard
// tests run at 300.
const HEARTBEAT_MS = Math.min(
    2147483647,
    Math.max(100, parseInt(process.env.HEARTBEAT_MS, 10) || 30000)
);

// Answer an upgrade we will not complete, then close. Same shape as ws's own
// abortHandshake. A bare destroy would also work; a reason on the wire is what
// makes a misconfigured proxy diagnosable.
function refuseUpgrade(socket, code) {
    if (!socket.writable) {
        socket.destroy();
        return;
    }
    const body = http.STATUS_CODES[code] || 'Bad Request';
    socket.once('finish', () => socket.destroy());
    socket.end(
        `HTTP/1.1 ${code} ${body}\r\n` +
        'Connection: close\r\n' +
        'Content-Type: text/plain\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        '\r\n' +
        body
    );
}

// Manually route WebSocket upgrades so the ws library does NOT interfere
// with Socket.IO's own WebSocket upgrade on /socket.io/.
// Without this, ws calls socket.destroy() for paths that don't match '/ws',
// which kills Socket.IO's transport upgrade and forces unreliable long-polling.
function handleUpgradeRequest(req, socket, head) {
    // First, before anything below can throw. Node removes its own socket
    // 'error' listener before emitting 'upgrade', and nothing attaches another
    // to a socket this handler refuses, so a client reset while the refusal is
    // being written is an unhandled 'error' event (measured on the 400 and the
    // 404). ws attaches its own in setSocket, so a completed /ws connection is
    // unaffected.
    socket.on('error', () => {});

    // req.url is a raw request target, not a URL. Node's parser accepts several
    // that WHATWG URL rejects ("//", "///", "//?", "//[", "//@", "//%"), and a
    // throw here runs synchronously inside the listener. new URL rather than a
    // split on '?' because it also matches the absolute-form target
    // (GET http://api.floe.one/ws HTTP/1.1) some proxies send.
    let pathname;
    try {
        pathname = new URL(req.url, 'http://x').pathname;
    } catch {
        refuseUpgrade(socket, 400);
        return;
    }

    // Socket.IO's upgrades are left alone, and this return stays above every
    // refusal below it: engine.io's own listener runs first and has already
    // claimed these sockets, so a status line written here would land in one
    // it owns. engine.io claims by a literal prefix compare on the UNPARSED
    // target (`path === req.url.slice(0, path.length)`) while the checks below
    // compare a normalized pathname, so "/socket.io/../ws?EIO=4" is engine.io's
    // by the first and /ws by the second, and completing it twice throws.
    // Reusing engine.io's own predicate, rather than matching dot segments,
    // covers the %2e%2e and backslash spellings too.
    if (req.url.startsWith(io.path() + '/')) return;

    // Neither ours nor engine.io's, so it is answered here. Left alone, the
    // socket gets no status at all (engine.io ends an upgrade it did not claim
    // about a second later, empty), and a proxy that forwards /ws/ or a
    // prefixed path then looks like a server that is down. No log line with
    // the 404: the path is the caller's text, at the caller's rate.
    if (pathname !== '/ws') {
        refuseUpgrade(socket, 404);
        return;
    }

    // The Origin check, below the pass-through like the 404, on purpose: placed
    // above that return it would answer for sockets engine.io owns. By here
    // the socket is ours, because the pass-through reuses engine.io's own claim
    // predicate. Socket.IO's half of the check is its allowRequest option, not
    // this. No ws verifyClient and no check in the connection handler: both run
    // after this point and would only repeat it.
    if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
        warnRejectedOrigin('/ws', req.headers.origin, req.headers.host);
        refuseUpgrade(socket, 403);
        return;
    }

    // Any future drift between the two routers lands on that same throw.
    // Destroy rather than refuse: reaching here means someone else may own this
    // socket, and writing a 400 into one engine.io has upgraded puts
    // "HTTP/1.1 400 Bad Request" mid-stream in a live WebSocket (measured).
    try {
        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req);
        });
    } catch {
        socket.destroy();
    }
}

server.on('upgrade', handleUpgradeRequest);

wss.on('connection', (ws, req) => {
    // Before the rate-limit return below, which never reaches the real handler
    // at the foot of this function. ws emits 'error' on the WebSocket for any
    // framing fault (an unmasked frame is 4 bytes), close() only starts the
    // handshake and leaves the Receiver reading for 30s, and an 'error' with no
    // listener throws. Both listeners run; handleDisconnect is idempotent.
    ws.on('error', () => {});

    const ip = getClientIp(req.headers['x-forwarded-for'], req.socket.remoteAddress);
    const key = rateKey(ip);
    // The open-socket cap first, as in io.use. Both refusals are 1008 with
    // the same reason, which released CLIs and desktops already treat as a
    // limit.
    if (socketCapReached(key) || !checkRateLimit(ip)) {
        ws.close(1008, 'Rate limit exceeded');
        return;
    }
    // Released on 'close' alone: ws emits it once, after an 'error' as well,
    // and the heartbeat's terminate() ends in it too.
    holdSocket(key);
    ws.on('close', () => releaseSocket(key));

    ws.peerId = crypto.randomUUID();
    ws.isAlive = true;
    ws.pingNonce = null;

    const peer = createWSPeer(ws, key);

    ws.on('pong', (data) => handlePong(ws, data));

    ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }

        // JSON.parse('null') returns null without throwing, so the catch above
        // does not cover it and reading .type raises a TypeError inside a ws
        // 'message' listener, where nothing catches it: a 4-byte frame ends the
        // process. Same guard the Socket.IO signal handler already applies.
        if (!msg || typeof msg !== 'object') return;

        switch (msg.type) {
            case 'join-room':
                // A dispatch, not a field read inside handleJoinRoom: a server
                // that predates request links seats this frame by join order,
                // which is why the host insists on role 'host' in the reply.
                if (msg.hostToken !== undefined) handleHostJoin(peer, msg.roomId, msg.hostToken, undefined, msg.endsIn);
                else handleJoinRoom(peer, msg.roomId);
                break;
            case 'request-join':
                handleRequestJoin(peer, msg.roomId);
                break;
            case 'request-seal':
            case 'request-reopen':
            case 'request-close':
                handleRequestControl(peer, msg.type, msg.roomId);
                break;
            case 'signal':
                handleSignal(peer, msg.signal, msg.target || null);
                break;
            case 'ping':
                answerPing(ws);
                break;
        }
    });

    ws.on('close', () => handleDisconnect(peer));
    ws.on('error', () => handleDisconnect(peer));
});

// Heartbeat: detect and close dead WebSocket connections every 30 seconds.
//
// Each ping carries a fresh 8-byte nonce and only a pong echoing it counts, so
// liveness means "this peer answered the question we just asked". A flag set by
// any pong, or set only while a ping is outstanding, is defeated the same way: a
// peer that sends unsolicited pongs faster than the interval keeps its seat
// forever without ever reading. The nonce is not a secret, it only has to be
// unpredictable to a peer that is not listening. RFC 6455 requires a pong to
// carry the ping's payload, and every shipped Floe client answers through its
// library's default handler (gorilla/websocket for the CLI and the desktop app,
// ws for Node), so honest peers keep their seats unchanged. A reap writes no log
// line and moves no counter, so a deploy check that greps for unhandled errors
// is silent whether or not this fires; only a live probe sees it.
function heartbeatTick(clients) {
    clients.forEach((ws) => {
        if (ws.isAlive === false) { ws.terminate(); return; }
        ws.isAlive = false;
        ws.pingNonce = crypto.randomBytes(8);
        ws.ping(ws.pingNonce);
    });
}

function handlePong(ws, data) {
    if (ws.pingNonce && Buffer.isBuffer(data) && data.equals(ws.pingNonce)) {
        ws.isAlive = true;
        // Spent: a replay of these bytes answers nothing after the next tick.
        ws.pingNonce = null;
    }
}

const heartbeat = setInterval(() => heartbeatTick(wss.clients), HEARTBEAT_MS).unref();

// ---------------------------------------------------------------------------
// Graceful shutdown (SIGTERM from platform, SIGINT from Ctrl-C)
// ---------------------------------------------------------------------------

function shutdown() {
    clearInterval(cleanupInterval);
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
    io.close();
    server.close(() => process.exit(0));
    // Force-exit after 10 s if connections don't drain in time.
    setTimeout(() => process.exit(1), 10_000).unref();
}

// ---------------------------------------------------------------------------
// Entry point — only bind / register OS signals when run directly (not in tests)
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3001;

if (require.main === module) {
    // Mandatory once uncaughtException is handled below, or a bind failure
    // (EADDRINUSE, EACCES) is absorbed by it and the process stays alive
    // listening to nothing. Removed once bound: left attached it also fires for
    // post-listen accept errors (EMFILE, ENFILE), which would make exhausting
    // the descriptor table another way to end the process.
    const failFastOnBindError = (err) => {
        console.error('HTTP server error:', err);
        process.exit(1);
    };
    server.on('error', failFastOnBindError);

    // Log and keep serving. Rooms, codes and the stats total are in memory, so
    // exiting drops every transfer in progress, and a caller who can reach a
    // throw on demand would burn PM2's max_restarts and take the server down for
    // good: the exit IS the attack. No crash budget, for the same reason.
    //
    // A backstop, not a repair. Measured: a throw out of a ws 'message' listener
    // leaves that Receiver stuck mid-write, so ws never emits 'close',
    // handleDisconnect never runs, and the peer leaks from `rooms` and
    // `wss.clients` for the life of the process, poisoning that room id. The
    // heartbeat reaps the descriptor, not the seat. Hence every throw we know of
    // is fixed at its source above rather than left to this, and
    // crashguard.test.js fails on an "Unhandled error" line reaching here.
    //
    // Also catches unhandled rejections, which arrive with origin
    // 'unhandledRejection' (verified on Node 20, 22 and 24, the CI, dev and
    // image versions), so a separate handler for them would be dead code.
    //
    // Inside require.main so `node --test` keeps Node's default behavior.
    process.on('uncaughtException', (err, origin) => {
        console.error(`Unhandled error (${origin}), server still serving:`, err);
    });

    if (PROXY_COUNT_UNSET_LINE) console.warn(PROXY_COUNT_UNSET_LINE);
    if (PROXY_COUNT_INVALID_LINE) console.warn(PROXY_COUNT_INVALID_LINE);
    if (TURN_DOMAIN_INVALID_LINE) console.warn(TURN_DOMAIN_INVALID_LINE);
    for (const line of HALF_SET_LINES) console.warn(line);

    // Invalid ports throw synchronously, before an 'error' event can fire.
    // Handle that throw through the same fail-fast path as other bind errors.
    try {
        server.listen(PORT, () => server.off('error', failFastOnBindError));
    } catch (err) {
        failFastOnBindError(err);
    }
    initStats().catch(() => {}); // seed cachedTotal from Redis on startup
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

// Exported for unit tests — not part of the public API.
module.exports = {
    errorHandler,
    getClientIp,
    isAllowedOrigin,
    rateKey,
    generateCode,
    registerCodeHandler,
    resolveCodeHandler,
    checkRateLimit,
    handleJoinRoom,
    handleSignal,
    handleDisconnect,
    createWSPeer,
    createSocketIOPeer,
    heartbeatTick,
    handlePong,
    answerPing,
    answerSocketIOPing,
    guardSessionBacklog,
    refuseUnusedPackets,
    PONG_FRAME,
    WS_PONGS_IN_FLIGHT_MAX,
    SIO_PING_ACK_QUEUE_MAX,
    WS_SEND_BUFFER_CEILING,
    SIO_SEND_BUFFER_CEILING,
    SIO_SEND_QUEUE_CEILING,
    rooms,
    roomMeta,
    codeToRoom,
    roomToCode,
    codeFailures,
    connectionCounts,
    openSocketsByKey,
    MAX_SOCKETS_PER_IP,
    validateReportBytes,
    statsRateLimits,
    makeRateLimiter,
    codeRateLimits,
    selectMinimalIceUrls,
    server,
    healthHandler,
    policyStore,
    cleanupTick,
    applyPolicyChange,
    handleHostJoin,
    endReservation,
    createsInWindow,
    countRequestRooms,
    requestCreates,
    REQUEST_GRACE_MS,
    REQUEST_CREATES_PER_DAY,
    REQUEST_CREATE_WINDOW_MS,
    MAX_REQUEST_ROOMS,
    REQUEST_CREATE_KEYS_MAX,
    requestRoomIds,
    handleRequestJoin,
    requestJoinAllowed,
    REQUEST_JOINS_PER_MINUTE,
    REQUEST_SEATINGS_PER_MINUTE,
    handleRequestControl,
    REQUEST_MAX_AGE_MS,
    REQUEST_USED_MARKER_MS,
    REQUEST_USED_MAX,
    usedMarkers,
    countUsedMarkers,
    endedLinks,
    liveByKey,
    REQUEST_LIVE_PER_KEY,
    REQUEST_ENDED_MARKER_MS,
    REQUEST_ENDED_MAX,
    SIGNAL_MAX_CHARS,
    SIGNAL_MAX_DEPTH,
};
