package main

// Driving a send or a receive end to end, from the engine call through the
// events the frontend listens for.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jannskiee/floe/cli/engine/code"
	"github.com/jannskiee/floe/cli/engine/ice"
	"github.com/jannskiee/floe/cli/engine/linkkey"
	"github.com/jannskiee/floe/cli/engine/peer"
	"github.com/jannskiee/floe/cli/engine/signaling"
	"github.com/jannskiee/floe/cli/engine/transfer"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// relayOpts returns the peer options for a transfer: relay-only ("hide my IP")
// when hideIP is set, otherwise none.
func relayOpts(hideIP bool) []peer.Option {
	if hideIP {
		return []peer.Option{peer.WithRelayOnly()}
	}
	return nil
}

// Two reasons a Hide my IP transfer cannot start, kept apart because they need
// different things from the person reading them. With relay-only forced and no
// TURN URL in the list, ICE gathers no usable candidate at all, so the attempt
// used to die about thirty seconds later as "timed out establishing a
// connection", which errors.ts maps to advice about both devices being online.
// They are online.
//
// errors.ts PASSTHROUGH anchors on each one's wording ("Hide my IP needs a
// relay", "relay details for Hide my IP") to print them verbatim.
var (
	errNoRelay = errors.New("Hide my IP needs a relay this server doesn't have")
	// The server answered with nothing usable, or did not answer at all, so
	// this side fell back to public STUN and cannot say what the server offers.
	// Blaming its configuration would be a confident guess: the common causes
	// are a wrong address, a reverse proxy not forwarding /api/, and the TURN
	// endpoint's own rate limiter.
	errRelayUnknown = errors.New("Couldn't read this server's relay details for Hide my IP")
)

// Two more sentences the frontend prints as they stand or maps by their words
// (errors.ts PASSTHROUGH and RULES), kept here so a test can pin them.
var (
	// errNotActive: a receive that took the first seat of its room, so nobody
	// is sharing there. "Code or link", because in practice the input was a
	// pasted link whose sender had left: a spent code answers not found at the
	// lookup and never gets this far. floe receive prints the same words.
	errNotActive = errors.New("this code or link is no longer active; ask the sender for a new one")
	// errReceiverLeft: the server reported a peer gone while a send waited
	// for its receiver (errors.ts: "The receiver left before it started").
	errReceiverLeft = errors.New("peer disconnected before connecting")
	// errRoleWaitClosed: a PeerLeft during the wait for a role with the socket
	// still open, which the server does not send today.
	errRoleWaitClosed = errors.New("connection closed")
	// errTurnedAway: the server accepted the upgrade and then closed the
	// socket with 1008, its answer to a connection past its per-network limit
	// (A8b-B1; errors.ts: "The server is limiting connections from this
	// network. Wait a minute and try again").
	errTurnedAway = errors.New("the server turned this connection away: too many connections from this network")
)

// sendEnd is how runSend words a send that returned an error. The relay cap
// is a policy block, not a failure: no "transfer failed" wrapper, and when
// Hide my IP forced the relay, the toggle that lifts the cap is named. A
// receiver's coded stop (transfer.PeerStoppedError) is its own fixed sentence
// about the other side and goes out bare too (A8b-B3): behind the wrapper it
// read as this side's failure, and errors.ts gives the request-link wording
// of code stopped the ordinary send's line. answered is this side's own fact, that
// the receiver has answered a file (PastAnAnswer). Anything else is wrapped.
func sendEnd(err error, hideIP, answered bool) error {
	if errors.Is(err, transfer.ErrRelayOverLimit) {
		if hideIP {
			return fmt.Errorf("%w. Turn off Hide my IP to send larger files", err)
		}
		return err
	}
	var stopped *transfer.PeerStoppedError
	if errors.As(err, &stopped) {
		if answered {
			return stopped.PastAnAnswer()
		}
		return err
	}
	return fmt.Errorf("transfer failed: %w", err)
}

// turnedAway reports whether sc's socket was closed by the server's
// per-network connection limit: a 1008 close frame (signaling.CloseCode),
// which a Floe server sends only for that.
func turnedAway(sc *signaling.Client) bool {
	return sc.CloseCode() == websocket.ClosePolicyViolation
}

// joinFailed names a join-room frame that could not be written. A server that
// turns the connection away closes it right after the upgrade, so the write
// can lose the race to the close frame ("websocket: close sent") a moment
// before the read loop records why the socket closed; the wait gives it that
// moment, and is bounded so a broken socket of any other kind still fails.
func joinFailed(sc *signaling.Client, err error) error {
	select {
	case <-sc.Down:
	case <-time.After(time.Second):
	}
	if turnedAway(sc) {
		return errTurnedAway
	}
	return fmt.Errorf("failed to join room: %w", err)
}

// receiverWaitEnd names why runSend's wait for a receiver ended on a PeerLeft
// push. Nobody else is in the room yet, so the push is nearly always the
// signaling socket closing (the client's read loop pushes PeerLeft on its way
// out), and calling that a peer disconnecting blamed a person who never
// arrived for this PC's lost connection to the server. Down closes before
// that push, which is how the engine's own setup waits tell the two apart, so
// a lost socket gets the engine's sentence for it (errors.ts shows "Can't
// reach the server"). A push with Down open is the server's peer-disconnected:
// a receiver that joined and left before this wait read its user-connected.
func receiverWaitEnd(sc *signaling.Client) error {
	if channelClosed(sc.Down) {
		return peer.ErrSignalingLost
	}
	return errReceiverLeft
}

// roleWaitEnd is the same question for the wait for a role, in runSend and
// receiveByCode. Nobody else is in the room before a role is given, so a
// PeerLeft there is the signaling socket closing, and "connection closed"
// read as a transfer that dropped (errors.ts) before anything had started.
// A socket the server closed by its connection limit says so (errTurnedAway).
func roleWaitEnd(sc *signaling.Client) error {
	if channelClosed(sc.Down) {
		if turnedAway(sc) {
			return errTurnedAway
		}
		return peer.ErrSignalingLost
	}
	return errRoleWaitClosed
}

// The two lines for a pasted link whose server is not the one Floe uses,
// approved by the owner as written (round 6 of the docs final run).
var (
	errLinkFloeOneOtherServer = errors.New("That link is for floe.one, but Floe is set to use another server. Clear Server address in Settings, then try again")
	errLinkOtherFloeServer    = errors.New("That link is for another Floe server. Set its address as Server address in Settings, then try again")
)

// linkServerRefusal is the host rule (code.CheckLinkServer) for a code or link
// pasted into Receive, the rule floe receive and the request-link send use. A
// room link names the server that holds its room, and the join hands the room
// id to the server Floe uses, so the two must agree before any network call.
// Floe Desktop has chosen a server when Settings names one that is not
// api.floe.one. A code has no host and is never refused here.
func linkServerRefusal(input, server string) error {
	switch code.CheckLinkServer(input, !code.IsFloeOneServer(server), server) {
	case code.LinkFloeOneOtherServer:
		return errLinkFloeOneOtherServer
	case code.LinkOtherNoServer:
		return errLinkOtherFloeServer
	}
	return nil
}

// requireRelay is the transfer-time half of the Settings probe's relay check.
//
// It runs here as well as there because ice.Fetch falls back to public STUN
// whenever it cannot read the server's list, so even a TURN-capable server can
// hand this particular transfer a list with nothing to relay through. Only the
// list actually in use can answer the question, and only `degraded` can say
// whether "no relay" is the server's answer or this side's guess.
//
// Takes the already-computed answers rather than the server list: naming
// webrtc.ICEServer in a desktop signature would promote pion from an indirect
// to a direct requirement in desktop/go.mod, and that file's dependency graph
// reaches the released floe binary through the workspace.
func requireRelay(hideIP, hasRelay, degraded bool) error {
	if !hideIP || hasRelay {
		return nil
	}
	if degraded {
		return errRelayUnknown
	}
	return errNoRelay
}

// summarizeFn is transfer.Summarize, the walk StartSend makes before it sends
// anything; a test replaces it to hold a send inside that walk.
var summarizeFn = transfer.Summarize

// StartSend validates the given paths and launches the send flow in the
// background. Progress is reported to the UI via Wails events:
//   - "send:code"      {code, link}                    once the room code is registered
//   - "send:status"    string                          status updates (peer connected, etc.)
//   - "send:done"      string                          transfer finished
//   - "send:delivered" {files, verified, hasVerified}  the receiver's delivery report
//   - "send:error"     string                          any failure
func (a *App) StartSend(paths []string, hideIP bool) error {
	if len(paths) == 0 {
		return fmt.Errorf("no files selected")
	}
	// Claim the generation before the paths are read, so a Cancel at any moment
	// after the click finds this attempt: a large folder, or one on a slow
	// drive, takes seconds to walk, and a claim made after the walk would undo
	// a Cancel made during it. Never hold a.mu across the walk: CancelTransfer
	// takes it, and so does closeBlocked, on the window's own thread. A refused
	// send now supersedes whatever ran before it, which the window never allows:
	// it offers no Send while a transfer runs.
	g := a.beginTransfer()
	err := checkSendPaths(paths)
	if !a.transferActive(g) {
		// Canceled during the walk, or superseded since. The window has moved
		// on, so nothing starts and a refusal goes unsaid.
		a.clearTransfer(g)
		return nil
	}
	if err != nil {
		a.clearTransfer(g)
		return err
	}
	go a.runSend(g, paths, hideIP)
	return nil
}

// checkSendPaths walks the paths as floe send does before it connects: a path
// that cannot be read, a file the walk cannot send (a link to a folder, a link
// that points nowhere) or a selection with no file in it is refused at the
// click, before a code is registered, instead of after a receiver has joined
// (the send walks them again when it starts, from the same paths).
func checkSendPaths(paths []string) error {
	for _, p := range paths {
		if _, err := os.Stat(p); err != nil {
			return fmt.Errorf("cannot read %s: %w", p, err)
		}
	}
	_, err := summarizeFn(paths)
	return err
}

// writeTextTemp writes text to <tempdir>/message.txt and returns the file path
// plus a cleanup that removes the directory. The fixed inner name is what the
// receiver sees; the random temp-dir name never crosses the wire.
func writeTextTemp(text string) (string, func(), error) {
	dir, err := os.MkdirTemp("", "floe-text-")
	if err != nil {
		return "", nil, err
	}
	path := filepath.Join(dir, "message.txt")
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		os.RemoveAll(dir)
		return "", nil, err
	}
	return path, func() { os.RemoveAll(dir) }, nil
}

// sweepTextTemps removes every floe-text-* staging folder (A3-B6). The send
// goroutine's cleanup removes its own when the send ends, but Close Floe? does
// not wait for that goroutine, so a quit during a text send left the note in
// plain text in the temp folder. Run by the shutdown hook, where any such
// folder belongs to a send that is ending with the process, and at startup
// (sweepStagingTemps), where the single-instance lock means none is in use.
func sweepTextTemps() { removeTempDirs("floe-text-*") }

// sweepStagingTemps is the startup sweep of both staging kinds a previous run
// can leave: pasted images (sweepPasteTemps) and text notes (sweepTextTemps).
func sweepStagingTemps() {
	sweepPasteTemps()
	sweepTextTemps()
}

// StartSendText sends a text note as a message.txt file through the normal send
// flow. Zero protocol change, so any Floe peer (browser, CLI, desktop) can
// receive it. The temp file is removed when the transfer goroutine ends,
// whether it completed, failed, or was cancelled, and by sweepTextTemps when
// a quit ends the process first.
func (a *App) StartSendText(text string, hideIP bool) error {
	if strings.TrimSpace(text) == "" {
		return fmt.Errorf("nothing to send")
	}
	path, cleanup, err := writeTextTemp(text)
	if err != nil {
		return fmt.Errorf("could not stage the text: %w", err)
	}
	// Claimed after staging succeeds so a staging failure supersedes nothing.
	g := a.beginTransfer()
	go func() {
		defer cleanup()
		a.runSend(g, []string{path}, hideIP)
	}()
	return nil
}

// emitTransfer sends one event of a Send or a code Receive to the frontend.
func (a *App) emitTransfer(event string, payload any) {
	if a.transferEmitFn != nil {
		a.transferEmitFn(event, payload)
		return
	}
	runtime.EventsEmit(a.ctx, event, payload)
}

func (a *App) runSend(g uint64, paths []string, hideIP bool) {
	// Release any sleep inhibitor on every exit (success, error, cancel, panic).
	// Owner-tagged: a no-op if we never acquired it or a newer transfer holds it.
	defer a.wake.release(laneTransfer, g)
	defer a.clearTransfer(g)

	// emit forwards an event to the UI unless this attempt was cancelled or
	// superseded, so a dead goroutine's late events cannot talk over the live
	// transfer (the frontend's own ref guard resets on the next attempt and
	// cannot close this on its own).
	emit := func(event string, payload any) {
		if !a.transferActive(g) {
			return
		}
		a.emitTransfer(event, payload)
	}

	fail := func(err error) {
		if !a.transferActive(g) {
			return // user cancelled, or a newer attempt owns the UI
		}
		a.emitTransfer("send:error", err.Error())
		// The status line above carries the detail; the toast stays generic
		// because raw engine errors read like stack traces in a notification.
		a.notifyTransferFailed(g, "Floe - send failed")
	}

	roomID := uuid.New().String()

	// One snapshot for the whole send: changing the setting mid-transfer must
	// not move the second half onto a different server.
	server, web := a.endpoints()

	iceServers, degraded, err := ice.FetchDetail(server)
	if err != nil {
		fail(fmt.Errorf("failed to fetch ICE credentials: %w", err))
		return
	}
	// Before the room code is registered, so nobody is handed a share link that
	// could never have worked.
	if err := requireRelay(hideIP, ice.HasRelay(iceServers), degraded); err != nil {
		fail(err)
		return
	}

	sc, err := signaling.Connect(server)
	if err != nil {
		fail(fmt.Errorf("failed to connect to signaling server: %w", err))
		return
	}
	defer sc.Close()
	if !a.setSignaling(g, sc) {
		return // cancelled or superseded before we registered; the defer closes sc
	}

	if err := sc.JoinRoom(roomID); err != nil {
		fail(joinFailed(sc, err))
		return
	}

	select {
	case role := <-sc.Role:
		if role != "sender" {
			fail(errors.New("expected sender role"))
			return
		}
	case <-sc.RoomFull:
		fail(fmt.Errorf("room is full"))
		return
	case errMsg := <-sc.Errors:
		fail(signaling.ServerFrameError(errMsg))
		return
	case <-sc.PeerLeft:
		fail(roleWaitEnd(sc))
		return
	case <-time.After(20 * time.Second):
		fail(fmt.Errorf("timed out waiting for the server to assign a role"))
		return
	}

	// The link's key, made once this send holds the room. It goes into the link
	// and the send's own check below, and nowhere else that leaves this function.
	key, err := linkkey.New()
	if err != nil {
		fail(err)
		return
	}

	// Register a short shareable code and emit it to the UI immediately.
	codePhrase, err := code.Register(server, roomID)
	if err != nil {
		codePhrase = ""
	}
	link := shareLink(web, uuid.New().String()[:8], roomID, key)
	emit("send:code", map[string]string{"code": codePhrase, "link": link})

	// Wait for a receiver to join. This wait is intentionally unbounded (you may
	// share a link and wait). CancelTransfer closes sc to abort it via PeerLeft,
	// and fail then stays silent; any other PeerLeft is named by receiverWaitEnd.
	select {
	case <-sc.PeerConnected:
	case <-sc.PeerLeft:
		fail(receiverWaitEnd(sc))
		return
	case errMsg := <-sc.Errors:
		fail(signaling.ServerFrameError(errMsg))
		return
	}
	emit("send:status", "Sending...")

	// A peer is connected: keep the machine awake through WebRTC setup and the
	// data transfer. Placed here, not at the top, so the unbounded wait for a
	// receiver above never holds a laptop awake on an unanswered share link.
	a.wake.acquire(laneTransfer, g)

	// Set up WebRTC as the initiator and send.
	conn, err := peer.New(iceServers, sc, relayOpts(hideIP)...)
	if err != nil {
		fail(fmt.Errorf("failed to create peer connection: %w", err))
		return
	}
	defer conn.Close()
	if !a.setConn(g, conn) {
		return // cancelled or superseded; the defer closes conn
	}

	dc, err := conn.SetupAsSender()
	if err != nil {
		fail(fmt.Errorf("WebRTC setup failed: %w", err))
		return
	}

	if ct, ctErr := conn.ConnectionType(); ctErr == nil {
		emit("send:route", ct) // "direct" or "relay", best-effort
	}

	lastEmit := time.Now()
	onProgress := func(p transfer.Progress) {
		// Throttle UI events to ~10/sec, but always emit a file's final update
		// so the bar reliably reaches 100%.
		if time.Since(lastEmit) < 100*time.Millisecond && p.FileBytes < p.FileSize {
			return
		}
		lastEmit = time.Now()
		emit("send:progress", p)
	}
	// The pump comes from the connection: see peer.Early for why registering the
	// handler down in the transfer layer can silently lose the peer's first
	// message on a fast path. A Go receiver's word after the last file has no
	// deadline, so an ICE failure closes the connection and ends the wait
	// (requestconn.go).
	quit := make(chan struct{})
	defer close(quit)
	watchConnFailed(conn, conn.Failed(), quit)
	sendEarly := conn.Early()
	var answered bool
	if err := transfer.SendFilesWithOptions(dc, paths, version, transfer.SendOptions{
		OnProgress: onProgress,
		// Runs on this goroutine, so sendEnd reads it with no lock.
		OnAck: func(int) { answered = true },
		// Fires once when the receiver confirms delivery, with the numbers the
		// CLI's Verified row reads. The UI shows only a boolean from it.
		OnDelivered: func(d transfer.Delivered) { emit("send:delivered", d) },
		UpdateHint:  desktopUpdateHint,
		Messages:    sendEarly.Msgs,
		Closed:      sendEarly.Closed,
		// A code receiver holds no key, so Send only detects a wrong proof and
		// goes on without one; Floe Desktop has no switch to wait for it (O4).
		KeyCheck: &transfer.KeyCheck{Key: key, RoomID: roomID},
	}); err != nil {
		fail(sendEnd(err, hideIP, answered))
		return
	}
	emit("send:done", "Files sent")
	if a.transferActive(g) {
		a.notify("Floe", "Files sent")
	}
}

// ReceiveByCode connects to a peer using a Floe room code (or link) and receives
// the incoming files into outputDir. It reuses the exact same engine the CLI uses
// (signaling, Pion WebRTC, the transfer protocol), so it interoperates with both
// browser senders and CLI senders. WebRTC and all file bytes run in Go here; the
// webview never touches the data channel.
//
// Progress is reported to the UI via Wails events:
//   - "recv:incoming"  IncomingInfo as the sender's first metadata arrives
//   - "recv:progress"  Progress     throttled to ten a second
//   - "recv:file-done" FileDone     once per committed file (renamed is always false here: no name hook)
//
// Returns the absolute output directory on success.
func (a *App) ReceiveByCode(codeOrLink string, outputDir string, hideIP bool, reportStats bool) (string, error) {
	g := a.beginTransfer()
	dir, err := a.receiveByCode(g, codeOrLink, outputDir, hideIP, reportStats)
	if err != nil {
		// A pasted request or drop link, or a link for another server, is a
		// mix-up the status line explains (CP2), not a failed transfer, so it
		// gets no failure toast.
		if isRequestLinkPaste(err) || errors.Is(err, errLinkFloeOneOtherServer) || errors.Is(err, errLinkOtherFloeServer) {
			return "", err
		}
		// Receive failures used to be completely silent behind a minimized
		// window; mirror the send path's toast. Suppressed on user cancel and
		// when a newer attempt has taken over.
		a.notifyTransferFailed(g, "Floe - receive failed")
		return "", err
	}
	return dir, nil
}

// receiveByCode is the body of ReceiveByCode, carrying the generation tag of
// the attempt it belongs to.
func (a *App) receiveByCode(g uint64, codeOrLink string, outputDir string, hideIP bool, reportStats bool) (string, error) {
	// Release any sleep inhibitor on every exit (success, error, cancel, panic).
	// Owner-tagged: a no-op if we never acquired it or a newer transfer holds it.
	defer a.wake.release(laneTransfer, g)
	defer a.clearTransfer(g)

	// emit forwards an event to the UI unless this attempt was cancelled or
	// superseded (see runSend's twin for the rationale).
	emit := func(event string, payload any) {
		if !a.transferActive(g) {
			return
		}
		a.emitTransfer(event, payload)
	}

	abs, err := resolveReceiveDir(outputDir)
	if err != nil {
		return "", fmt.Errorf("cannot create output directory: %w", err)
	}
	outputDir = abs
	if outputDir == "" {
		outputDir = defaultReceiveDir()
	}
	absOutput, err := filepath.Abs(outputDir)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(absOutput, 0o755); err != nil {
		return "", fmt.Errorf("cannot create output directory: %w", err)
	}
	// Before any server is asked: joining the room spends the sender's code,
	// and a folder that takes no new file (C:\ or Program Files for an app not
	// run as administrator, a read-only share) failed only at the first file,
	// after the code was gone. Refused here, the same code can be tried again
	// with another folder, as floe receive's checkOutputDir allows since #925.
	if err := canMakeFileIn(absOutput); err != nil {
		return "", fmt.Errorf("cannot create output directory: %w", err)
	}

	// One snapshot for the whole receive, for the same reason as runSend.
	server, _ := a.endpoints()

	resolved, err := code.ResolveLink(server, codeOrLink)
	if err != nil {
		// A request or drop link (S1-DSK-07, E-10) comes back as the engine's
		// sentinel, whose text is the approved sentence, returned as it stands.
		if isRequestLinkPaste(err) {
			return "", err
		}
		// Never the paste itself: a link holds its room id and its key (B9).
		// errors.ts maps this text by the words behind the wrapper.
		return "", fmt.Errorf("could not resolve: %w", err)
	}
	roomID := resolved.RoomID
	// After ResolveLink, so a request link pasted here keeps its own sentence,
	// and before the first network call for a link (ResolveLink reads a link
	// locally; only a code, which has no host, went to the server).
	if err := linkServerRefusal(codeOrLink, server); err != nil {
		return "", err
	}

	iceServers, degraded, err := ice.FetchDetail(server)
	if err != nil {
		return "", fmt.Errorf("failed to fetch ICE credentials: %w", err)
	}
	// Before JoinRoom, so a receiver that cannot connect does not take up the
	// sender's second slot in a two-peer room.
	if err := requireRelay(hideIP, ice.HasRelay(iceServers), degraded); err != nil {
		return "", err
	}

	sc, err := signaling.Connect(server)
	if err != nil {
		return "", fmt.Errorf("failed to connect to signaling server: %w", err)
	}
	defer sc.Close()
	if !a.setSignaling(g, sc) {
		return "", fmt.Errorf("transfer canceled")
	}

	if err := sc.JoinRoom(roomID); err != nil {
		return "", joinFailed(sc, err)
	}

	select {
	case role := <-sc.Role:
		if role != "receiver" {
			// The server only ever returns "sender" or "receiver"; a receiver
			// getting "sender" means it joined an empty room, so nobody is sharing
			// with this code (codes are single-use: the transfer already finished,
			// or the sender left).
			return "", errNotActive
		}
	case <-sc.RoomFull:
		return "", fmt.Errorf("room is full (someone else may already be receiving)")
	case errMsg := <-sc.Errors:
		return "", signaling.ServerFrameError(errMsg)
	case <-sc.PeerLeft:
		return "", roleWaitEnd(sc)
	case <-time.After(20 * time.Second):
		return "", fmt.Errorf("timed out waiting for the server to assign a role")
	}

	// A receiver role means a sender is already present: keep the machine awake
	// through WebRTC setup and the data transfer.
	a.wake.acquire(laneTransfer, g)

	conn, err := peer.New(iceServers, sc, relayOpts(hideIP)...)
	if err != nil {
		return "", fmt.Errorf("failed to create peer connection: %w", err)
	}
	defer conn.Close()
	if !a.setConn(g, conn) {
		return "", fmt.Errorf("transfer canceled")
	}

	dc, err := conn.SetupAsReceiver()
	if err != nil {
		return "", fmt.Errorf("WebRTC setup failed: %w", err)
	}

	if ct, ctErr := conn.ConnectionType(); ctErr == nil {
		emit("recv:route", ct) // "direct" or "relay", best-effort
	}

	// autoAccept=true: a GUI cannot answer a terminal prompt. The receiver reports
	// received bytes to the global stats counter unless the user opted out (the
	// engine skips the report when statsURL is empty).
	statsURL := ""
	if reportStats {
		statsURL = server
	}
	lastEmit := time.Now()
	onProgress := func(p transfer.Progress) {
		if time.Since(lastEmit) < 100*time.Millisecond && p.FileBytes < p.FileSize {
			return
		}
		lastEmit = time.Now()
		emit("recv:progress", p)
	}
	// The pump comes from the connection: see peer.Early. This is the side the
	// race was actually being lost on.
	recvEarly := conn.Early()
	opts := transfer.ReceiveOptions{
		OnProgress: onProgress,
		UpdateHint: desktopUpdateHint,
		// Fires once as the sender's first metadata arrives, before any byte
		// lands: the UI shows what is incoming while the transfer starts.
		OnIncoming: func(inc transfer.IncomingInfo) { emit("recv:incoming", inc) },
		// Fires once per committed file, after the rename. It delays the next
		// ack, so this does nothing but forward: emit is non-blocking and the
		// UI does the counting.
		OnFileDone: func(d transfer.FileDone) { emit("recv:file-done", d) },
		Messages:   recvEarly.Msgs,
		Closed:     recvEarly.Closed,
	}
	// A link that holds a key is checked; a code, or an old link, has nothing to
	// check with, and the receive is as it always was.
	if resolved.HasKey {
		opts.KeyCheck = &transfer.KeyCheck{Key: resolved.Key, RoomID: resolved.RoomID}
	}
	if err := transfer.ReceiveFilesWithOptions(dc, absOutput, true, version, statsURL, opts); err != nil {
		return "", fmt.Errorf("transfer failed: %w", err)
	}

	if a.transferActive(g) {
		a.notify("Floe", "Files received")
	}
	return absOutput, nil
}

// runRequestDrop is one visitor on a request link, from user-connected to the
// end of its drop (S1-DSK-03b; spec 06 4.5 steps 4 to 16, spec 05 8.12). It
// runs as the lane's pairFn, on the goroutine that owns sc, and returns with
// the lane in waiting (the visitor left, setup failed, the request was
// missed, the visitor failed the link key check), declined, done, stopped or
// ended, or with rg gone. The error is for tests; nothing shows it, and no
// engine or OS text reaches a snapshot (E-42).
//
// It sits beside receiveByCode on purpose (OD-30): the same engine calls in
// the other direction, since the host offers and then receives.
func (a *App) runRequestDrop(rg uint64, sc *signaling.Client, p requestPairing) error {
	// a. A previous visitor's trickled candidates never reach this one (E-39),
	// and a previous visitor's leave never ends this one's setup at once.
	drainSignals(sc)

	// b. ICE now, never at Make link (L13); the list lives for this pairing.
	iceServers, degraded, err := iceFetchFn(p.server)
	if err != nil {
		code := "setup-failed"
		if p.hideIP {
			code = "relay-unknown"
		}
		return a.reopenRequest(rg, sc, code, err)
	}
	if err := requireRelay(p.hideIP, ice.HasRelay(iceServers), degraded); err != nil {
		code := "no-relay"
		if errors.Is(err, errRelayUnknown) {
			code = "relay-unknown"
		}
		return a.reopenRequest(rg, sc, code, err)
	}

	// The visitor may have left during the fetch, and a reload of the /r page
	// takes the free seat again at once (review 2a F1). A leave with a new
	// seat already queued is the old page going: this pairing offers to the
	// new one, and no reopen evicts it. A leave with nobody new reopens now,
	// before an offer goes to nobody. Candidates the old page trickled during
	// the fetch never reach peer.New (E-39). A new seat taken at or after the
	// link's end is nobody new after the end (D-173, review R2 F1): the fetch
	// can cross the end while the waiting loop, blocked in this pairing,
	// hears neither its timer nor its guard, so the link ends here as the
	// timer would have ended it.
	select {
	case <-sc.PeerLeft:
		if len(sc.PeerConnected) == 0 {
			return a.reopenRequest(rg, sc, "visitor-left", nil)
		}
		if !time.Now().Before(p.expiresAt) {
			a.expireRequest(rg, sc)
			return nil
		}
		<-sc.PeerConnected
	default:
	}
	dropSignals(sc)

	// c. The offer. A visitor who leaves during setup (after the offer, too,
	// once the server sealed the room for two signaling seats, D-116) is
	// reported at once by the engine (S1-ENG-11), not after 30 s.
	if !a.reqUpdate(rg, func(l *requestLane) { l.setStateLocked("connecting", "") }) {
		return nil
	}
	conn, err := peer.New(iceServers, sc, relayOpts(p.hideIP)...)
	if err != nil {
		return a.reopenRequest(rg, sc, "setup-failed", err)
	}
	defer conn.Close()
	if !a.setRequestConn(rg, conn) {
		return nil
	}
	defer a.clearRequestConn(conn)
	dc, err := conn.SetupAsSender()
	if err != nil {
		code := "setup-failed"
		if errors.Is(err, peer.ErrPeerLeft) {
			code = "visitor-left" // nobody is there, so W11 would be wrong
			if len(sc.PeerConnected) > 0 {
				// A new visitor sat down after the offer left, so it never saw
				// one; the next pairing offers to it, and a reopen now would
				// evict it with room-full, the waiting loop's rule (review 2a
				// F1, 1b N5).
				a.waitAgain(rg, code)
				return err
			}
		}
		return a.reopenRequest(rg, sc, code, err)
	}

	d := &requestDrop{closed: conn.Early().Closed}
	d.abort = func(code transfer.RefusalCode) {
		transfer.AbortWithCode(dc, version, code, code.WireReason(), d.tally.savedCount())
		conn.Close()
	}

	// d. The channel is open: seal the room, so a later request-join gets
	// room-full, and give the visitor until the E-35 timer to send its first
	// metadata. The timer is cancelled at OnIncoming and again when the
	// receive returns (WP-A2 review L3a): a first metadata that the limits
	// refuse never reaches OnIncoming.
	_ = sc.RequestSeal()
	cancelOpen := transfer.StartIncomingDeadline(requestOpenChannelTimeout, func() {
		d.openExpired.Store(true)
		requestOpenChannelExpired()
		d.abort(transfer.CodeStopped)
	})
	defer cancelOpen()

	// e. The route, best effort.
	if ct, ctErr := conn.ConnectionType(); ctErr == nil {
		d.route = ct
		a.reqUpdate(rg, func(l *requestLane) { l.route = ct })
	}

	// f. The global stats report follows the owner's switch, read at pairing
	// (E-32): the engine skips it when statsURL is empty, and so does the
	// lane's own report of a drop that stops after Accept (endRequestDrop).
	statsURL := ""
	if p.reportStats {
		statsURL = p.server
	}
	d.statsURL = statsURL

	// g. The receive, into the base folder until Decide accepts with the drop's
	// own. While it runs the lane never reads sc.PeerLeft: only the channel
	// closing or the receive returning ends the drop (spec 06 4.17). The link's
	// key check runs inside it, ahead of OnIncoming and Decide, so a visitor that
	// has not proved the key never reaches them (D9).
	quit := make(chan struct{})
	defer close(quit)
	watchConnFailed(conn, requestConnFailed(conn), quit) // a visitor that vanished: see requestconn.go
	early := conn.Early()
	msgs, closed := watchAbortFrames(early.Msgs, early.Closed, quit, &d.peerAbort)
	opts := transfer.ReceiveOptions{
		OnIncoming: func(transfer.IncomingInfo) {
			d.incoming.Store(true)
			cancelOpen()
		},
		Decide: func(in transfer.IncomingInfo) transfer.Decision { return a.requestDecide(rg, p, d, in) },
		Limits: requestLimits(),
		OnProgress: throttleProgress(requestProgressEvery, time.Now, func(pr transfer.Progress) {
			if a.requestActive(rg) {
				a.emitRequest("request:progress", pr)
			}
		}),
		// The tally first, then the quit record from it (A5-09); the record
		// exists from Accept, and no file is saved before Accept.
		OnFileDone: func(fd transfer.FileDone) {
			d.tally.add(fd)
			d.record.fileDone()
		},
		UpdateHint: desktopUpdateHint,
		Messages:   msgs,
		Closed:     closed,
		KeyCheck:   p.kc,
	}
	err = transfer.ReceiveFilesWithOptions(dc, p.saveDir, true, version, statsURL, opts)
	cancelOpen()
	if d.cap != nil {
		d.cap.Stop()
	}
	return a.endRequestDrop(rg, sc, d, err)
}

// The request drop's clocks and limits, package vars only so a test can
// shrink a clock. requestDecideWindow is derived from the engine's constant
// and never assigned a literal (M-04): the visitor's ack wait is
// VisitorAckTimeout plus VisitorAckGrace, so this side always answers first.
var (
	// requestOpenChannelTimeout is E-35's wall clock from channel open to the
	// first metadata: a visitor that holds the channel open with frames that
	// are not a metadata keeps the engine's idle watchdog blind, so this one
	// stops it.
	requestOpenChannelTimeout = 30 * time.Second
	// requestDecideWindow is how long the owner has to answer a prompt.
	requestDecideWindow = transfer.HostDecisionWindow
	// requestDropCap is the most time one accepted drop may take (E-05).
	requestDropCap = transfer.DropTimeLimit
	// iceFetchFn fetches the pairing's ICE list, at user-connected only (L13).
	iceFetchFn = ice.FetchDetail
	// requestOpenChannelExpired runs when the E-35 timer fires; tests count it.
	requestOpenChannelExpired = func() {}
	// requestDiskFreeFn is the save volume's free space, for the prompt's
	// low-space warning and the automatic Accept's floor (G5, G13); a test
	// stands in any volume, so the runner's own free space never decides one.
	requestDiskFreeFn = transfer.DiskFree
	// requestVolumeStreamsFn is whether the save volume can carry the
	// downloaded-file mark, for the result's NoNamedStreams and the automatic
	// Accept's G6 (requestauto.go); a test stands in either answer.
	requestVolumeStreamsFn = transfer.VolumeNamedStreams
	// requestVolumeStreamsBound is the longest endRequestDrop waits for that
	// answer: a share that stops answering holds the handle open for the SMB
	// timeout, and the Done view, the toast and the wake release come after.
	requestVolumeStreamsBound = 2 * time.Second
)

// The request link's receive policy (layer 2, spec 06 4.6): at most 10,000
// files, and 2 GiB left free after every file.
const (
	requestMaxFiles    = 10000
	requestFreeReserve = int64(2) << 30
	// requestCommitRetry is E-36's window for a finished file whose move into
	// place a scanner is holding: retried once a second, then save-blocked,
	// with the verified .part kept either way.
	requestCommitRetry = 5 * time.Minute
	// requestResultNames caps the saved names a result keeps; Files keeps the
	// real count.
	requestResultNames = 200
	// requestProgressEvery throttles request:progress like recv:progress.
	requestProgressEvery = 100 * time.Millisecond
	// requestUnverifiedCap is how many pairings a link takes whose visitor failed
	// the link key check. The server's seating budget binds no server that is
	// hostile, and each pairing costs this PC a connection and a TURN fetch. X7 in
	// requestCopy.ts says the number (TestUnverifiedCapMatchesTheCopy).
	requestUnverifiedCap = 5
)

// requestDrop is one pairing's own state, from channel open to its end. The
// fields without a lock are written and read on the receive loop's goroutine
// only (Decide and OnFileDone run on it); the flags are set from the timers,
// the cancel and the message watcher.
type requestDrop struct {
	abort  func(code transfer.RefusalCode) // the coded frame, then the connection closed
	closed <-chan struct{}                 // the data channel's own close (peer.Early)
	route  string
	tally  dropTally
	cap    *time.Timer // the 24 h cap, armed at Accept

	files   int         // the visitor's announced count, for the result
	folder  string      // the drop's own folder, "" until Accept
	outcome string      // how a prompt ended without a drop: declined, expired, left
	auto    bool        // accepted by the link's own choice, with no prompt (HA1, D-173)
	record  *dropRecord // the quit record, from Accept (A5-09, requestquit.go)

	statsURL string // the global stats endpoint read at pairing, "" with the switch off (E-32)

	incoming    atomic.Bool // the first metadata reached OnIncoming
	accepted    atomic.Bool // Accept found the channel open and made the folder
	openExpired atomic.Bool // the E-35 timer fired
	peerAbort   atomic.Bool // the visitor sent an incompatible frame
	capHit      atomic.Bool // the 24 h cap fired
	ownerCancel atomic.Bool // the owner's Cancel drop
}

// cancelFunc is the drop's Cancel drop: it records that the owner stopped it,
// then sends stopped and closes on its own goroutine, so the bound call never
// waits on a flush, a close, or a receive held in a commit retry of up to 5
// minutes (WP-A2 review L3b). The receive returns on its own and ends the drop.
func (d *requestDrop) cancelFunc() func() {
	return func() {
		d.ownerCancel.Store(true)
		go d.abort(transfer.CodeStopped)
	}
}

// requestDecide is the drop's Decide (step 3): the prompt from numbers and
// host values only, then the owner's answer, the window, the visitor leaving,
// or p.stop (Close link, a quit or a new Make link), whichever comes first.
// The link's end time is not among them: a prompt that opened before the end
// keeps its whole answer window, and only a visitor who arrives after the end
// is turned away, by waitRequest (D-173). The engine consults it before any
// folder, staging file or ack exists, and it never returns Accept for a
// channel that already closed (implication 8).
func (a *App) requestDecide(rg uint64, p requestPairing, d *requestDrop, in transfer.IncomingInfo) transfer.Decision {
	refuse := func(code transfer.RefusalCode) transfer.Decision {
		return transfer.Decision{Kind: transfer.DecisionRefuse, Code: code}
	}
	d.files = in.Files
	l := a.lane()
	l.mu.Lock()
	now := l.now
	l.mu.Unlock()
	at := now()
	// The window runs from here, where answerBy is taken, not from after
	// openPrompt's flash, title and toast (on Windows the toast is only queued
	// since A2-02; the flash and title are still calls), so their time never
	// comes out of the margin before the visitor's own ack timer (review 2a
	// N3). The wall clock, not the lane's
	// clock seam, times it.
	opened := time.Now()
	pr := requestPromptFor(p, in, d.route, at)
	// Auto-accept (D-173, D-137 D11): only on a link made with the switch on,
	// and only for a drop whose prompt would carry no warning, on a known
	// route, on a volume whose free space, size and downloaded-file mark are
	// known, with the floor left free after it (requestauto.go). Anything
	// else asks below, exactly as on a link made with the switch off. The
	// branch returns through Accept's own half: no new decision kind, no
	// engine change (G11).
	if p.autoAccept && autoPromptOK(pr, d.route) {
		sp := requestSpaceFor(p.saveDir, pr)
		if autoEligible(pr, d.route, sp) {
			// Close link may have ended this link already. A prompt would hear
			// that in its select; this branch has none, so it asks first, and
			// nothing is made for a link that is gone (C2-10).
			select {
			case <-p.stop:
				return refuse(transfer.CodeStopped)
			default:
			}
			dec := a.acceptRequestDrop(rg, p, d, at, false)
			if dec.Kind == transfer.DecisionAccept {
				a.onAutoAccept(rg)
			}
			return dec
		}
		// The owner turned Auto-accept on, so the prompt says why this drop
		// asks (D-176). Codes only, as for every warning.
		reason := autoAskReason(sp)
		pr.Warnings = append(pr.Warnings, reason)
		if reason == "auto-floor" {
			pr.FloorBytes = autoFloor(sp.capacity)
		}
	} else if p.autoAccept && len(pr.Warnings) == 0 {
		// G4's other half: no warning, but a route this side could not
		// read, so relay-over-cap could not be computed and the drop asks.
		// It says so (P13d, W3 R2-08) rather than ask with no reason line.
		pr.Warnings = append(pr.Warnings, "auto-route-unknown")
	}
	pg := a.openPrompt(rg, pr)
	if pg == 0 {
		return refuse(transfer.CodeStopped)
	}
	window := time.NewTimer(time.Until(opened.Add(requestDecideWindow)))
	defer window.Stop()
	for {
		select {
		case ans := <-l.decision:
			if ans.promptGen != pg {
				continue
			}
			if ans.answer == "accept" {
				return a.acceptRequestDrop(rg, p, d, at, true)
			}
			d.outcome = "declined"
			a.endPrompt(rg)
			a.reqUpdate(rg, func(l *requestLane) {
				l.prompt = nil
				l.setStateLocked("declined", "")
			})
			return transfer.Decision{Kind: transfer.DecisionDecline}
		case <-window.C:
			d.outcome = "expired"
			a.endPrompt(rg)
			a.reqUpdate(rg, func(l *requestLane) { l.missedAt = now() })
			return refuse(transfer.CodeExpired)
		case <-d.closed:
			// The visitor left while the owner decided. The engine hears the
			// close only once this returns (F-18), so Decide watches it itself.
			d.outcome = "left"
			a.endPrompt(rg)
			return refuse(transfer.CodeStopped)
		case <-p.stop:
			return refuse(transfer.CodeStopped)
		}
	}
}

// acceptRequestDrop is Accept's half of requestDecide, for the owner's Accept
// (prompted) and for a link made with Auto-accept on: the channel must still
// be open, then the drop's own folder is made, the 24 h cap is armed, Cancel
// drop is wired, and the lane goes to receiving with the wake hold. Nothing
// exists on disk for an Accept that met a closed channel.
func (a *App) acceptRequestDrop(rg uint64, p requestPairing, d *requestDrop, at time.Time, prompted bool) transfer.Decision {
	stopped := transfer.Decision{Kind: transfer.DecisionRefuse, Code: transfer.CodeStopped}
	select {
	case <-d.closed:
		d.outcome = "left"
		if prompted {
			// A prompt ended without a drop, which E-40 counts. The
			// automatic path showed none, so there is none to count.
			a.endPrompt(rg)
		}
		return stopped
	default:
	}
	folder, err := makeDropFolder(p.saveDir, p.label, at)
	if err != nil {
		a.attentionOff()
		return transfer.Decision{Kind: transfer.DecisionRefuse, Code: transfer.CodeWriteFailed}
	}
	rec := newDropRecord(quitDropPath(), p.label, d.files, folder, !prompted, &d.tally)
	if !a.setDropCancel(rg, d.cancelFunc(), rec) || !a.acceptDrop(rg, RequestResult{Files: d.files, Folder: folder, AutoAccepted: !prompted}) {
		_ = os.Remove(folder)
		return stopped
	}
	d.record = rec
	d.folder = folder
	d.auto = !prompted
	d.accepted.Store(true)
	d.cap = time.AfterFunc(requestDropCap, func() {
		d.capHit.Store(true)
		d.abort(transfer.CodeTimeLimit)
	})
	return transfer.Decision{Kind: transfer.DecisionAccept, OutputDir: folder}
}

// endRequestDrop maps how the receive ended to the lane's state (step 4). A
// drop that was accepted ends through endDrop, whatever rg is now: done, or
// stopped with a fixed code, and its folder removed when nothing was saved in
// it; a stopped one reports the bytes it saved (E-32). A pairing that made no
// drop reopens the room and waits again, stays declined, or stops on a
// refusal this side sent; one whose visitor failed the link key check counts
// toward the end of the link (unverifiedPairing).
func (a *App) endRequestDrop(rg uint64, sc *signaling.Client, d *requestDrop, err error) error {
	if d.accepted.Load() && errors.Is(err, transfer.ErrSenderLeft) && !d.ownerCancel.Load() {
		// The visitor left between Accept's own open check and the engine's:
		// nothing was claimed or acked. The empty folder goes, the wake hold
		// Accept took is released here (no endDrop: the link was not used),
		// and the link waits again as for any leave before a drop. Not when
		// the close was the owner's own Cancel drop, which can land in this
		// window while TO4 is sent inside Decide: that stop ends the drop
		// through endDrop below and uses the link up (review 1 R2).
		_ = os.Remove(d.folder)
		a.requestWakeRelease(rg)
		d.accepted.Store(false)
		d.outcome = "left"
		if d.auto {
			a.autoAbandoned(rg) // TO4 announced a drop that never started
		}
	}
	if d.accepted.Load() {
		state, code := "done", ""
		if err != nil {
			state, code = "stopped", d.stopCode(err)
		}
		res := d.tally.result(d.files, d.folder)
		res.NoNamedStreams = volumeLacksMark(d.folder)
		res.AutoAccepted = d.auto
		if state == "stopped" && res.Saved == 0 {
			removeEmptyDirs(d.folder) // empty folders only; anything in them stays
		}
		// A drop that still owned the lane goes to History through its own
		// snapshot, so its quit record goes; one a quit ended keeps it for the
		// next launch (A5-09).
		if a.endDrop(rg, state, code, &res) {
			d.record.clear()
		}
		if state == "stopped" {
			// E-32 (D-006): the files this drop saved under their final names
			// count toward the global stats, once, from here. The engine
			// reports only a receive that completes, so a done drop is
			// counted already and a stopped one by nothing else. After
			// endDrop, so a slow stats server never holds the view back.
			transfer.ReportStats(d.statsURL, res.Bytes)
		}
		return err
	}
	if !a.requestActive(rg) {
		return err
	}
	var refused *transfer.RefusedError
	switch {
	// The link key check's two endings come first, because each also reads as a
	// case below: the host's refusal as a refusal that uses the link up, the
	// visitor's own frame as a visitor that left. This side's unreadable
	// certificates say nothing about the visitor, so they count nothing.
	case errors.Is(err, transfer.ErrKeyCheckUnavailable):
		return a.reopenRequest(rg, sc, "setup-failed", err)
	case errors.Is(err, transfer.ErrSenderNotConfirmed):
		return a.unverifiedPairing(rg, sc, err)
	case d.outcome == "declined":
		return err // the owner picks Keep waiting or Close link
	case d.outcome == "expired":
		return a.reopenRequest(rg, sc, "", err) // missedAt is set (W10)
	case d.outcome == "left", errors.Is(err, transfer.ErrSenderLeft):
		return a.reopenRequest(rg, sc, "visitor-left", err)
	case d.openExpired.Load():
		return a.reopenRequest(rg, sc, "setup-failed", err) // E-35
	case errors.As(err, &refused) && refused.Code != "":
		// This side refused before anything was accepted (the limits, or a
		// drop folder that could not be made): the link is used up.
		res := d.tally.result(d.files, "")
		a.endDrop(rg, "stopped", string(refused.Code), &res)
		return err
	case d.peerAbort.Load(), channelClosed(d.closed):
		// The visitor stopped before anything was accepted, in its own words
		// or with a bare close: nothing was agreed, so the link waits again.
		return a.reopenRequest(rg, sc, "visitor-left", err)
	case !d.incoming.Load():
		// No first metadata ever arrived (the idle watchdog), or the visitor
		// speaks a protocol this side cannot: the sender could not connect.
		return a.reopenRequest(rg, sc, "setup-failed", err)
	}
	res := d.tally.result(d.files, "")
	a.endDrop(rg, "stopped", "unknown", &res)
	return err
}

// unverifiedPairing ends a pairing whose visitor failed the link key check. The
// engine stopped it before Decide, so nothing was asked and nothing exists on disk,
// and no prompt, toast, flash or title follows (D9): the link waits again and says
// so (W15), until the requestUnverifiedCap-th of them on this link ends it (X7). The
// count changes only inside reqUpdate; the socket goes after it, because
// releaseRequestSocket takes the lane lock and writes to the network.
func (a *App) unverifiedPairing(rg uint64, sc *signaling.Client, err error) error {
	ended := false
	if !a.reqUpdate(rg, func(l *requestLane) {
		l.unverified++
		// W13 outranks W15 only while it is true: this reads the two prompts' ages again,
		// or two that ended hours ago would hide what just happened.
		l.suggestClose = l.pruneEndsLocked(&l.promptEnds)
		if l.unverified >= requestUnverifiedCap {
			ended = true
			l.route = ""
			l.endLocked("ended", "unverified")
		}
	}) {
		return err
	}
	if ended {
		// Unsealed first: this pairing sealed the room, and closing a sealed room leaves
		// a used marker, so the next visitor would read that a link nobody used has been
		// used. Closing it open forgets it, and they read that it has ended.
		_ = sc.RequestReopen()
		a.releaseRequestSocket(sc, true)
		return err
	}
	return a.reopenRequest(rg, sc, "unverified", err)
}

// volumeLacksMark reports whether files saved under dir cannot carry the
// Windows downloaded-file mark, which is what makes Windows warn when a file
// is opened (H7 S-7). Only a volume that positively says it keeps named
// streams carries it: one that says no, and one that could not be asked, lack
// it, so the Done view keeps its not-scanned line rather than hide it on a
// guess.
func volumeLacksMark(dir string) bool {
	carries, known := volumeMark(dir)
	return !known || !carries
}

// volumeMark asks whether files saved under dir can carry the downloaded-file
// mark; known is false when the volume could not be asked, so an Auto-accept
// prompt says Floe could not check the drive rather than that Windows cannot
// mark files on it (W3 R2-08). The question is a handle open on the volume,
// which a share that stops answering holds for the SMB timeout, so it is asked
// on its own goroutine and waited for only requestVolumeStreamsBound: a
// question that outlasts the bound has no answer. The answer channel has room
// for the late reply, so the goroutine ends on its own and the reply is
// dropped; it touches no lane state.
func volumeMark(dir string) (carries, known bool) {
	type answer struct {
		carries bool
		err     error
	}
	ask := requestVolumeStreamsFn // read here, so a later swap cannot race the goroutine
	reply := make(chan answer, 1)
	go func() {
		carries, err := ask(dir)
		reply <- answer{carries, err}
	}()
	bound := time.NewTimer(requestVolumeStreamsBound)
	defer bound.Stop()
	select {
	case a := <-reply:
		if a.err != nil {
			return false, false
		}
		return a.carries, true
	case <-bound.C:
		return false, false
	}
}

// stopCode is the fixed code for an accepted drop that ended in err: the
// owner's Cancel drop, the 24 h cap, a file that could not be moved into
// place, a refusal this side sent, an abort the visitor sent in its own words
// (the only code that blames the sender, E-42), or unknown (ST14) for every
// engine error that no peer frame explains. The visitor's own code, if it sent
// one, never picks the owner's copy.
func (d *requestDrop) stopCode(err error) string {
	var commit *transfer.CommitError
	var refused *transfer.RefusedError
	switch {
	case d.ownerCancel.Load():
		return string(transfer.CodeStopped)
	case d.capHit.Load():
		return string(transfer.CodeTimeLimit)
	case errors.As(err, &commit):
		return string(transfer.CodeSaveBlocked)
	case errors.As(err, &refused) && refused.Code != "":
		return string(refused.Code)
	case d.peerAbort.Load():
		return "peer-abort"
	}
	return "unknown"
}

// channelClosed reports whether ch has closed, without waiting.
func channelClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// drainSignals empties sc.Signal without blocking and takes one PeerLeft push,
// at the start of each pairing: a previous visitor's trickled candidates must
// never reach this visitor's connection (E-39), and a previous visitor's leave
// must not end this visitor's setup at once now that setup watches PeerLeft
// (S1-ENG-11). It returns how many signals it dropped.
func drainSignals(sc *signaling.Client) int {
	n := dropSignals(sc)
	select {
	case <-sc.PeerLeft:
	default:
	}
	return n
}

// dropSignals empties sc.Signal without blocking and returns how many it
// dropped; it leaves PeerLeft alone.
func dropSignals(sc *signaling.Client) int {
	n := 0
	for {
		select {
		case <-sc.Signal:
			n++
		default:
			return n
		}
	}
}

// requestLimits is the drop's ReceiveLimits: the request link's layer 2
// (10,000 files, the 2 GiB reserve, the name hook, the host relay check) and
// E-36's five-minute commit retry.
func requestLimits() *transfer.ReceiveLimits {
	return &transfer.ReceiveLimits{
		MaxFiles:        requestMaxFiles,
		FreeReserve:     requestFreeReserve,
		BlockShellTypes: true,
		HostRelayCheck:  true,
		CommitRetry:     requestCommitRetry,
	}
}

// promptBase is the save folder's own name for the prompt's folder line (P3),
// or the volume itself for a drive or share root: filepath.Base of a root is a
// bare separator, which drew "\Acme 2026-10-08 1405" for Save to D:\ (deep QA
// A2-05). The volume keeps its separator so the join reads "D:\Acme ...".
func promptBase(saveDir string) string {
	base := filepath.Base(saveDir)
	if base == string(filepath.Separator) {
		if v := filepath.VolumeName(saveDir); v != "" {
			return v + string(filepath.Separator)
		}
	}
	return base
}

// requestPromptFor builds the Accept prompt from numbers and host values only
// (OD-04, Q-C7): the visitor's counts, this PC's folder, clock and free space,
// and warning codes. in.FirstName is never read.
//
// The codes are low-space and relay-over-cap. There is none for a first file
// past the save drive's largest file (FAT32's 4 GiB): the engine refuses that
// file before OnIncoming and Decide (layer 1's checkAnnouncedSize, with the
// same volume question through the same folder), so no prompt for it is ever
// built, and a warning here was a line no drop could show. A later file over
// the limit is refused at its own metadata. Do not add the code back without
// moving the engine's check behind Decide.
func requestPromptFor(p requestPairing, in transfer.IncomingInfo, route string, now time.Time) RequestPrompt {
	pr := RequestPrompt{
		Files:      in.Files,
		TotalBytes: in.TotalBytes,
		Folder:     filepath.Join(promptBase(p.saveDir), dropFolderName(p.label, now)),
		AnswerBy:   now.Add(requestDecideWindow).UnixMilli(),
	}
	// The drop folder does not exist yet, so the volume is asked through the
	// nearest folder that does.
	if dir := nearestDir(p.saveDir); dir != "" {
		if free, err := requestDiskFreeFn(dir); err == nil && free >= 0 {
			pr.FreeBytes, pr.freeKnown = free, true
			if free-in.TotalBytes < requestFreeReserve {
				pr.Warnings = append(pr.Warnings, "low-space")
			}
		}
	}
	// A relay route counts whatever chose it, Hide my IP or a network with no
	// direct path, so the frontend's line for this code (P6) names the relay
	// limit and never the setting.
	if (route == "relay" || p.hideIP) && in.TotalBytes > transfer.RelaySizeLimit {
		pr.Warnings = append(pr.Warnings, "relay-over-cap")
	}
	return pr
}

// nearestDir is dir, or its nearest parent that exists, or "".
func nearestDir(dir string) string {
	if dir == "" {
		return "" // filepath.Clean("") is ".", the working directory
	}
	for d := filepath.Clean(dir); ; {
		if dirExists(d) {
			return d
		}
		parent := filepath.Dir(d)
		if parent == d {
			return ""
		}
		d = parent
	}
}

// dropTally counts an accepted drop's committed files for its result.
// OnFileDone feeds it on the receive loop; the cancel and the 24 h cap read
// the saved count from their own goroutines, hence the lock.
type dropTally struct {
	mu       sync.Mutex
	saved    int
	bytes    int64
	verified int
	renamed  int
	names    []string
	sizes    []int64
}

// add records one committed file. SavedName is the engine's on-disk name,
// relative to the drop folder. Renamed is the name hook's own answer: a name
// that merely ends in .floe-blocked may be the visitor's own choice, which
// the hook left alone, so the suffix never counts (A2-04).
func (t *dropTally) add(d transfer.FileDone) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.saved++
	t.bytes += d.Bytes
	if d.Verified {
		t.verified++
	}
	if d.Renamed {
		t.renamed++
	}
	if len(t.names) < requestResultNames {
		t.names = append(t.names, d.SavedName)
		// The committed, verified bytes: this side's own fact, never the
		// visitor's claim.
		t.sizes = append(t.sizes, d.Bytes)
	}
}

func (t *dropTally) savedCount() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.saved
}

// result is the drop's RequestResult: files is the visitor's announced count,
// folder the drop's own folder.
func (t *dropTally) result(files int, folder string) RequestResult {
	t.mu.Lock()
	defer t.mu.Unlock()
	return RequestResult{
		Files: files, Saved: t.saved, Bytes: t.bytes, Verified: t.verified, Renamed: t.renamed,
		Folder: folder, Names: append([]string{}, t.names...), Sizes: append([]int64{}, t.sizes...),
	}
}

// throttleProgress forwards progress at most once per every, and always a
// file's final update, like recv:progress in receiveByCode.
func throttleProgress(every time.Duration, now func() time.Time, emit func(transfer.Progress)) func(transfer.Progress) {
	var last time.Time
	return func(p transfer.Progress) {
		t := now()
		if !last.IsZero() && t.Sub(last) < every && p.FileBytes < p.FileSize {
			return
		}
		last = t
		emit(p)
	}
}

// dataMessage is pion's DataChannelMessage by shape; see watchAbortFrames.
type dataMessage = struct {
	IsString bool
	Data     []byte
}

// controlFrameMax is the engine's control-frame cap (transfer's
// controlMsgMax): a longer string is prose to the engine, never an abort.
const controlFrameMax = 1000

// watchAbortFrames sits between the data channel's pump (peer.Early) and the
// receive loop and hands every message on, in order, noting in saw whether the
// visitor sent an incompatible frame: an abort in its own words, the one peer
// frame that makes a stop the sender's (peer-abort, ST11, E-42). Only the
// frame's type is read; the reason it carries never leaves isAbortFrame. The
// closed channel it returns closes once the data channel has closed AND every
// message queued before the close was handed on, so the receive loop, which
// prefers queued messages to a close, still sees them all. quit stops it once
// the receive has returned.
//
// Its queue is bounded like the pump's, by count and by bytes (F2-01): while
// Decide holds the loop, a visitor's frames, at any size it picks, used to
// fill cap(in) slots here too, 1 GiB of 4 MiB frames on top of the pump's own.
// Floe-sized frames meet only the count, so the lookahead is what it was.
//
// Generic over the message type because naming pion's type here would make
// pion a direct requirement of desktop/go.mod, which reaches the released
// floe binary through the workspace (see requireRelay); the constraint still
// pins the shape at compile time.
func watchAbortFrames[M ~dataMessage](in <-chan M, closed, quit <-chan struct{}, saw *atomic.Bool) (<-chan M, <-chan struct{}) {
	out := peer.NewFrameQueue(cap(in), peer.EarlyBufferBytes, func(m M) int { return len(dataMessage(m).Data) })
	outClosed := make(chan struct{})
	pass := func(m M) bool {
		if dm := dataMessage(m); dm.IsString && isAbortFrame(dm.Data) {
			saw.Store(true)
		}
		return out.Send(m, quit)
	}
	go func() {
		for {
			select {
			case m := <-in:
				if !pass(m) {
					return
				}
			case <-closed:
				for {
					select {
					case m := <-in:
						if !pass(m) {
							return
						}
					default:
						close(outClosed)
						return
					}
				}
			case <-quit:
				return
			}
		}
	}()
	return out.C(), outClosed
}

// isAbortFrame reports whether a text frame from the visitor is an
// incompatible frame, the way the engine classifies control frames: at most
// controlFrameMax bytes, a JSON object, "type" read by its exact key.
func isAbortFrame(data []byte) bool {
	if len(data) > controlFrameMax {
		return false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return false
	}
	var typ string
	return json.Unmarshal(fields["type"], &typ) == nil && typ == "incompatible"
}

// isRequestLinkPaste reports whether a receive failed because the input was a
// browser-only request or drop link (code.ErrRequestLink, code.ErrDropLink).
// Both errors carry the one approved sentence (CP2). The frontend refuses these
// before calling ReceiveByCode; this is the defense in depth behind it.
func isRequestLinkPaste(err error) bool {
	return errors.Is(err, code.ErrRequestLink) || errors.Is(err, code.ErrDropLink)
}
