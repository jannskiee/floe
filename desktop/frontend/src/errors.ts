// friendlyError turns a raw engine/backend error into StatusLine text. It
// lives outside App.tsx so it can be tested without a DOM or the Wails
// runtime bindings.
//
// The returned string always starts with 'Error: ': StatusLine keys its red
// styling and icon off that prefix, so the prefix is part of the contract.
// Known patterns map to a sentence a person can act on, in the register of
// serverprobe.go's describeDialError; anything unknown passes through
// unchanged so a novel failure still reaches a bug report intact (only a
// closing period is trimmed: no line in the app ends in one, D-167). Substring
// matching, first match wins, because the backend wraps errors ("transfer
// failed: error sending x: ...").

// Messages that are already hand-written for humans (and may carry an
// actionable hint, like the relay cap's Hide my IP note) pass through as-is.
export const PASSTHROUGH = [
    'relay connections are capped',
    // Anchored on the leading words of transfer.go's errNoRelay and
    // errRelayUnknown (D-167), so rewording the rest cannot break the match.
    // Grouped with the relay cap: both are Hide my IP messages.
    'Hide my IP needs a relay',
    "relay details for Hide my IP",
    // transfer.go's errNotActive ("this code or link is no longer active; ask
    // the sender for a new one"). floe receive prints the same sentence from
    // its own source. The words it had through desktop-v0.3.0 ("this code is
    // no longer active") left every Go source, so their anchor went too.
    'this code or link is no longer active',
    'room is full',
    // transfer.go's two lines for a pasted link whose server is not the one
    // Floe uses (linkServerRefusal). Each already names the fix.
    'That link is for floe.one',
    'That link is for another Floe server',
    // transfer.ErrKeyCheckUnavailable: this side could not read its own connection
    // to check a link's key, which says nothing about the other side, so the two
    // link key lines in RULES do not fit it and the copy table has none of its own.
    "this connection's certificates could not be read",
];

// RX10 (D-123): a receive that got a file in full, verified, and could not
// move it into place keeps it as a .part (CommitError, E-36). The request
// lane's save-blocked stop says only its second sentence, with "save folder"
// as "folder" (ST17, D-136; requestCopy.ts SAVE_BLOCKED_KEPT_LINE).
export const COMMIT_KEPT_PART = "A received file couldn't be saved, so it was kept with a .part ending";

// Ordered mapping table: specific patterns before generic ones. The final
// 'connection closed' bucket must stay last of the connection family so the
// more precise closed-variants above it win.
export const RULES: Array<[pattern: string, friendly: string]> = [
    // First of all: a request or drop link pasted into Receive (S1-DSK-07,
    // F-06). Go returns the approved sentence bare, but an older build wrapped
    // it in 'could not resolve "<the link>": ...', and the typo advice of
    // that rule is wrong for a link that parsed fine. A current build's wrapper
    // holds no paste (B9), and every rule below reads the words behind it.
    ['request link for sending files', 'Request links open in a web browser'],
    // Before 'could not resolve': the resolve step wraps network failures too
    // ('could not resolve: could not reach signaling server: ...'), and a
    // dead server must not read as a typo in the code.
    ['could not reach signaling server', "Can't reach the server"],
    // Also before 'could not resolve', for the same reason: the lookup's 429
    // arrives behind that wrapper ('could not resolve: server returned 429
    // when resolving code', ResolveLink in cli/engine/code/client.go). It is the
    // server's limit on lookups from one network, spent by wrong guesses and
    // then met by a correct code too, so "wasn't recognized" sent a person
    // back to recheck a code that was right. The words are Settings Test's
    // own for a 429 (serverprobe.go), with "try" for "test".
    ['server returned 429 when resolving code', 'The server is limiting requests from this network. Wait a minute and try again'],
    // Every other status the lookup can get (ResolveLink's 'server returned %d
    // when resolving code': a 502 or 503 from a proxy in front of a stopped
    // server, a 500) says nothing about the code, so it is not read as a typo.
    ['when resolving code', "Can't reach the server"],
    // A room link whose #room= value is not a room id, cut short when it was
    // copied (A4-B27): the engine refuses it in ResolveLink now, behind the same
    // wrapper, so it says what the server's 'Invalid room ID' below says for
    // a build that predates the check.
    ['room id in this link is incomplete', 'That link is incomplete'],
    // The 404 behind the same wrapper lands here however the engine words it
    // ("not found or expired (codes expire after 10 minutes)", or "not found:
    // it was already used, the sender left, or it expired ..."): the match is
    // on the wrapper, never on the sentence inside it.
    ['could not resolve', "That code wasn't recognized"],
    ['Invalid room ID', 'That link is incomplete'],
    ['connection closed before any file', 'The sender canceled before it started'],
    ['connection closed while waiting for the receiver', 'The receiver left or declined'],
    ['no data arrived from the sender', 'The sender never started sending'],
    ['transfer stalled', 'The transfer stalled'],
    // A hash refusal named as one, above 'receiver discarded a file': that rule
    // says a file arrived incomplete, which is the wrong cause here. Three
    // inputs reach a desktop SENDER for the same event: a current peer's coded
    // refusal, whose text is PeerStoppedError.Error() for CodeHashMismatch in
    // cli/engine/transfer/refusal.go, and the two wire reasons a peer that
    // predates `code` sends (RefusalCode.WireReason and the browser's
    // HASH_UNREADABLE_REASON). The RECEIVER's own two sentences (". . . so it
    // was not kept") are deliberately NOT matched: that is this side's file,
    // and they keep passing through, which refusal.go's comment relies on. A
    // bare 'SHA-256' pattern would catch them and tell a person whose own drive
    // failed that the other side discarded a file.
    ['their Floe deleted it', "They discarded a file that didn't match what was sent"],
    ['its SHA-256 did not match', "They discarded a file that didn't match what was sent"],
    ["sender's SHA-256 was not readable", "They discarded a file that didn't match what was sent"],
    // Both carry a reason the RECEIVER wrote about its own side, so they must
    // sit above the receiver-voiced buckets below or a sender would be told a
    // file it sent arrived incomplete, in the wrong voice.
    ['receiver discarded a file', "They didn't get a file whole, so it was discarded"],
    ['receiver stopped the transfer', 'They stopped the transfer'],
    // A current receiver's coded stop (PeerStoppedError.Error() for code
    // stopped, and its fallback), which refusal.go words for a request link.
    // A desktop sender is only ever on an ordinary send, so it reads as the
    // plain send's line, the one the wire reason above already gets (A8b-B3).
    ['They stopped this drop', 'They stopped the transfer'],
    ['The drop stopped on their computer', 'They stopped the transfer'],
    // The link key check on a Send, which only detects (O4): the receiver's proof
    // came and was wrong (ErrReceiverNotConfirmed), the receiver refused this side's
    // (PeerStoppedError for code unverified), or it stopped in its own words and closed
    // before this side's proof could go out (ErrReceiverSilent, through unprovenStop).
    ['the receiver could not prove it holds this link', "Couldn't confirm who opened your link. Nothing was sent"],
    ["Their computer couldn't confirm this link", "Couldn't confirm who opened your link. Nothing was sent"],
    ["the receiver sent no proof of this link's key", "Couldn't confirm who opened your link. Nothing was sent"],
    ['incomplete file', "A file arrived incomplete and wasn't kept"],
    // The sender caught its own source file changing between the size it
    // announced and the bytes it read, so nothing was delivered. The engine
    // sentence is already actionable but arrives behind two wrappers
    // ('transfer failed: error sending x: ...'); say it once, cleanly.
    ['while it was being sent', "A file changed while sending and wasn't delivered"],
    // A setup the engine ended early (peer.ErrPeerLeft, ErrSignalingLost and
    // ErrClosed): above 'timed out establishing a connection' and the generic
    // 'connection closed' bucket, because none of the three is a failure to
    // connect. The closed one never shows in practice: transfer.go suppresses
    // the failure of a canceled transfer.
    ['left before the connection was established', 'They left before the connection was made'],
    // transfer.go's errTurnedAway: the server closed the socket with 1008
    // right after the upgrade, its answer to a connection past its
    // per-network limit (A8b-B1). The server was reached, so not "Can't
    // reach the server"; nothing had started, so not a dropped transfer. The
    // words follow the lookup's 429 line above.
    ['the server turned this connection away', 'The server is limiting connections from this network. Wait a minute and try again'],
    ['lost before the peer connected', "Can't reach the server"],
    ['closed before the connection was established', 'Canceled'],
    ['timed out waiting for the peer', 'Both people need Floe open at the same time'],
    ['timed out waiting for ack', 'Both people need Floe open at the same time'],
    ['timed out establishing a connection', "Couldn't connect the two devices"],
    ['data channel did not open', "Couldn't connect the two devices"],
    // ICE gave up during setup: cli/engine/peer/connection.go builds this text
    // only for the setup waits, so nothing had started. Before desktop-v0.3.1
    // it read as "The connection dropped before the transfer finished".
    ['connection failed (state', "Couldn't connect the two devices"],
    ['failed to connect to signaling server', "Can't reach the server"],
    // No 'failed to fetch ICE credentials' rule: transfer.go wraps an error
    // from ice.FetchDetail, which returns none on any path (it falls back to
    // STUN and says so through degraded), so the rule could never fire.
    ['timed out waiting for the server', "Can't reach the server"],
    // There is no 'server error:' rule (A8b-B2). A Floe server sends an error
    // frame on these paths only for a malformed room id ('Invalid room ID'
    // above), and its limits close the socket (errTurnedAway) or answer HTTP
    // 429; the rule that read every other frame as "The server is busy" could
    // never fire. The engine's ServerFrameError keeps any other frame's
    // words off this line.
    // transfer.ErrNoFiles: StartSend's walk found no file in the selection,
    // before any code was made (A3-B4); the send returns it too, wrapped, if
    // the folders emptied after the click.
    ['no files to send', 'The folders you chose have no files to send'],
    ['timed out waiting for delivery', 'The connection dropped before the transfer finished'],
    ['peer disconnected before connecting', 'The receiver left before it started'],
    // A code receive this side stopped on purpose, or could not finish saving
    // (D-123, approved desktop copy RX1, RX2, RX10 and RX11). Each pattern is the
    // engine's WHOLE sentence (RefusedError.Error() and CommitError.Error()
    // in cli/engine/transfer/refusal.go, approved CLI copy RX-01 to RX-11),
    // never the shared "receive stopped" prefix: a desktop SENDER is handed
    // text about the other side (PeerStoppedError's "They ..." and "Their
    // ...", a wire reason's "receiver ..."), which cannot contain these
    // words, and the bare "receive stopped" of an empty code keeps passing
    // through. No rule above occurs inside any of them, so none takes them
    // first; errors.test.ts proves both directions.
    //
    // RX3 to RX9 have no rule: a code receive (ReceiveByCode) sets no
    // ReceiveLimits and no Decide, the only paths that raise over-approved,
    // relay-cap, time-limit, expired and stopped; nothing refuses with
    // declined (a decline returns ErrDeclined); and a failed commit returns
    // CommitError (RX10), never save-blocked. friendlyError is called only
    // from the Send and Receive tabs, and a request drop shows its stop
    // through stopCode and requestCopy.ts instead.
    ["receive stopped: a file's path is too deep or too long to save in this folder", "A file's path is too deep or too long to save in this folder"],
    ['receive stopped: a file is larger than the save drive can hold', 'A file is larger than the save drive can hold'],
    ['received a file in full but could not finish saving it; the complete file was kept in the save folder with a .part ending', COMMIT_KEPT_PART],
    // RX11: a receive holding a link's key, whose sender did not prove it. Its own
    // refusal and the sender's own stop end on this one sentence.
    ['receive stopped: the sender could not be confirmed, so nothing was saved', "Couldn't confirm who sent this link. Nothing was received"],
    // A full drive, not a bad folder: this whole engine sentence must win
    // over the generic 'write error' rule below, which would blame the save
    // folder. First match wins, so the specific rule sits above it.
    ['write error: the drive ran out of space, so the file was not kept', 'The drive ran out of space'],
    ['cannot create', "Can't write to the save folder"],
    ['write error', "Can't write to the save folder"],
    ['failed to send chunk', 'The connection dropped before the transfer finished'],
    ['backpressure stall', 'The connection dropped before the transfer finished'],
    ['connection closed', 'The connection dropped before the transfer finished'],
];

/** calm drops one closing period from a sentence that passes through, so an
 *  engine line (shared with the CLI, which keeps its punctuation) reads like
 *  every other line in the app. An ellipsis stays. */
export function calm(s: string): string {
    return s.endsWith('.') && !s.endsWith('..') ? s.slice(0, -1) : s;
}

export function friendlyError(raw: unknown): string {
    const text = String(raw).replace(/^Error:\s*/, '').trimEnd();
    for (const p of PASSTHROUGH) {
        if (text.includes(p)) return 'Error: ' + calm(text);
    }
    for (const [pattern, friendly] of RULES) {
        if (text.includes(pattern)) return 'Error: ' + friendly;
    }
    return 'Error: ' + calm(text);
}

// How the lines begin that two people on two different servers can be the
// reason for. Any other failure has a cause of its own.
const SERVER_LINES = [
    "Can't reach the server",
    "That code wasn't recognized",
    'this code or link is no longer active',
];

/** serverMatters says whether a finished line, as friendlyError returns it, is
 *  one that a different server on the other side can explain. */
export function serverMatters(line: string): boolean {
    const text = line.replace(/^Error:\s*/, '');
    return SERVER_LINES.some((start) => text.startsWith(start));
}
