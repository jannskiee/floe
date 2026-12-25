# Cell catalog

The cells `audit.mjs run` executes, with the forcer, the oracles and the
timeouts each one carries. Recorded from the code on 2026-08-29 and
re-anchored on 2026-09-12; the rows changed on 2026-10-12 were checked
against main at `2a6e273` (v1.11.0 and desktop-v0.3.0 are the releases
then). A source is a file plus a symbol, never a line,
so re-check the symbol when a string moves. The driver's own
copy of this table is `scripts/lib/matrix.mjs` (`cellPlan`), and the two must
agree: a row here without a plan entry, or the reverse, is a bug.

## Id scheme

```text
<profile>-<path>-<snd>2<rcv>[-<variant>]
profile  S = shipped (api.floe.one + Cloudflare TURN, latest release binaries, floe.one)
         H = head    (floe-run stack on :3001/:3000, HEAD binaries, direct only unless local TURN)
path     DIR = direct expected, no side may observe relay
         REL = relay expected, at least one side must observe relay
surface  W = web browser (Playwright chromium)   C = CLI (Windows)
         D = desktop (Store build or portable)    L = CLI inside WSL2 Ubuntu-22.04 (deep only)
variant  link | bnd8 | sizes | fold | zip | cap3g | thr500 | killsnd | killrcv
         hashbad | hashmal (head profile only, see Forced mismatches)
         req | reqhideip | reqblip | reqcaddy | reqdecline | reqopen | reqauto (see Request-link cells)
```

Examples: `S-DIR-W2C`, `S-REL-C2D`, `H-DIR-C2C-bnd8`, `S-DIR-L2W`, `H-DIR-C2C-hashbad`.

## Forced mismatches (hashbad, hashmal)

Every receiver checks a file's SHA-256 against the bytes it wrote and deletes a
file that does not match. These two variants prove it, by making a sender lie:

| Variant   | What the sender sends                        | How                                                                 | Expected |
| --------- | -------------------------------------------- | ------------------------------------------------------------------- | -------- |
| `hashbad` | the real digest with one hex digit changed   | web sender: `installHashbad` in `scripts/lib/web.mjs`; CLI-shaped sender: `floe-e2ehost send -corrupt-hash` | refusal with `hash-mismatch`, no file and no `.part` left |
| `hashmal` | the real digest upper-cased, which the wire format forbids | `floe-e2ehost send -malformed-hash`                    | the same refusal: a digest that cannot be read cannot vouch for the file |

The corrupt digest never exists in shipped code. It lives in the audit skill and
in `cli/internal/e2ehost`, which no release builds (`go list -deps ./cmd/floe`
never names it), and `cellPlan` exposes it to a runner as `cell.hashLie`, which
is `null` for every other cell.

The ids are `HASH_IDS` in `scripts/lib/matrix.mjs`. They are head profile only,
and they are deliberately outside `DEFAULT_IDS` and `DEEP_IDS`: a run reaches
them through `--cells`, and the runner needs a sender that can lie before they
can pass. `H-DIR-C2D-hashbad` also needs `--desktop wailsdev`.

How a run carries them out:

- The CLI-shaped sender (C in `H-DIR-C2C-*` and `H-DIR-C2W-hashbad`) is never the
  shipped CLI. `prepareHarnessBuild` in `scripts/audit.mjs` builds
  `cli/internal/e2ehost` from the checkout into the run's `--bin-dir` as
  `floe-e2ehost-<sha7>.exe` once per run, only when a planned cell needs it, and
  the sender phase picks the `harness` adapter (`scripts/lib/harness.mjs`). A
  failed build or preflight turns exactly those cells into SKIP `harness-build`;
  there is no fallback. A new exe path wants one discarded warm-up run (firewall).
- The harness prints a link and never a code, so these cells use link input.
- They are head cells only: a shipped run that names one SKIPs it as `head-only`,
  because it would drive production with a sender that lies.
- Route: the harness prints `{"event":"route","path":"direct"|"relay"}` from the
  engine's own `ConnectionType()` (the word only, never an address), so a cell is
  judged by two observers, source `harness-connection-type` beside the receiver's.
  The harness takes no `--no-relay`, so a C2C hash cell is never "direct by
  construction"; its CLI receiver still gets the flag.
- The relay cap's byte guard does not run on these cells: bytes moving before the
  refusal is the point.
- Verdict: the receiver refused (a CLI receiver's `RefusedError` sentence and exit
  1; a browser receiver's own fixed discard copy, awaited on the page rather than
  synthesized from the sender) and kept nothing at all, not even an empty `.part`;
  and when the sender is the harness, the refusal code it read back is
  `hash-mismatch`. A CLI receiver that only saw its sender leave ("connection
  closed before any file arrived") refused nothing and never counts. A browser
  sender can reach "All Files Sent!" before the refusal lands, and that is not
  its answer: the refusal has to show on the page within 15 s of that line
  (`HASH_REFUSAL_AFTER_SENT_MS` in `scripts/lib/web.mjs`) and stay for 8 s
  (`HASH_REFUSAL_HOLD_MS`), not give way to "Transfer complete". The FAIL keys
  are `hash-not-refused`, `hash-refusal-code`, `hash-refusal-missing` and
  `hash-refusal-overwritten`.

## Request-link cells (need request-1)

The Stage 1 cells of spec 09 2.7.2. The ids are `REQUEST_IDS` in
`scripts/lib/matrix.mjs`, and each row below has a `cellPlan` entry (and the
reverse; `matrix.test.mjs` parses this table). Like the hash cells they are
outside `DEFAULT_IDS` and `DEEP_IDS`: a run reaches them through `--cells`.
Every one SKIPs `server-no-request-1` until probe P10 (`GET <server>/health`)
finds `request-1` in the server's `features`; an absent, malformed or
unreachable answer counts as absent. The host is always the desktop (D), so
`--desktop none` drops them all, TA-17's W2W included. On `--desktop
wailsdev` the host is the dev page (DOM verbs); on an exe (store, portable,
a head `wails build`) it is driven through the UIA request verbs (FU-26),
whose pattern calls activate its window (G2-F1), so without `--user-away`
every exe request cell SKIPs `present` (`request-host-away-only` when the
run passed only `--allow-foreground`), and with it the
TA-17 cells with a desktop side are NA `single-instance` (the host holds
the one app instance). A shipped run cannot take wailsdev, so a shipped
request cell runs only on an exe host with the owner away. No UIA Invoke
presses Accept or Decline on an exe, so there a prompted cell (`req`,
`reqhideip`, `reqblip`, `reqcaddy`, `reqdecline`) proves its link and its
prompt and stops as SKIP `request-accept-undrivable`; the cells that
deliver on an exe are the `reqauto` ones, whose link needs no Accept.
`scripts/lib/request.mjs` runs them: each attempt makes its own link into
its own folder, and a failed step is FAIL `request-flow` or
`request-manifest`, never retried. The server makes 20 links per network
address in any 24 hours (`REQUEST_CREATES_PER_DAY` in `server/server.js`),
TA-17's cells spend one each too, and the refusal after that (`limited`) is
SKIP `request-daily-limit` for that cell and for every later request cell
of the run, which then SKIP before their host is launched.

The visitor (W) opens the whole link (`<web>/r/<linkId>#<roomId>.<k>` from
Floe Desktop 1.1 on, `<web>/r/<linkId>#<roomId>` before it) in a fresh Chromium
context, picks the files through the hidden "Choose files" input, clicks
`Send 1 file` (every request cell sends one file; `Send N files` for more)
and reads the page's status card (`lib/visitor.mjs`). The
link comes from the host's `GetRequestLink` on the wailsdev lane
(`PlaywrightDriver.readRequestLink`, checked against the link block's
input) or from the link block's read-only field on an exe
(`UiaDriver.readRequestLink`, its UIA value; the host's `uia.log` sits
under `private/host/` with the captures) and goes to the visitor's
`page.goto` only: `redactRequestLinks`
replaces the room with `<room>` in every message, note, log line and
evidence file, the report applies the same net to audit.md and run.json,
and the host's captures sit under the attempt's `private/host/` folder. The visitor seeds
`localStorage['floe:report-stats']` to `false` and aborts and counts every
`**/api/stats/report` request: attempts must be 0 in every cell. Accept and
Decline are clicked no earlier than 1.2 s after the prompt was first seen
(`REQUEST_ACCEPT_WAIT_MS`; the frontend guard is 1 s), on the wailsdev lane
only: on an exe neither is ever invoked. Relay cells move
4 MiB. `reqblip` refuses any server that is not loopback, as a usage error
before anything is created, and cuts only through the driver's own proxy
(`scripts/lib/blip.mjs`, 127.0.0.1 only).

TA-14 `H-DIR-W2D-reqcaddy` (FU-26) SKIPs `caddy-not-enabled` unless the run
names `--caddy`, and `docker-absent` when Docker is not answering: a local
Docker Caddy (`scripts/lib/caddy.mjs`, `caddy:2`, published on 127.0.0.1
only) fronts the local server, the host's server address points at it, and
the cell reloads it twice. The visitor's page connects straight to the local
server, so the second reload drops only the host's socket and the visitor is
sent `peer-disconnected`, which it must ignore while the channel is open (the
card's INFERRED design put the visitor behind the same Caddy, which would
drop the visitor's own socket instead and never send it the notice). The host
must read Reconnecting within 10 s of the first reload, or the cell is ERROR
`caddy-url` (the host was not behind the proxy, so nothing was proved); a drop
that ends before the second reload lands is ERROR `caddy-reload-missed`. It
passed live against a Docker Caddy on 2026-10-03.

TA-16's visitor is the CLI (C): `floe send <file> --to <link> --server <s>`
through the CLI adapter's own leg (`lib/cli.mjs`, `opts.requestLink`, the
head CLI). The link goes to its argv only and the CLI never prints it back;
the leg is started once the CLI prints `Waiting for them to accept. They
have 9 min to answer.` and is done on its exit. It is head only
(`H-DIR-C2D-req`). The released CLI has had `--to` since v1.11.0
(`cli/cmd/floe/send.go`) and is the visitor of `S-DIR-C2D-reqauto`.
`REQUEST_IDS` carries no `S-DIR-C2D-req` on purpose (`matrix.test.mjs`
asserts its absence): on a built exe it would stop at the prompt that
`S-DIR-W2D-req` already proves, for one of the 20 links a day. Its oracles
are `CLI_VISITOR_ORACLES` in `scripts/lib/matrix.mjs`; the used-up check
needs a second visitor and stays with the web cells.

The id scheme takes one variant token, so TA-12 is `reqhideip` (spec 09
writes `req-hideip`).

| Cell                   | TA        | Snd | Rcv | Path | Forcer         | Input        | Size        | Required oracles |
| ---------------------- | --------- | --- | --- | ---- | -------------- | ------------ | ----------- | ---------------- |
| S-DIR-W2D-req          | TA-10     | W   | D   | DIR  | none           | request-link | 64 MiB      | the prompt shows the visitor's own count and bytes and no relay-over-cap line; on-disk sha256 inside the exclusive drop subfolder, nothing loose beside it; visitor arrived line, its SHA line only when verified equals N; the desktop done heading (`RECEIVED 1 FILE, ...` for these one-file drops) and the check mark's `SHA-256 matched` text; D pill `Direct` and W `direct`; desktop.json proof; visitor stats attempts 0; the link reads used up afterwards. On an exe host, the only host a shipped run has, the cell proves the link and the prompt and then stops as SKIP `request-accept-undrivable` (no UIA Invoke presses Accept there); the wailsdev twin `H-DIR-W2D-req` runs every oracle |
| S-REL-W2D-req          | TA-11     | W   | D   | REL  | W sender       | request-link | 4 MiB       | as TA-10 with W `local=relay` and D pill `Relay` |
| S-REL-W2D-reqhideip    | TA-12     | W   | D   | REL  | D hideIP       | request-link | 4 MiB       | as TA-11 with the relay forced by the host (D pill `Relay`, the visitor unforced); optional. The over 2 GB prompt line is not reachable from a web visitor, which blocks a relayed drop over the cap before its metadata (a spec gap) |
| H-DIR-W2D-reqblip      | TA-13     | W   | D   | DIR  | none           | request-link | 64 MiB      | the host's `/ws` cut 5 s through the blip proxy while the link waits: a visitor in the gap gets the not-connected copy; the desktop shows Reconnecting then Waiting; after the reclaim the visitor's Try again delivers and hashes match; head only, loopback only |
| H-DIR-W2D-reqcaddy     | TA-14     | W   | D   | DIR  | none           | request-link | 64 MiB      | `--caddy` only: a local Docker Caddy fronts the local server with the host behind it; a reload while the link waits: the desktop reads Reconnecting then Waiting (the reclaim) and a visitor then delivers; a second reload while the drop receives: the drop completes on the data channel, the visitor ignores `peer-disconnected`, hashes match; head only, loopback only; SKIP `docker-absent` without Docker |
| H-DIR-W2D-reqdecline   | TA-15     | W   | D   | DIR  | none           | request-link | 1 MiB       | Decline: the visitor reads the declined copy; Keep waiting sends `request-reopen`; a second visitor context delivers and hashes match |
| H-DIR-W2D-reqauto      | TA-10a    | W   | D   | DIR  | none           | request-link | 64 MiB      | Make link with the Auto-accept check on (D-173, D-174, by its label Auto-accept): the header chip reads AUTO-ACCEPT while the link waits; the drop starts with no prompt at any point and nothing clicked on the host; then every TA-10 oracle but the prompt's. On the wailsdev host the link and the result are marked automatic (GetRequestLink). On an exe host (away-only) that record is not on screen: the check is set through TogglePattern and read back, the link block must end in `Accepts automatically`, and the drop must start with no prompt and no answer on record. SKIP `request-no-auto-switch` on a build without the check; FAIL `request-flow` when the link reads `Asks first, low space on <drive>` |
| S-DIR-W2D-reqauto      | TA-10a    | W   | D   | DIR  | none           | request-link | 64 MiB      | as H-DIR-W2D-reqauto on an exe host, against production: the one delivery a built exe can prove, since nothing has to press Accept |
| S-DIR-C2D-reqauto      | TA-10a    | C   | D   | DIR  | none           | request-link | 64 MiB      | as S-DIR-W2D-reqauto with the released CLI as the visitor (`floe send <file> --to <link>`): the CLI exits 0 with its arrived line, and prints its SHA line only when verified equals N; FLOE_NO_STATS=1 on the CLI; no used-up check, which needs a second visitor |
| S-DIR-W2W-reqopen      | TA-17     | W   | W   | DIR  | none           | link         | 12 MiB      | the S-DIR-W2W oracles with a link open on the desktop; the link still waits afterwards |
| S-DIR-C2W-reqopen      | TA-17     | C   | W   | DIR  | none           | link         | 12 MiB      | as S-DIR-C2W, link open |
| S-DIR-W2C-reqopen      | TA-17     | W   | C   | DIR  | none           | link         | 12 MiB      | as S-DIR-W2C, link open |
| S-REL-W2C-reqopen      | TA-17     | W   | C   | REL  | W sender       | link         | 4 MiB       | as S-REL-W2C, link open |
| S-DIR-D2C-reqopen      | TA-17     | D   | C   | DIR  | none           | code         | 64 MiB      | as S-DIR-D2C, link open (the Send lane beside an open link) |
| S-DIR-C2D-reqopen      | TA-17     | C   | D   | DIR  | none           | code         | 64 MiB      | as S-DIR-C2D, link open (code Receive and the early-race fix beside an open link) |
| H-DIR-W2D-req          | TA-10 (H) | W   | D   | DIR  | none           | request-link | 64 MiB      | as TA-10 on the local stack |
| H-REL-W2D-req          | TA-11 (H) | W   | D   | REL  | W sender       | request-link | 4 MiB       | as TA-11; SKIP `local-stun-only` without the local coturn (floe-run `--local-turn`) |
| H-DIR-W2W-reqopen      | TA-17 (H) | W   | W   | DIR  | none           | link         | 12 MiB      | as S-DIR-W2W-reqopen on the local stack |
| H-DIR-C2W-reqopen      | TA-17 (H) | C   | W   | DIR  | none           | link         | 12 MiB      | as S-DIR-C2W-reqopen |
| H-DIR-W2C-reqopen      | TA-17 (H) | W   | C   | DIR  | none           | link         | 12 MiB      | as S-DIR-W2C-reqopen |
| H-REL-W2C-reqopen      | TA-17 (H) | W   | C   | REL  | W sender       | link         | 4 MiB       | as S-REL-W2C-reqopen |
| H-DIR-D2C-reqopen      | TA-17 (H) | D   | C   | DIR  | none           | code         | 64 MiB      | as S-DIR-D2C-reqopen |
| H-DIR-C2D-reqopen      | TA-17 (H) | C   | D   | DIR  | none           | code         | 64 MiB      | as S-DIR-C2D-reqopen |
| H-DIR-C2D-req          | TA-16 (H) | C   | D   | DIR  | none           | request-link | 64 MiB      | the CLI visitor, `floe send <file> --to <link>`: the prompt shows its count and bytes and no relay-over-cap line; the CLI exits 0; on-disk sha256 inside the exclusive drop subfolder, nothing loose beside it; its arrived line (TL-03), its SHA line only when verified equals N; the desktop done heading (`RECEIVED 1 FILE, ...` for these one-file drops) and the check mark's `SHA-256 matched` text; D pill and the CLI's `Connected (direct)`; desktop.json proof; FLOE_NO_STATS=1 on the CLI and a local /api/stats delta of 0; head only (the released CLI is the visitor of `S-DIR-C2D-reqauto`; a prompted shipped twin is left out on purpose) |

The host verbs on the wailsdev lane (`scripts/lib/desktop.mjs`
`PlaywrightDriver`), each by its frozen accessible name from
`desktop/frontend/src/requestCopy.ts` (the approved copy table those strings
were frozen from is kept outside this repository;
`desktop/frontend/src/approvedCopy.test.ts` byte-matches them against it when
`FLOE_APPROVED_COPY` names the file):

| Verb              | Clicks                                                  | Reads back                               |
| ----------------- | ------------------------------------------------------- | ---------------------------------------- |
| awaitRequestTab   | `Receive` once, only when the REQUEST LINK choice is not showing | `Request link` (`Request link, beta` on a build before desktop-v1.0.0) shows within 10 s (H7: always there, no Settings switch) |
| makeRequestLink   | `Receive`, `Request link` (or `Request link, beta`), `Make another link` (from the ended view), the Save to field (the run's own folder, required), the Link ends option by its label for any key but the default 24h (`In 30 minutes`, `In 1 hour`, `In 8 hours`, `In 3 days`, `In 7 days`; every cell makes 24h), `Make link` | the field's value, `Copy link` shows (waiting) or the lane's error code, the link's folder in `GetRequestLink` |
| readRequestLink   | nothing                                                 | `GetRequestLink` link, matched to the link block's input |
| acceptRequest     | `Accept`, at least 1200 ms after the prompt was seen    | `Accept` gone (the prompt left)          |
| declineRequest    | `Decline`, at least 1200 ms after the prompt was seen   | `Keep waiting` shows (declined)          |
| keepWaiting       | `Keep waiting` (only from the declined view), at least 1200 ms after it was seen | `Copy link` shows again (waiting)        |
| closeRequestLink  | `Close link`                                            | `Make another link` shows (ended)        |
| readRequestResult | nothing                                                 | the done heading `RECEIVED N FILES, ...` and whether the check mark's `SHA-256 matched` text shows |
| dismissRequestResult | `Make another link` (DN2 Dismiss is cut, D-169)    | `Make another link` gone (the lane back to Ready) |
| cancelRequestDrop | `Cancel drop` (teardown of a drop still receiving)     | `Cancel drop` gone                       |
| setAddresses      | nothing (the app's own `SetSettings`, TA-13 and TA-14)  | `GetSettings` server and web             |

On an exe the same verbs are `UiaDriver`'s, read from one UIA snapshot
(`requestStateFromItems`) and driven with Invoke, SetValue and Toggle, with
four differences. `acceptRequest` and `declineRequest` wait for the prompt
and then stop as SKIP `request-accept-undrivable` without an Invoke.
`makeRequestLink` with Auto-accept sets the form's check through
TogglePattern (`RE.autoAcceptCheck`), reads it back, and requires the link
block to end in `Accepts automatically` (`RE.scopeAuto`); a link that reads
`Asks first, low space on <drive>` is FAIL `request-flow`.
`readRequestResult` has only the done view, so the result's automatic mark
is not read. And on the Store build `restoreRequestSaveDir` puts the Save
to field back to what it read before the cell (`request.saveTo` in
`attempt.json`).

The runner no longer touches Settings for the request link: H7 (D-160) removed
the Settings > Beta > `Request links` switch, the REQUEST LINK tab is always
on Receive, and `awaitRequestTab` waits for it. A server without request-1
(the kill switch) leaves the tab in place and ends Make link in E1. Only
Hide my IP is still flipped through a Settings click, and only on the wailsdev
lane, for the relay cells the desktop forces. An exe, TA-12's host included,
launches with `hideIP:true` in its `desktop.json`.

## What each surface can do

| Surface    | Relay forcer                                                                                                                           | Route oracle                                                                                                                                                                                                                                                                                                                                                                                                       | Completion                                                                    | Stats opt-out proof                                                                                                                                                                  | Source                                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| W sender   | init script wrapping `window.RTCPeerConnection` with `iceTransportPolicy:'relay'` (verified by probe P3 on the shipped profile; a run reuses a probe less than 24 h old) | `getStats()` nominated `candidate-pair` sampled while live; window event `floe-connection-status` (`direct`, `relay`, `connected`, `offline`); pill textContent `Direct`, `Relay`, `Ready`, `Offline`                                                                                                                                                                                                              | `All Files Sent!`                                                             | senders never report                                                                                                                                                                 | `client/components/P2PTransfer.tsx` (the `floe-connection-status` effect, and `onAllSent`); `client/components/ConnectionStatusBadge.tsx`; `client/hooks/useConnectionType.ts` `useConnectionType` |
| W receiver | same init script                                                                                                                       | same                                                                                                                                                                                                                                                                                                                                                                                                               | `N file received` or `N files received`; one `a[download]` blob href per file | `localStorage['floe:report-stats']` seeded to the literal string `false` before load; `ctx.route('**/api/stats/report', abort)` counting attempts; `floe:bytes-reported` never fires | `client/components/ReceiverPanel.tsx` (the completion line); `client/hooks/useTransferAnalytics.ts` `readInitialReportStats` and `reportBytes`; `client/e2e/docs-screenshots.mjs` `guardStats`      |
| C sender   | `--relay-only`, detected at runtime when `floe send --help` lists it (every release since v1.10.6 does; `--no-relay` is the opposite)   | `  Connected (direct)` or `  Connected (relay)` on every connect (every release since v1.10.6, #362; an older CLI prints the bare `  Connected` and no route); the refusal `transfer blocked: relay connections are capped at 2 GB (selected ` on a payload over 2 GiB; optional `PION_LOG_TRACE=ice` stderr line `Set selected candidate pair:` containing the word `relay` (relay legs only, `--pion-trace`) | summary box row `Sent`, exit 0                                                | senders never report                                                                                                                                                                 | `cli/cmd/floe/main.go` (the `--no-relay` / `--relay-only` flags; the route line from `connectedLine`); `cli/cmd/floe/send.go` and `receive.go` (the two `peer.New` call sites); `cli/engine/transfer/relay.go` `ErrRelayOverLimit` and `checkRelayGate`               |
| C receiver | none                                                                                                                                   | as above                                                                                                                                                                                                                                                                                                                                                                                                           | summary rows `Received`, `Time`, `Saved to`, exit 0                           | argv `--no-report` and env `FLOE_NO_STATS=1` recorded (either suffices at `cli/cmd/floe/receive.go` `runReceive` (the `statsURL` gate))                                                                                         | `cli/engine/transfer/receiver.go` `ReceiveFilesWithOptions` (the summary rows); `cli/cmd/floe/receive.go` (the `--no-report` flag and the `statsURL` gate in `runReceive`)                                                                       |
| D sender   | `hideIP:true` in `desktop.json` before launch (read once at launch)                                                                    | pill text `Active` then `Direct` or `Relay` (the text, not the dot: while the route is unknown the dot is amber whenever hideIP is on); Wails event `send:route` on the wailsdev lane                                                                                                                                                                                                                              | `Sent 1 item` or `Sent N items`                                               | senders never report                                                                                                                                                                 | `desktop/frontend/src/App.tsx` (`relayTone`, the status badge, the send-done row); `desktop/transfer.go` `relayOpts` and the `send:route` emit in `runSend`                                                            |
| D receiver | `hideIP:true`                                                                                                                          | pill text; `recv:route` on the wailsdev lane                                                                                                                                                                                                                                                                                                                                                                       | `Saved to <dir>`                                                              | `desktop.json` holds `reportStats:false` and `migrated:true`, hashed before launch, restored byte-identical after                                                                    | `desktop/frontend/src/App.tsx` (the `GetSettings` effect and the receive-done row); `desktop/transfer.go` `receiveByCode` (the `recv:route` emit and the `statsURL` gate)                                                             |
| L sender   | none                                                                                                                                   | as C                                                                                                                                                                                                                                                                                                                                                                                                               | as C                                                                          | n/a                                                                                                                                                                                  | `scripts/lib/wsl.mjs` `buildWslInvocation` and `WslLeg`                                                                                   |

Which side's evidence counts. Both classifiers OR over the pair
(`cli/engine/peer/connection.go` `ConnectionType`, through `transfer.SelectedPath`, and
`client/lib/relay.ts` `isRelayPair`), so one relay-only side relays the pair.

| Pair        | REL forcer     | REL evidence required                                                                   | DIR evidence required                                                                                           |
| ----------- | -------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| W2W         | sender context | both W; the forced side must show `local=relay`                                         | both W read `direct`                                                                                            |
| W2C         | W              | W                                                                                       | W reads `direct`                                                                                                |
| W2D         | W              | W `local=relay`; the D pill must not disagree                                           | W and D read `direct`                                                                                           |
| C2W         | W (receiver)   | W                                                                                       | W reads `direct`                                                                                                |
| C2C         | C sender (`--relay-only`) | the CLI route lines read `relay` and agree; NA `no-cli-relay-forcer` when `floe send --help` does not list the flag | direct by construction: L2C both legs `--no-relay`; L2W and L2D as W2\* and D2\* (the W or D side reads direct) |
| C2D         | D (hideIP)     | D pill                                                                                  | D reads `direct`                                                                                                |
| D2W         | W (receiver)   | W `local=relay`; the D pill must not disagree                                           | both read `direct`                                                                                              |
| D2C         | D (hideIP)     | D pill                                                                                  | D reads `direct`                                                                                                |
| D2D         | n/a            | NA: single instance (`one.floe.desktop` mutex; a second launch forwards argv and exits) | NA                                                                                                              |
| L2\* (deep) | none           | not offered                                                                             | L2C both legs `--no-relay`; L2W and L2D as W2\* and D2\*                                                        |

`--no-relay` is passed only where both legs are CLIs (C2C, L2C): everywhere a
peer has a route oracle, the shipped default ICE path is what gets tested.

## Default matrix, shipped profile (18 rows: 16 executable, 2 NA)

Fixtures: `fixture-<size>.bin` of random bytes, sha256 recorded at creation.
DIR cells move 12 MiB (the e2e size), except the four with a desktop side
(W2D, C2D, D2W, D2C), which move 64 MiB: at loopback speed a 12 MiB transfer
is busy for about 0.4 s (measured 2026-08-28, avg 29 MB/s), too short for
the pill, which shows `Direct` or `Relay` only while busy, and for the
completion oracle. REL cells move 4 MiB (relay egress is metered; measured
relay throughput 1.5 to 2.6 MB/s). Receiver input is `code`
when both sides are C or D and `link` whenever W is on either side (the
browser has no code UI, `client/lib/roomLink.ts` `getRoomFromUrl` and `ROOM_ID_REGEX`). The
`link`, `bnd8`, `fold` and `zip` variants use link input even on all-CLI
pairs.

| Cell      | Snd | Rcv | Path | Forcer            | Input | Size   | Required oracles                                                                                                             |
| --------- | --- | --- | ---- | ----------------- | ----- | ------ | ---------------------------------------------------------------------------------------------------------------------------- |
| S-DIR-W2W | W   | W   | DIR  | none              | link  | 12 MiB | blob sha256; `All Files Sent!`; `1 file received`; both W `direct`; stats attempts 0, no `floe:bytes-reported`, seed `false` |
| S-DIR-W2C | W   | C   | DIR  | none              | link  | 12 MiB | on-disk sha256; `All Files Sent!`; C exit 0 with `Received` and `Saved to`; W `direct`; C argv+env proof                     |
| S-DIR-W2D | W   | D   | DIR  | none              | link  | 64 MiB | on-disk sha256; `All Files Sent!`; D `Saved to`; W `direct` and D pill `Direct`; desktop.json proof                          |
| S-DIR-C2W | C   | W   | DIR  | none              | link  | 12 MiB | blob sha256; C `Sent` exit 0; W `1 file received`; W `direct`; W stats proof                                                 |
| S-DIR-C2C | C   | C   | DIR  | both `--no-relay` | code  | 12 MiB | on-disk sha256; both exit 0; `Sent` and `Received`; route `direct [C,C; --no-relay both]`; C receiver proof                  |
| S-DIR-C2D | C   | D   | DIR  | none              | code  | 64 MiB | on-disk sha256; C `Sent` exit 0; D `Saved to`; D pill `Direct`; desktop.json proof                                           |
| S-DIR-D2W | D   | W   | DIR  | none              | link  | 64 MiB | blob sha256; D `Sent 1 item`; W `1 file received`; D pill and W `direct`; W stats proof                                      |
| S-DIR-D2C | D   | C   | DIR  | none              | code  | 64 MiB | on-disk sha256; D `Sent 1 item`; C exit 0; D pill `Direct`; C proof                                                          |
| S-DIR-D2D | D   | D   | DIR  | n/a               | n/a   | n/a    | NA `single-instance`                                                                                                         |
| S-REL-W2W | W   | W   | REL  | sender context    | link  | 4 MiB  | blob sha256; completion both; sender W `local=relay`; receiver W `relay`; stats proof                                        |
| S-REL-W2C | W   | C   | REL  | W sender          | link  | 4 MiB  | on-disk sha256; W `local=relay`; C exit 0; C proof                                                                           |
| S-REL-W2D | W   | D   | REL  | W sender          | link  | 4 MiB  | on-disk sha256; W `local=relay`; D pill `Relay`; D `Saved to`; desktop.json proof                                            |
| S-REL-C2W | C   | W   | REL  | W receiver        | link  | 4 MiB  | blob sha256; C `Sent` exit 0; W `local=relay`; W stats proof                                                                 |
| S-REL-C2C | C   | C   | REL  | C sender `--relay-only` | code  | 4 MiB  | on-disk sha256; both exit 0; the CLI route lines read `Connected (relay)`; C receiver proof; NA `no-cli-relay-forcer` with a CLI whose `floe send --help` does not list the flag (older than v1.10.6), which leaves 15 executable and 3 NA |
| S-REL-C2D | C   | D   | REL  | D hideIP          | code  | 4 MiB  | on-disk sha256; D pill `Relay`; D `Saved to`; C exit 0; desktop.json proof with `hideIP:true`                                |
| S-REL-D2W | D   | W   | REL  | W receiver        | link  | 4 MiB  | blob sha256; D `Sent 1 item`; W `local=relay`; D pill `Relay`; W stats proof                                                 |
| S-REL-D2C | D   | C   | REL  | D hideIP          | code  | 4 MiB  | on-disk sha256; D pill `Relay`; C exit 0; C proof                                                                            |
| S-REL-D2D | D   | D   | REL  | n/a               | n/a   | n/a    | NA `single-instance`                                                                                                         |

The route oracles in this column are the sides expected to answer. The
report's Route column names the observed path and the sides that observed
it (`direct [W]`, `relay [W local,D]`, `direct [C,C; --no-relay both]`; a pair
of CLIs older than v1.10.6, which print no route, reads
`direct [--no-relay both]`). A DIR
cell where no side observed the path (the desktop pill never showed
`Direct`, the browser sampled nothing) still passes when every other oracle
is met, with the Note `route-unproven (no route oracle answered)`, because
the shipped product offers no stronger direct-path proof; a REL cell with no
relay evidence never passes (`route-unproven` or `forcer-ineffective`).

Desktop precondition for every D cell on an exe lane, before anything else:
the run passed `--user-away` or `--allow-foreground`. With neither, the
desktop probes do not run and every cell with a desktop side (D as sender or
receiver, and every request cell) is SKIP `present` in the plan, before any
launch, because each UIA pattern call brings the Floe window to the
foreground (`foregroundRefused` in `scripts/lib/matrix.mjs`). The wailsdev
lane is not gated.

Then, for every D cell on the shipped profile: the `probe`
result. When `ValuePattern.SetValue` on `placeholder="amber-otter-cloud"`
followed by Invoke `Receive` yields `Enter a code or link` (`Please enter a code or link.` on a release before desktop-v0.3.0)
(`desktop/frontend/src/App.tsx` `receive`), every D-receiver cell is SKIP
`uia-setvalue`; when the save-dir field cannot be set either, they are SKIP
`desktop-savedir` (the app must never write into the real Downloads folder).
D-sender cells need only argv staging plus one Invoke on `Send 1 item`, so
they survive a negative SetValue probe.

## `--quick` (6 cells, shipped)

```text
S-DIR-W2W   floe.one to floe.one, the most common real pairing
S-DIR-C2W   CLI sends, browser receives
S-DIR-W2C   browser sends, CLI receives
S-REL-W2C   browser relay-forced sender, CLI receiver (proves Cloudflare TURN)
S-DIR-D2C   desktop sends (argv staging + one Invoke), CLI receives
S-DIR-C2D   CLI sends, desktop receives (the cell shape that shipped the early race twice)
```

The two desktop cells move 64 MiB (the desktop-side DIR size above), the three
other DIR cells 12 MiB, and `S-REL-W2C` 4 MiB.

A negative P1 probe gives 5 PASS + 1 SKIP `uia-setvalue` and exit 5, which is
the honest answer. So is 4 PASS + 2 SKIP `present` and exit 5 for a quick
run on an exe lane with neither `--user-away` nor `--allow-foreground`: the
two desktop cells were never launched.

## `--deep` additions (17 cells, shipped)

| Cell              | Snd | Rcv | Path | What it proves                                                   | Fixture                                                         | Expected                                                                                                                                    |
| ----------------- | --- | --- | ---- | ---------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| S-DIR-C2C-bnd8    | C   | C   | DIR  | framing at chunk boundaries                                      | 8 files: 0, 512, 16383, 16384, 16385, 262143, 262144, 262145 B  | 8 sha256 matches; the `Received` row reads `8 files (...)`                                                                                                      |
| S-DIR-W2C-bnd8    | W   | C   | DIR  | browser sender chunking at the same boundaries                   | same 8                                                          | same; `Create secure link (8 files)`                                                                                                        |
| S-DIR-C2C-sizes   | C   | C   | DIR  | the size ladder, tiny to large, on the Go engine at both ends    | 6 files in one batch: 1 B, 1 KiB, 64 KiB, 1 MiB, 10 MiB, 100 MiB (about 111 MiB) | 6 sha256 matches on disk; both exit 0; code input, both `--no-relay` |
| S-DIR-W2C-sizes   | W   | C   | DIR  | the same ladder from the browser sender, which reads every file through the File API | same 6 | as above, with link input |
| S-DIR-C2D-sizes   | C   | D   | DIR  | the same ladder into the desktop, the only cell that hands it more than one file | same 6 | `Saved to <dir>`, then 6 sha256 matches on disk; code input |
| S-DIR-C2C-fold    | C   | C   | DIR  | folder structure preserved                                       | `send-root/a.txt` 1 KiB, `b.bin` 262157 B, `nested/c.bin` 1 MiB | files at `<out>/send-root/<rel>`, 3 hashes; empty dirs are never recreated                                                                  |
| S-DIR-C2W-zip     | C   | W   | DIR  | browser ZIP path                                                 | same folder                                                     | `Download ZIP` captured with `page.waitForEvent('download')`, 3 entries hashed with the zip reader                                          |
| S-REL-C2W-cap3g   | C   | W   | REL  | the relay cap refuses before any byte moves                      | 3 GiB sparse                                                    | C stderr starts `Error: transfer blocked: relay connections are capped at 2 GB (selected `, exit 1; W shows no `a[download]`; never retried |
| S-DIR-C2C-thr500  | C   | C   | DIR  | throughput baseline                                              | 500 MiB                                                         | integrity; MB/s from the `Time` row; WARN note below 10 MB/s                                                                                |
| S-DIR-C2C-killsnd | C   | C   | DIR  | a killed sender leaves no `.part`                                | 200 MiB                                                         | sender killed at 50 MiB; receiver exit 1; no `.part`, no final file                                                                         |
| S-DIR-C2C-killrcv | C   | C   | DIR  | a killed receiver leaves one `.part`; the retry never overwrites | 200 MiB                                                         | one `.part`; the second attempt into the same dir lands `name (1).bin`                                                                      |
| S-DIR-C2C-link    | C   | C   | DIR  | link input on the CLI receiver                                   | 12 MiB                                                          | as C2C                                                                                                                                      |
| S-DIR-C2D-link    | C   | D   | DIR  | link input on the desktop receiver                               | 12 MiB                                                          | as C2D                                                                                                                                      |
| S-DIR-D2C-link    | D   | C   | DIR  | the link read from the desktop share panel                       | 12 MiB                                                          | as D2C                                                                                                                                      |
| S-DIR-L2C         | L   | C   | DIR  | a non-loopback direct path                                       | 12 MiB                                                          | as C2C; SKIP `wsl-sideload` when the Linux CLI cannot be side-loaded                                                                        |
| S-DIR-L2W         | L   | W   | DIR  | non-loopback, browser receiver                                   | 12 MiB                                                          | W `direct`                                                                                                                                  |
| S-DIR-L2D         | L   | D   | DIR  | non-loopback, desktop receiver                                   | 64 MiB (the desktop-side DIR size)                              | D pill `Direct`                                                                                                                             |

## Head profile deltas

Same ids with `H-`. Infra is `floe-run start --client --request-links`, with
`--relaxed` when the run has it (server `http://localhost:3001`, web
`http://localhost:3000`; under `--relaxed` the server's limits and the pacing
ledger's are raised, and the ledger still counts). A stack that is already up is reused as it was
started, so one without `--request-links` serves no `request-1`. Binaries: CLI from `go build` with
`-X main.version=head-<sha7>`; desktop through `--desktop wailsdev` (the real
app served at `http://localhost:34115`, driven by Playwright, route from the
Wails events) or a `wails build` exe driven by UIA with `APPDATA` redirected.
REL cells are SKIP `local-stun-only` unless the local
`/api/turn-credentials` carries a `turn:` or `turns:` URL (the scheme probe
never prints the body; today the local server answers STUN only). Stats:
receivers opt out and the local `/api/stats` must read 0 before and after
every receive; any other value is a run-level FAIL `stats-delta`. The web row
records `local HEAD <sha>`.

## Per-phase timeouts

| Phase                         | DIR                         | REL                        | Why                                                                                                                          |
| ----------------------------- | --------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| link or code visible          | C 30 s, W 20 s, D 30 s      | same                       | the e2e waits 10 s for the `code` element and 60 s for the CLI link; the desktop needs launch time                           |
| peer connected                | 45 s (D 60 s)               | 60 s (D 75 s)              | CLI `signalWaitTimeout` 30 s + `connectTimeout` 30 s (`cli/engine/peer/connection.go` `signalWaitTimeout` + `connectTimeout`); a TURN allocation adds seconds |
| first bytes after connect     | 30 s                        | 30 s                       | the receiver's own idle timeout is 30 s (`receiver.go` `receiveIdleTimeout`); the product error arrives first and becomes the signature        |
| complete                      | `max(60 s, size / 10 MB/s)` | `max(90 s, size / 1 MB/s)` | measured 38 MB/s on the 500 MiB loopback cell, 1.5 to 2.6 MB/s relayed; a cell that must refuse (the relay cap and the forced mismatches) gets 30 s, and no cell more than 20 min                                                       |
| process exit after completion | 15 s                        | 15 s                       | receiver 5 s grace (`receiver.go` `ReceiveFilesWithOptions` (the teardown grace)) plus the summary                                                                  |
| route (after connect)         | 15 s                        | 15 s                       | a side with no oracle runs the budget out; both sides wait in parallel                                                       |
| verify, teardown              | `max(120 s, size / 50 MB/s)`, then 30 s (60 s with a desktop side) | same | hashing the outputs, then stopping both legs (a desktop stop can take 41 s before its config restore); outside the cell hard cap |
| cell hard cap                 | link + join + connect + route + first bytes + complete + exit + 10 s | same | join is the receiver's own link time plus 10 s; verify and teardown run outside it; a request link cell adds its Accept wait and its flow's extras, and a request cell whose teardown is raised to 60 s (TA-17's quick cells, which have no Accept wait) adds the difference (`scripts/lib/matrix.mjs` `phaseTimeouts`, `cellPlan`) |

## Expected strings (quote exactly)

| Surface and role | Phase         | String or selector                                                                                                                                                                                                                        | Source                                                      |
| ---------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| C sender         | link          | stdout box rows `Code` and `Link`; regex `/https?:\/\/\S*[#&]room=[^\s]+/`                                                                                                                                                                  | `cli/cmd/floe/send.go` `runSend` (the `PrintBox` rows); `client/e2e/helpers.ts` `spawnSend` |
| C sender         | wait, connect | `  Waiting for peer...`, `  Connecting...`, `  Connected (direct)` or `  Connected (relay)` (the bare `  Connected` when the route cannot be read, and from a CLI older than v1.10.6)                                                  | `cli/cmd/floe/send.go` `runSend`; `cli/cmd/floe/main.go` `connectedLine` |
| C sender         | done          | box rows `Sent` (`<n> files (<size>)`), `Verified   SHA-256 matched` (v1.11.0 on, only when the receiver reported every file matched) and `Time`; exit 0                                                                                                                                                                                 | `cli/engine/transfer/sender.go` `SendFilesWithOptions` (the summary rows)                     |
| C receiver       | connect       | `  Connecting to sender...`, `  Connected (direct)` or `  Connected (relay)` (the bare `  Connected` as for the sender), optional `  Peer version: <ver>`                                                                                | `cli/cmd/floe/receive.go` `runReceive`; `cli/engine/transfer/receiver.go` `ReceiveFilesWithOptions`                        |
| C receiver       | done          | rows `Received`, `Verified   SHA-256 matched` (v1.11.0 on, only when every file matched), `Time`, `Saved to <abs dir>`; optional `  Saved as <name>`; exit 0                                                                                                                                                       | `cli/engine/transfer/receiver.go` `ReceiveFilesWithOptions` (the summary rows)                                   |
| C any            | error         | stderr `Error: <msg>`, exit 1; an outcome (a failed link key check, an incomplete link, a link for another server, a request link given to `floe receive`, a link typed as a path or a command) prints its sentence alone after two spaces, with no `Error: `, exit 1; Ctrl+C prints `  Canceled.` and exits 130 (`floe send --to` prints `  Canceled. Nothing was sent.` before anything has gone)                                                                                                                                                                  | `cli/cmd/floe/main.go` `execute`; `cli/cmd/floe/interrupt.go` `interruptLine`                            |
| W sender         | link          | `code` element containing `#room=` or `&room=`; button `/create secure link/i`                                                                                                                                                                        | `client/e2e/helpers.ts` `browserSenderSetup`                              |
| W sender         | status        | `Waiting for peer`, `Peer joined. Starting transfer`, `All Files Sent!`                                                                                                                                                                   | `client/components/P2PTransfer.tsx` (the `setStatus` calls)                               |
| W receiver       | joined        | `Secure room joined`, `Waiting for the sender to start`, or `The sender is not connected` on a link nobody holds                                                                                                                                                                                 | `client/components/ReceiverPanel.tsx` (the handshake checklist)                                 |
| W receiver       | live          | `Receiving file N of M`; `a[download]` per file                                                                                                                                                                                           | `client/components/P2PTransfer.tsx` `createReceiver` `onFileStart`; `client/components/ReceivedFilesList.tsx`        |
| W receiver       | done          | `N file received` or `N files received`; `Download All` and `Download ZIP` when more than one file                                                                                                                                        | `client/components/ReceiverPanel.tsx` (the completion line and the download buttons)                       |
| W receiver       | short         | `Received N of M files. The transfer ended before the rest arrived.` (FAIL `receive-short` at once); `Received N of M files.` followed by `Waiting for the next file` (through 2a6e273) or `Waiting for the rest` (later main) is the same key only in the last 2 s of the done budget | `client/lib/receiveSummary.ts` `receiveSummary` |
| W receiver       | no sender     | `The sender is not connected`, held for 20 s without a break, is FAIL `sender-absent`; the page can clear it by itself | `client/components/ReceiverPanel.tsx` (the handshake checklist); `client/lib/roomSeat.ts` `seatStep` |
| W sender         | rejoin        | `Link stopped working` (FAIL `rejoin-failed` at once); `Reconnecting to your link` (the same key only in the last 2 s of a connect or done budget) | `client/lib/rejoinRetry.ts` `REJOIN_FAILED_STATUS`, `REJOINING_STATUS` |
| W either         | verified      | `SHA-256 matched`, its own screen-reader-only line under the completion line, which the card's innerText still yields; on screen the green circle-check `[data-mark="verified"]` stands for it, and a finish without it draws the gray `[data-mark="plain"]` (a sender gets it after `All Files Sent!`); evidence only, never judged | `client/lib/verifiedLine.ts` `VERIFIED_LINE`; `client/components/ReceiverPanel.tsx`, `ShareLinkPanel.tsx` |
| W pill           | route         | `Direct`, `Relay`, `Ready`, `Offline` (textContent; rendered uppercase by CSS)                                                                                                                                                            | `client/components/ConnectionStatusBadge.tsx`                           |
| W error          | banners       | `Link Invalid` heading; `Too many refreshes. Reconnecting`; `Connection failed. This link was made with Network relay fallback off. Reload the page, add the files again, leave it on, and share the new link.`; `Transfer blocked. Relay limit exceeded.`; `Peer disconnected. Waiting for reconnection` | `client/components/P2PTransfer.tsx` (the `setError` calls and the error banner); the `Too many refreshes` line is `REFUSAL_BANNER` in `client/lib/refusalBanner.ts` |
| D sender         | staged        | button name `Send 1 item` or `Send N items`                                                                                                                                                                                               | `desktop/frontend/src/App.tsx` (the primary send button)                                         |
| D sender         | live          | status `Waiting for the receiver...`, `Peer connected. Sending...` (calm copy: `Waiting for the receiver`, `Sending...`); pill `Active` then `Direct` or `Relay`                                                                                                                                | `desktop/frontend/src/App.tsx` (the `send:status` handler); `desktop/transfer.go` `runSend`                        |
| D sender         | done          | `Sent 1 item` or `Sent N items`                                                                                                                                                                                                           | `desktop/frontend/src/App.tsx` (the send-done row)                                              |
| D receiver       | input         | `input[placeholder="amber-otter-cloud"]`; `input[placeholder="Downloads (default)"]` scoped to the receive view (the placeholder repeats in Settings); button `Receive`                                                                   | `desktop/frontend/src/App.tsx` (the receive view)                               |
| D receiver       | live          | `Connecting... keep this window open.` (calm copy: `Connecting...`); `Incoming: <name> · <size>`                                                                                                                                                                       | `desktop/frontend/src/App.tsx` `receive`; `desktop/frontend/src/incoming.ts` `formatIncoming`                         |
| D receiver       | done          | `Saved to <dir>`                                                                                                                                                                                                                          | `desktop/frontend/src/App.tsx` (the receive-done row)                                              |
| D any            | error         | status starting `Error: ` (`friendlyError`), for example `Error: The sender never started sending` (before desktop-v0.3.0: `Error: Connected, but the sender never started sending. Ask them to try again.`)                                                                                                 | `desktop/frontend/src/errors.ts` `PASSTHROUGH` and `RULES`                      |
| D                | close guard   | dialog heading id `floe-close-title`, buttons `Keep open` and `Close` (`Keep going` and `Close anyway` before desktop-v0.3.0); nothing in the audit clicks either | `desktop/frontend/src/App.tsx` (the close-guard dialog); `desktop/frontend/src/requestCopy.ts` `KEEP_FLOE_OPEN`, `CLOSE_FLOE` |
| D                | about         | Settings row `Transfer protocol` with value `Version <n>` (`...` while pending)                                                                                                                                                           | `desktop/frontend/src/App.tsx` (the About section)                                         |
| D any            | UIA names     | Name properties carry the rendered case: tabs `SEND`, `RECEIVE`; pill `READY`, `ACTIVE`, `DIRECT`, `RELAY`; the `Receive` button is the last IgnoreCase match (the `RECEIVE` tab is the first)                                            | probe record 2026-08-29                                     |
