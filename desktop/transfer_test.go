package main

// The pieces of a send or a receive that need no peer (transfer.go): the
// text-send staging file and the relay gate behind Hide my IP. Below them, the
// request drop (runRequestDrop) against an in-process visitor.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jannskiee/floe/cli/engine/code"
	"github.com/jannskiee/floe/cli/engine/linkkey"
	"github.com/jannskiee/floe/cli/engine/peer"
	"github.com/jannskiee/floe/cli/engine/signaling"
	"github.com/jannskiee/floe/cli/engine/transfer"
)

// TestWriteTextTemp verifies the text-send staging: exact content round-trip,
// the fixed message.txt name the receiver will see, and cleanup removing the
// temp directory.
func TestWriteTextTemp(t *testing.T) {
	const text = "hello floe\nline two · unicode ✓"

	path, cleanup, err := writeTextTemp(text)
	if err != nil {
		t.Fatalf("writeTextTemp: %v", err)
	}

	if got := filepath.Base(path); got != "message.txt" {
		t.Errorf("file name = %q, want message.txt", got)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if string(got) != text {
		t.Errorf("content = %q, want %q", got, text)
	}

	cleanup()
	if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
		t.Errorf("cleanup did not remove the temp dir")
	}
}

// TestQuitSweepsTextStaging (A3-B6): a text note's staging folder holds the
// note in plain text, and only the send goroutine's deferred cleanup removed
// it. Close Floe? does not wait for that goroutine, so a quit during a text
// send left floe-text-* in %TEMP%, and the startup sweep took floe-paste-*
// only. The shutdown hook now removes it, and so does the next launch.
func TestQuitSweepsTextStaging(t *testing.T) {
	path, _, err := writeTextTemp("a note that must not outlive Floe")
	if err != nil {
		t.Fatal(err)
	}
	pasteDir, err := os.MkdirTemp("", "floe-paste-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(pasteDir) })

	(&App{wake: &wakeGuard{}, notifyFn: func(string, string) {}}).shutdown(context.Background())
	if _, err := os.Stat(filepath.Dir(path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the text staging folder outlived the quit: %v", err)
	}

	// The launch after a quit that could not remove it.
	left, err := os.MkdirTemp("", "floe-text-")
	if err != nil {
		t.Fatal(err)
	}
	sweepStagingTemps()
	if _, err := os.Stat(left); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the startup sweep left a text staging folder: %v", err)
	}
	if _, err := os.Stat(pasteDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the startup sweep left a paste staging folder: %v", err)
	}
}

// TestRequireRelay pins the transfer-time half of issue #281. Hide my IP forces
// the relay path, so without a TURN URL in the list the attempt gathers no
// usable candidate and dies about thirty seconds later as a generic timeout,
// which errors.ts turns into advice about both devices being online.
//
// The first case is the one a careless implementation breaks: a STUN-only
// server is a perfectly good server when the switch is off, and must not be
// refused.
func TestRequireRelay(t *testing.T) {
	cases := []struct {
		name      string
		hideIP    bool
		hasRelay  bool
		degraded  bool
		wantError error
	}{
		{"a relay-less server is fine with the switch off", false, false, false, nil},
		{"a relay-less server is refused with the switch on", true, false, false, errNoRelay},
		{"a relay-capable server is fine with the switch on", true, true, false, nil},
		{"a relay-capable server is fine with the switch off", false, true, false, nil},
		// The list this side is holding is the STUN-only fallback, so "no relay"
		// is this side's guess rather than the server's answer. Blaming the
		// server's configuration would be a confident guess at a wrong cause,
		// and the usual causes (a wrong address, an un-proxied /api/, the TURN
		// endpoint's rate limiter) are all things the reader can act on.
		{"a list that could not be read does not blame the server", true, false, true, errRelayUnknown},
		// Degraded but a relay somehow present cannot happen through
		// ice.FetchDetail today, since the fallback is STUN only. Pinned so a
		// future fallback with a relay in it does not silently start refusing.
		{"degraded is irrelevant once a relay is in the list", true, true, true, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := requireRelay(tc.hideIP, tc.hasRelay, tc.degraded)
			if !errors.Is(err, tc.wantError) {
				t.Fatalf("requireRelay(%v, %v, %v) = %v, want %v",
					tc.hideIP, tc.hasRelay, tc.degraded, err, tc.wantError)
			}
			if err == nil {
				return
			}
			// The message has to name the switch, or it is the same
			// unactionable failure in different words.
			if !strings.Contains(err.Error(), "Hide my IP") {
				t.Errorf("error %q does not name the setting to turn off", err)
			}
			// errors.ts matches on these words to pass the sentence through
			// verbatim; see its PASSTHROUGH list (D-167).
			if !strings.Contains(err.Error(), "Hide my IP needs a relay") && !strings.Contains(err.Error(), "relay details for Hide my IP") {
				t.Errorf("error %q lost the clause errors.ts anchors on", err)
			}
		})
	}
}

// TestNotActiveNamesACodeOrALink: a receive that took the first seat of its
// room says so in words that fit both ways in. In practice the input was a
// pasted link whose sender had left (a spent code answers not found before any
// join), so "this code" named something the person never had. The CLI prints
// the same sentence. errors.ts passes it through by these leading words.
func TestNotActiveNamesACodeOrALink(t *testing.T) {
	if got, want := errNotActive.Error(), "this code or link is no longer active; ask the sender for a new one"; got != want {
		t.Fatalf("errNotActive = %q, want %q", got, want)
	}
}

// TestReceiverWaitEndTellsALostServerFromAPeerThatLeft: while a send waits for
// its receiver, the push that ends the wait is the signaling socket closing
// far more often than a peer leaving, since no peer has arrived yet. The two
// are told apart the way the engine's own setup waits tell them (Down closes
// before the read loop's PeerLeft push), and each gets the sentence the app
// already has for it: the engine's ErrSignalingLost, which errors.ts shows as
// "Can't reach the server", and the receiver-left sentence for a peer the
// server reported gone.
// TestRoleWaitEndTellsALostServer: the wait for a role ends on PeerLeft only
// when the signaling socket closes (nobody else is in the room yet), so it says
// the connection to the server was lost (errors.ts: "Can't reach the server")
// and not "connection closed", which errors.ts reads as a transfer that dropped.
func TestRoleWaitEndTellsALostServer(t *testing.T) {
	sc := &signaling.Client{Down: make(chan struct{})}
	close(sc.Down)
	if err := roleWaitEnd(sc); !errors.Is(err, peer.ErrSignalingLost) {
		t.Fatalf("a lost socket during the role wait: %v, want peer.ErrSignalingLost", err)
	}
	sc = &signaling.Client{Down: make(chan struct{})}
	if err := roleWaitEnd(sc); err == nil || errors.Is(err, peer.ErrSignalingLost) {
		t.Fatalf("a PeerLeft with the socket open: %v, want the plain close", err)
	}
}

func TestReceiverWaitEndTellsALostServerFromAPeerThatLeft(t *testing.T) {
	t.Run("the sentences", func(t *testing.T) {
		sc := &signaling.Client{Down: make(chan struct{})}
		if err := receiverWaitEnd(sc); !errors.Is(err, errReceiverLeft) || err.Error() != "peer disconnected before connecting" {
			t.Fatalf("a peer the server reported gone: %v", err)
		}
		close(sc.Down)
		if err := receiverWaitEnd(sc); !errors.Is(err, peer.ErrSignalingLost) {
			t.Fatalf("a lost socket: %v, want peer.ErrSignalingLost", err)
		}
		// errors.ts anchors on these words ('lost before the peer connected').
		if !strings.Contains(peer.ErrSignalingLost.Error(), "lost before the peer connected") {
			t.Fatalf("the engine sentence %q lost the words errors.ts matches", peer.ErrSignalingLost)
		}
	})
	// Over a real socket: the server reports a peer gone, then goes away itself.
	t.Run("a socket", func(t *testing.T) {
		f := newFakeSignalServer(t)
		sc, err := signaling.Connect(f.url())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(sc.Close)
		if err := sc.JoinRoom("6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f"); err != nil {
			t.Fatal(err)
		}
		select {
		case <-sc.Role:
		case <-time.After(10 * time.Second):
			t.Fatal("no role")
		}
		f.mu.Lock()
		conn := f.conns[0]
		f.mu.Unlock()
		conn.send(map[string]string{"type": "peer-disconnected"})
		select {
		case <-sc.PeerLeft:
		case <-time.After(10 * time.Second):
			t.Fatal("no PeerLeft for peer-disconnected")
		}
		if err := receiverWaitEnd(sc); !errors.Is(err, errReceiverLeft) {
			t.Fatalf("after peer-disconnected: %v, want the receiver-left sentence", err)
		}
		f.dropAll()
		select {
		case <-sc.PeerLeft:
		case <-time.After(10 * time.Second):
			t.Fatal("no PeerLeft for the closed socket")
		}
		if err := receiverWaitEnd(sc); !errors.Is(err, peer.ErrSignalingLost) {
			t.Fatalf("after the server closed the socket: %v, want peer.ErrSignalingLost", err)
		}
	})
}

// scriptedSignalServer answers /api/turn-credentials with the loopback STUN
// list and hands every /ws socket to handle, which plays the server's part.
func scriptedSignalServer(t *testing.T, handle func(c *websocket.Conn)) string {
	t.Helper()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/turn-credentials", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(localTurnBody))
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		handle(c)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv.URL
}

// limitedSignalServer closes every /ws socket with 1008 and the server's own
// reason, which is what a Floe server does to a connection past its
// per-network limit (server.js checkRateLimit, 30 a minute by default). A
// real server closes at once, so the join-room write races the close; with
// afterJoin the close waits for the join, so the wait for a role sees it.
func limitedSignalServer(t *testing.T, afterJoin bool) string {
	return scriptedSignalServer(t, func(c *websocket.Conn) {
		if afterJoin {
			_, _, _ = c.ReadMessage()
		}
		_ = c.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "Rate limit exceeded"),
			time.Now().Add(time.Second))
		time.Sleep(200 * time.Millisecond)
	})
}

// receiveByLinkAt runs a code receive of a room link on server, which no
// test server here ever seats, and returns its error.
func receiveByLinkAt(t *testing.T, server string) error {
	t.Helper()
	a := &App{wake: &wakeGuard{}, notifyFn: func(string, string) {}, cfg: appConfig{Server: server}}
	_, err := a.ReceiveByCode(server+"/#room=6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f", t.TempDir(), false, false)
	if err == nil {
		t.Fatal("ReceiveByCode succeeded")
	}
	return err
}

// TestTurnedAwayConnectionHasItsOwnSentence (A8b-B1): a connection the server
// turns away right after the upgrade reads as that, not as a lost server or
// a dropped transfer. Nothing had started, and waiting a minute is the fix.
func TestTurnedAwayConnectionHasItsOwnSentence(t *testing.T) {
	for _, afterJoin := range []bool{false, true} {
		err := receiveByLinkAt(t, limitedSignalServer(t, afterJoin))
		if !strings.Contains(err.Error(), "the server turned this connection away") {
			t.Fatalf("afterJoin=%v: error = %q, want the turned-away sentence", afterJoin, err.Error())
		}
	}
}

// TestServerErrorFrameKeepsTheServersWordsOut (A8b-B2): an error frame on the
// join is the signaling server's text, unbounded, and on a self-hosted server
// whatever that server sends. errors.ts used to hide all of it behind one
// rule, "The server is busy, try again in a minute", which no Floe server
// could trigger: it sends an error frame here only for a malformed room id.
// That one keeps its words, which errors.ts reads as an incomplete link; any
// other frame becomes one fixed sentence with none of the server's words.
func TestServerErrorFrameKeepsTheServersWordsOut(t *testing.T) {
	answer := func(msg string) string {
		return scriptedSignalServer(t, func(c *websocket.Conn) {
			_, _, _ = c.ReadMessage()
			_ = c.WriteJSON(map[string]string{"type": "error", "message": msg})
			time.Sleep(200 * time.Millisecond)
		})
	}
	hostile := "<b>busy</b> visit example.invalid " + strings.Repeat("x", 4096)
	err := receiveByLinkAt(t, answer(hostile))
	if strings.Contains(err.Error(), "example.invalid") || strings.Contains(err.Error(), "busy") || len(err.Error()) > 200 {
		t.Fatalf("the server's words reached the error: %q", cutForLog(err.Error()))
	}
	if err.Error() != "the server answered with an error this version of Floe does not know" {
		t.Fatalf("error = %q, want the fixed sentence", cutForLog(err.Error()))
	}
	if err := receiveByLinkAt(t, answer("Invalid room ID")); err.Error() != "server error: Invalid room ID" {
		t.Fatalf("a malformed room id: %q, want the words errors.ts maps", err.Error())
	}
}

// TestSendEndHandsAPeerStopOverBare (A8b-B3): a receiver's coded stop reaches
// the status line as the engine's fixed sentence about the other side, not
// behind "transfer failed: ", which read as this side's own failure; the
// relay cap keeps its two forms and every other error keeps the wrapper.
func TestSendEndHandsAPeerStopOverBare(t *testing.T) {
	for _, code := range transfer.RefusalCodes {
		stop := &transfer.PeerStoppedError{Code: code}
		if got := sendEnd(stop, false, false); got.Error() != stop.Error() {
			t.Errorf("%s: %q, want the bare %q", code, got.Error(), stop.Error())
		}
	}
	if got := sendEnd(&transfer.PeerStoppedError{Code: transfer.CodeStopped}, true, false).Error(); got != "They stopped this drop." {
		t.Errorf("code stopped with Hide my IP on: %q", got)
	}
	if got := sendEnd(errors.New("connection closed mid-transfer"), false, false).Error(); got != "transfer failed: connection closed mid-transfer" {
		t.Errorf("any other error: %q, want it wrapped", got)
	}
	capped := fmt.Errorf("transfer blocked: %w", transfer.ErrRelayOverLimit)
	if got := sendEnd(capped, false, false); got != capped {
		t.Errorf("the relay cap with Hide my IP off: %q, want it unchanged", got)
	}
	if got := sendEnd(capped, true, false).Error(); !strings.HasSuffix(got, ". Turn off Hide my IP to send larger files") || strings.HasPrefix(got, "transfer failed") {
		t.Errorf("the relay cap with Hide my IP on: %q", got)
	}
}

// cutForLog keeps a failure message short when it would quote a long string.
func cutForLog(s string) string {
	if len(s) > 120 {
		return s[:120] + "..."
	}
	return s
}

// requestLinkPasteLinks are the browser-only link shapes a person may paste
// into Receive > CODE by mistake: request links on floe.one, on the local dev
// pair and on a self-hosted base path, one without its scheme (X1 of
// FT-LINK-ECHO-F2, which used to go to the server as a code lookup), and the
// Stage 2 drop shapes. Resolving them is local, so these tests make no network
// call, and the server is a counting stub (codeAPIStub) that proves it.
var requestLinkPasteLinks = []string{
	"https://floe.one/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f",
	"http://localhost:3000/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f",
	"https://files.example.com/floe/r/Xk3p9Q0aB1c/#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f",
	"floe.one/r/Xk3p9Q0aB1c#6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f",
	"https://floe.one/d/aBcD1234#k=s3cr3t",
	"https://floe.one/drop/aBcD1234",
}

// codeAPIStub is the paste tests' signaling server: it counts every request
// and answers 404. A bare &App{} would resolve against the compiled default,
// the production server, so a paste that regressed to a code lookup would
// reach it from a unit test; this keeps every request on this machine.
func codeAPIStub(t *testing.T) (server string, hits *atomic.Int32) {
	t.Helper()
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv.URL, &n
}

// TestReceiveByCodeMapsRequestLink: a pasted request or drop link comes back as
// the one approved sentence (CP2), not as "could not resolve" wrapped around
// the pasted text, which quoted the link, room id included, into the status
// line. No paste reaches the server.
func TestReceiveByCodeMapsRequestLink(t *testing.T) {
	const cp2 = "That is a request link for sending files to someone. Open it in a web browser."
	server, hits := codeAPIStub(t)
	for _, link := range requestLinkPasteLinks {
		a := &App{wake: &wakeGuard{}, notifyFn: func(string, string) {}, cfg: appConfig{Server: server}}
		_, err := a.ReceiveByCode(link, t.TempDir(), false, false)
		if err == nil {
			t.Fatalf("%s: ReceiveByCode succeeded", link)
		}
		if err.Error() != cp2 {
			t.Errorf("%s: error = %q, want the CP2 sentence", link, err.Error())
		}
		if strings.Contains(err.Error(), "aBcD1234") || strings.Contains(err.Error(), "Xk3p9Q0aB1c") || strings.Contains(err.Error(), "6f1c2b9e") {
			t.Errorf("%s: the error quotes the pasted link: %q", link, err.Error())
		}
	}
	if n := hits.Load(); n != 0 {
		t.Errorf("pasted links made %d requests to the server, want 0", n)
	}
}

// W3 R2-05: Floe Desktop 0.2.12 took a code-receive folder written without
// its drive, or relative to a drive's current folder, resolved it against the
// current drive, and saved it. A code receive keeps taking both forms; only
// Make link refuses them (D-177). The pasted request link makes the receive
// stop after the folder is made and before any network call.
func TestReceiveByCodeKeepsTheFolderForms0212Took(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("a folder without its drive is a Windows form")
	}
	server, hits := codeAPIStub(t)
	tmp := t.TempDir()
	t.Chdir(tmp)
	vol := filepath.VolumeName(tmp)
	forms := []func(want string) string{
		func(want string) string { return want[len(vol):] },
		func(want string) string { return `"` + want[len(vol):] + `"` },
		func(want string) string { return vol + filepath.Base(want) },
	}
	for i, form := range forms {
		want := filepath.Join(tmp, fmt.Sprintf("Floe-%d", i))
		in := form(want)
		a := &App{wake: &wakeGuard{}, notifyFn: func(string, string) {}, cfg: appConfig{Server: server}}
		_, err := a.ReceiveByCode(requestLinkPasteLinks[0], in, false, false)
		if err == nil || strings.Contains(err.Error(), "not a full folder path") {
			t.Errorf("%q: error %v, want the folder taken and the pasted link refused", in, err)
		}
		if fi, statErr := os.Stat(want); statErr != nil || !fi.IsDir() {
			t.Errorf("%q: %s was not made (%v)", in, want, statErr)
		}
	}
	if n := hits.Load(); n != 0 {
		t.Errorf("made %d requests to the server, want 0", n)
	}
}

// W3 R2-11, the code-receive half of 3045b89: a relative folder lands under
// the home folder, never under the working directory (the install folder of
// the installed build, the app's own folder).
func TestReceiveByCodeResolvesARelativeFolderUnderHome(t *testing.T) {
	server, _ := codeAPIStub(t)
	home, cwd := t.TempDir(), t.TempDir()
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)
	t.Chdir(cwd)
	a := &App{wake: &wakeGuard{}, notifyFn: func(string, string) {}, cfg: appConfig{Server: server}}
	_, _ = a.ReceiveByCode(requestLinkPasteLinks[0], filepath.Join("Downloads", "Floe"), false, false)
	if fi, err := os.Stat(filepath.Join(home, "Downloads", "Floe")); err != nil || !fi.IsDir() {
		t.Errorf("the folder was not made under home: %v", err)
	}
	if entries, err := os.ReadDir(cwd); err != nil || len(entries) != 0 {
		t.Errorf("the working directory holds %d entries (%v), want none", len(entries), err)
	}
}

// TestReceiveByCodeRequestLinkSendsNoToast: a pasted request link is a mix-up
// the status line explains, not a failed transfer, so the "receive failed"
// toast must not fire for it.
func TestReceiveByCodeRequestLinkSendsNoToast(t *testing.T) {
	var got []string
	server, _ := codeAPIStub(t)
	a := &App{wake: &wakeGuard{}, notifyFn: func(title, body string) { got = append(got, title+"|"+body) }, cfg: appConfig{Server: server}}
	for _, link := range requestLinkPasteLinks {
		if _, err := a.ReceiveByCode(link, t.TempDir(), false, false); err == nil {
			t.Fatalf("%s: ReceiveByCode succeeded", link)
		}
	}
	if len(got) != 0 {
		t.Errorf("pasted request links toasted %d times: %v", len(got), got)
	}
}

// ---- The request drop (S1-DSK-03b): runRequestDrop over real pion ---------
//
// Every test below pairs the lane with an in-process visitor through the fake
// signaling server of requestlink_test.go, over real pion on this machine:
// the fake's ICE list is one STUN URL on the loopback discard port, so no test
// reaches a public server, and its stats endpoint only counts. The visitor is
// either the real engine sender or a raw one that writes wire frames itself.

// pairingFake is a fake server whose ICE list keeps every pairing on this
// machine (every fake's default since review 2b N4; kept for its name).
func pairingFake(t *testing.T) *fakeSignalServer {
	t.Helper()
	return newFakeSignalServer(t)
}

// dropApp is a lane on a pairing fake with a link waiting. before runs on the
// App before Make link, while no lane goroutine exists yet, so a test can set
// a switch or a seam there without racing the lane. room is the link's room id
// and key together, read off the link the way a visitor reads it.
func dropApp(t *testing.T, before func(a *App)) (a *App, rec *snapRecorder, f *fakeSignalServer, room *transfer.KeyCheck, base string) {
	t.Helper()
	return dropAppWith(t, false, before)
}

// dropAppWith is dropApp for a link made with the given Auto-accept switch
// (D-173): false, what every older caller makes, asks for every drop.
func dropAppWith(t *testing.T, autoAccept bool, before func(a *App)) (a *App, rec *snapRecorder, f *fakeSignalServer, room *transfer.KeyCheck, base string) {
	t.Helper()
	f = pairingFake(t)
	a, rec = laneApp(t, f)
	if before != nil {
		before(a)
	}
	base = filepath.Join(t.TempDir(), "Floe requests")
	a.MakeRequestLink("Acme footage", base, "24h", autoAccept)
	s := waitState(t, a, 10*time.Second, "waiting")
	return a, rec, f, linkRoom(t, s.Link), base
}

// linkRoom reads the room id and the key out of a request link, as a visitor
// does. The parser's errors are fixed text, so failing on one prints no key.
func linkRoom(t *testing.T, link string) *transfer.KeyCheck {
	t.Helper()
	parsed, err := code.ParseRequestLink(link)
	if err != nil {
		t.Fatalf("the link does not parse: %v", err)
	}
	if !parsed.HasKey {
		t.Fatal("the link carries no key")
	}
	return &transfer.KeyCheck{Key: parsed.Key, RoomID: parsed.RoomID}
}

// visitorProof is what connectAsync sends as soon as the channel is open.
type visitorProof int

const (
	proofHonest visitorProof = iota // the proof of a visitor holding the whole link
	proofNone                       // nothing: the test sends what it means to
	proofBad                        // an honest proof under another key, the only lie LinkKeyProof can tell
)

// testVisitor is the other end of a drop: a request-join socket, then a peer
// connection that answers the host's offer. The data channel is reached only
// through closures, so no pion type is named here (see requireRelay).
type testVisitor struct {
	sc        *signaling.Client
	conn      *peer.Connection
	early     *peer.Early
	sendText  func(string) error
	sendBin   func([]byte) error
	closeDC   func() error
	sendFiles func(paths []string, o transfer.SendOptions) error

	kc     *transfer.KeyCheck // the link's room id and key, from joinVisitor
	proves visitorProof       // set before connect; the zero value proves the key
	// proofOf builds a proof on this connection, for a test that writes its own
	// frames. fileSender is which side of the transfer this visitor is playing.
	proofOf func(kc transfer.KeyCheck, fileSender bool) ([]byte, error)
}

// joinVisitor takes the visitor seat of room.
func joinVisitor(t *testing.T, f *fakeSignalServer, room *transfer.KeyCheck) *testVisitor {
	t.Helper()
	sc, err := signaling.Connect(f.url())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sc.Close)
	if res, _ := sc.RequestJoin(room.RoomID); res != signaling.VisitorJoined {
		t.Fatalf("request-join: %s", res)
	}
	return &testVisitor{sc: sc, kc: room}
}

// connectAsync answers the host's offer on its own goroutine; the channel
// carries the setup's error, nil once the data channel is open and the visitor's
// proof (v.proves) has gone out, ahead of anything the test sends.
func (v *testVisitor) connectAsync(t *testing.T) <-chan error {
	out := make(chan error, 1)
	conn, err := peer.New(nil, v.sc)
	if err != nil {
		out <- err
		return out
	}
	t.Cleanup(conn.Close)
	v.conn = conn
	go func() {
		dc, err := conn.SetupAsReceiver()
		if err != nil {
			out <- err
			return
		}
		v.early = conn.Early()
		v.sendText = dc.SendText
		v.sendBin = dc.Send
		v.closeDC = dc.Close
		v.sendFiles = func(paths []string, o transfer.SendOptions) error {
			o.Messages, o.Closed = v.early.Msgs, v.early.Closed
			return transfer.SendFilesWithOptions(dc, paths, "visitor", o)
		}
		v.proofOf = func(kc transfer.KeyCheck, fileSender bool) ([]byte, error) {
			return transfer.LinkKeyProof(dc, kc, fileSender)
		}
		if v.proves != proofNone {
			kc := *v.kc
			if v.proves == proofBad {
				other, err := linkkey.New()
				if err != nil {
					out <- err
					return
				}
				kc.Key = other
			}
			proof, err := transfer.LinkKeyProof(dc, kc, true)
			if err != nil {
				out <- err
				return
			}
			if err := dc.SendText(string(proof)); err != nil {
				out <- err
				return
			}
		}
		out <- nil
	}()
	return out
}

// connect answers the offer and waits for the data channel.
func (v *testVisitor) connect(t *testing.T) {
	t.Helper()
	select {
	case err := <-v.connectAsync(t):
		if err != nil {
			t.Fatalf("the visitor could not connect: %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the host never offered")
	}
}

// leave ends the visitor's side the way a closing page does, in an order the
// host is sure to hear: the data channel is closed first and that close is
// awaited, and only then do the peer connection and the socket go.
//
// Why (CI run 35824709026, desktop on windows-latest): pion's
// PeerConnection.Close tells the peer only on a best-effort basis. It stops
// SCTP with an ABORT that it waits at most 200 ms to send (sctp
// Association.Abort), then closes DTLS, and pion fires OnClose only on a close
// it hears. On the starved runner the host twice heard nothing: it sat in the
// pre-metadata window until its own E-35 timer (3 s in one test) plus the 2 s
// flush of the stop frame to a gone peer, just past these tests' 5 s waits.
// A host that hears no close is held by the product's own bounds (E-35's 30 s
// before metadata, the answer window while deciding, the 60 s stall watchdog
// while receiving), which other tests cover. These tests are about the lane's
// reaction to a leave it does hear, so the close has to reach it: a data
// channel close is an SCTP stream reset, which SCTP retransmits until the host
// answers, and the visitor's own close fires only once the host has answered.
// The 5 s waits after a leave are then honest, and the 2 s product
// assertions stand as they were.
func (v *testVisitor) leave() {
	if v.closeDC != nil {
		_ = v.closeDC()
		select {
		case <-v.early.Closed:
		case <-time.After(10 * time.Second):
		}
	}
	if v.conn != nil {
		v.conn.Close()
	}
	v.sc.Close()
}

// frame waits for the host's next data channel frame.
func (v *testVisitor) frame(t *testing.T, d time.Duration) (data []byte, isString bool) {
	t.Helper()
	select {
	case m := <-v.early.Msgs:
		return m.Data, m.IsString
	case <-time.After(d):
		t.Fatal("no frame from the host")
	}
	return nil, false
}

// frameOfType waits for the host's next frame whose JSON type is typ and
// returns its fields.
func (v *testVisitor) frameOfType(t *testing.T, typ string, d time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		data, _ := v.frame(t, time.Until(deadline))
		var m map[string]any
		if json.Unmarshal(data, &m) == nil && m["type"] == typ {
			return m
		}
	}
	t.Fatalf("no %s frame from the host", typ)
	return nil
}

// metaFrame is one metadata frame as a sender writes it.
func metaFrame(index, total int, name string, size, totalBytes int64) string {
	b, _ := json.Marshal(map[string]any{
		"type": "metadata", "id": fmt.Sprintf("f-%d", index), "fileName": name, "fileSize": size,
		"index": index, "total": total, "totalBytes": totalBytes,
		"pv": transfer.ProtocolVersion, "pvMin": transfer.MinProtocolVersion, "ver": "visitor",
	})
	return string(b)
}

// endFrame is the end of a file whose bytes are data, with their SHA-256.
func endFrame(data []byte) string {
	sum := sha256.Sum256(data)
	return `{"type":"end","sha256":"` + hex.EncodeToString(sum[:]) + `"}`
}

// deciding waits for the prompt.
func deciding(t *testing.T, a *App) RequestLinkSnapshot {
	t.Helper()
	return waitState(t, a, 15*time.Second, "deciding")
}

// acceptNext waits for the prompt and accepts it.
func acceptNext(t *testing.T, a *App) RequestLinkSnapshot {
	t.Helper()
	s := deciding(t, a)
	a.AnswerRequest(s.PromptGen, "accept")
	return s
}

// waitSnap waits until the lane is in state with code.
func waitSnap(t *testing.T, a *App, d time.Duration, state, code string) RequestLinkSnapshot {
	t.Helper()
	waitFor(t, d, state+" "+code, func() bool {
		s := stateOf(a)
		return s.State == state && s.Code == code
	})
	return stateOf(a)
}

// writeFiles writes name to content under dir and returns the paths.
func writeFiles(t *testing.T, dir string, files map[string][]byte) []string {
	t.Helper()
	var paths []string
	for name, data := range files {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o600); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, p)
	}
	sort.Strings(paths)
	return paths
}

// treeUnder lists every path under dir, relative, or nothing when dir is
// missing.
func treeUnder(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || p == dir {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		out = append(out, filepath.ToSlash(rel))
		return nil
	})
	return out
}

func randomBytes(t *testing.T, n int) []byte {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return b
}

func TestRunRequestDropEndToEndVerified(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	src := t.TempDir()
	files := map[string][]byte{"a.txt": randomBytes(t, 10<<10), "b.bin": randomBytes(t, 300<<10), "c.txt": randomBytes(t, 1<<10)}
	paths := writeFiles(t, src, files)
	v := joinVisitor(t, f, room)
	v.connect(t)
	sent := make(chan error, 1)
	go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
	acceptNext(t, a)
	select {
	case err := <-sent:
		if err != nil {
			t.Fatalf("the visitor's send: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the send did not finish")
	}
	v.leave()
	s := waitState(t, a, 15*time.Second, "done")
	var total int64
	for _, b := range files {
		total += int64(len(b))
	}
	r := s.Result
	if r == nil || r.Files != 3 || r.Saved != 3 || r.Verified != 3 || r.Bytes != total || r.Renamed != 0 || len(r.Names) != 3 {
		t.Fatalf("result %+v, want 3 files, 3 saved, 3 verified, %d bytes", r, total)
	}
	for name, want := range files {
		got, err := os.ReadFile(filepath.Join(r.Folder, name))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s did not arrive intact: %v", name, err)
		}
	}
}

func TestRunRequestDropFetchesICEAtUserConnected(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	turn := func() int {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.turnHits
	}
	if n := turn(); n != 0 {
		t.Fatalf("Make link fetched ICE %d times", n)
	}
	for i := 1; i <= 2; i++ {
		v := joinVisitor(t, f, room)
		v.connect(t)
		if n := turn(); n != i {
			t.Fatalf("pairing %d: %d ICE fetches, want %d", i, n, i)
		}
		v.leave()
		waitSnap(t, a, 5*time.Second, "waiting", "visitor-left")
		waitFor(t, 5*time.Second, "the room to reopen", f.roomOpen)
	}
}

func TestRunRequestDropStalePeerLeftDoesNotAbortNextSetup(t *testing.T) {
	a, _, f, room, _ := dropApp(t, func(a *App) {
		l := a.lane()
		pair := l.pairFn
		l.pairFn = func(rg uint64, sc *signaling.Client) {
			// A previous visitor's leave, still buffered when the next one
			// arrives.
			select {
			case sc.PeerLeft <- struct{}{}:
			default:
			}
			pair(rg, sc)
		}
	})
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, "a.txt", 4, 4))
	if s := deciding(t, a); s.Prompt == nil || s.Prompt.Files != 1 {
		t.Fatalf("prompt %+v", s.Prompt)
	}
}

// TestRunRequestDropVisitorLeftDuringSetupReopensAtOnce (S1-ENG-11, and D-116
// inside the pairing window): the visitor leaves after the host's offer was
// relayed and before any data channel exists. The server had both seats
// signal, so the room it sealed must be reopened, and the link waits again
// within 2 s rather than after the 30 s connect timeout, with no W11 line.
func TestRunRequestDropVisitorLeftDuringSetupReopensAtOnce(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	waitFor(t, 10*time.Second, "the host's offer", func() bool { return len(v.sc.Signal) > 0 })
	start := time.Now()
	v.sc.Close()
	// No channel exists yet: the leave reaches the host as the server's
	// peer-disconnected over TCP, never through pion's close (see leave), so
	// the 5 s wait is honest.
	waitSnap(t, a, 5*time.Second, "waiting", "visitor-left")
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("the link waited again after %v, want under 2 s", d)
	}
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
	if n := f.count("request-seal"); n != 0 {
		t.Fatalf("%d request-seal frames for a setup that never opened a channel", n)
	}
}

// TestRunRequestDropReloadDuringSetupKeepsNewVisitor (review 2a F1, probe
// R1): the visitor reloads the /r page while the host fetches ICE, so the old
// socket's leave and the reloaded page's user-connected are both queued when
// the fetch returns. The new visitor keeps its seat: no reopen evicts it with
// room-full, it gets the host's offer, and its request reaches the prompt.
func TestRunRequestDropReloadDuringSetupKeepsNewVisitor(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	block := make(chan struct{})
	var once sync.Once
	unblock := func() {
		once.Do(func() {
			f.set(func(f *fakeSignalServer) { f.block = nil })
			close(block)
		})
	}
	t.Cleanup(unblock)
	f.set(func(f *fakeSignalServer) { f.block = block })
	v1 := joinVisitor(t, f, room)
	waitFor(t, 5*time.Second, "the host's ICE fetch", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.turnHits == 1
	})
	v1.sc.Close() // the reload: the old page's socket goes
	waitFor(t, 5*time.Second, "the seat to free", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.visitor == nil
	})
	v2 := joinVisitor(t, f, room) // the reloaded page takes the seat
	_, _, sc := laneHandles(a)
	waitFor(t, 5*time.Second, "the leave and the new seat, both queued", func() bool {
		return len(sc.PeerLeft) == 1 && len(sc.PeerConnected) == 1
	})
	unblock()
	v2.connect(t)
	v2.sendText(metaFrame(1, 1, "a.txt", 4, 4))
	s := deciding(t, a)
	select {
	case <-v2.sc.RoomFull:
		t.Fatal("the reloaded visitor was evicted with room-full")
	default:
	}
	if n := f.count("request-reopen"); n != 0 {
		t.Fatalf("%d request-reopen frames while the new visitor held the seat", n)
	}
	a.AnswerRequest(s.PromptGen, "decline")
	waitState(t, a, 5*time.Second, "declined")
}

// TestRunRequestDropSetupLeaveKeepsQueuedSeat (review 3a N1): the visitor
// leaves after the host's offer went out, while a new seat is already queued.
// That seat never saw the offer and the room was not sealed, so the lane goes
// back to waiting with no reopen (a reopen would evict the new visitor with
// room-full) and its next pairing offers to the new seat. SetupAsSender never
// reads PeerConnected, so delivering the new seat first and the leave second
// cannot race.
func TestRunRequestDropSetupLeaveKeepsQueuedSeat(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	v1 := joinVisitor(t, f, room)
	waitFor(t, 10*time.Second, "the host's offer", func() bool { return len(v1.sc.Signal) > 0 })
	_, _, sc := laneHandles(a)
	f.userConnected()
	waitFor(t, 5*time.Second, "the queued seat", func() bool { return len(sc.PeerConnected) == 1 })
	f.peerDisconnected()
	waitFor(t, 5*time.Second, "the next pairing", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.turnHits == 2
	})
	if n := f.count("request-reopen"); n != 0 {
		t.Fatalf("%d request-reopen frames evicted the queued seat", n)
	}
}

// TestRunRequestDropLeaveDuringFetchReopensBeforeOffer (review 2a F1): a
// visitor who leaves while the host fetches ICE, with nobody taking the seat,
// reopens the room at once, before any offer goes to nobody.
func TestRunRequestDropLeaveDuringFetchReopensBeforeOffer(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	block := make(chan struct{})
	var once sync.Once
	unblock := func() {
		once.Do(func() {
			f.set(func(f *fakeSignalServer) { f.block = nil })
			close(block)
		})
	}
	t.Cleanup(unblock)
	f.set(func(f *fakeSignalServer) { f.block = block })
	v := joinVisitor(t, f, room)
	waitFor(t, 5*time.Second, "the host's ICE fetch", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.turnHits == 1
	})
	v.sc.Close()
	_, _, sc := laneHandles(a)
	waitFor(t, 5*time.Second, "the leave to queue", func() bool { return len(sc.PeerLeft) == 1 })
	unblock()
	// The leave is already queued as the server's peer-disconnected (TCP),
	// not pion's close (see leave), so the 5 s wait is honest.
	waitSnap(t, a, 5*time.Second, "waiting", "visitor-left")
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
	f.mu.Lock()
	offers := f.hostSignals
	f.mu.Unlock()
	if offers != 0 {
		t.Fatalf("%d signals left the host for a visitor who was gone", offers)
	}
}

func TestRunRequestDropVisitorLeavesWhileDecidingReopens(t *testing.T) {
	a, _, f, room, base := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, "a.txt", 4, 4))
	deciding(t, a)
	start := time.Now()
	v.leave()
	waitSnap(t, a, 5*time.Second, "waiting", "visitor-left")
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("the link waited again after %v, want under 2 s", d)
	}
	if got := treeUnder(t, base); len(got) != 0 {
		t.Fatalf("the save base holds %q after a request nobody accepted", got)
	}
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
}

func TestRunRequestDropVisitorLeavesBeforeMetadataReopens(t *testing.T) {
	// The E-35 timer is shortened only to prove it is cancelled, and kept well
	// above the time the host takes to see the channel close: at 400 ms it beat
	// that close in 1 of 40 runs under -count=40 (the lane then said
	// setup-failed), where production gives it 30 s.
	const openTimer = 3 * time.Second
	var fired *atomic.Int32
	a, _, f, room, base := dropApp(t, func(a *App) {
		setVar(t, &requestOpenChannelTimeout, openTimer)
		fired = countOpenChannelExpiries(t)
	})
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.leave()
	waitFor(t, 5*time.Second, "the link to wait again", func() bool { return stateOf(a).State == "waiting" })
	if s := stateOf(a); s.Code != "visitor-left" {
		t.Fatalf("the link waits again with code %q, want visitor-left (open-channel timer fired %d times)", s.Code, fired.Load())
	}
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
	if got := treeUnder(t, base); len(got) != 0 {
		t.Fatalf("the save base holds %q", got)
	}
	time.Sleep(openTimer + 500*time.Millisecond)
	if n := fired.Load(); n != 0 {
		t.Fatalf("the open-channel timer fired %d times after the visitor left", n)
	}
}

func TestRunRequestDropSealsAtChannelOpen(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	waitFor(t, 10*time.Second, "the host's offer", func() bool { return len(v.sc.Signal) > 0 })
	if n := f.count("request-seal"); n != 0 {
		t.Fatalf("request-seal before any data channel (%d)", n)
	}
	v.connect(t)
	waitFor(t, 5*time.Second, "request-seal", func() bool { return f.count("request-seal") == 1 })
	v.sendText(metaFrame(1, 1, "a.txt", 4, 4))
	s := deciding(t, a)
	if n := f.count("request-seal"); n != 1 {
		t.Fatalf("%d request-seal frames by the prompt, want exactly 1 before any ack", n)
	}
	a.AnswerRequest(s.PromptGen, "decline")
	waitState(t, a, 5*time.Second, "declined")
}

func TestRunRequestDropSetupFailureReopens(t *testing.T) {
	a, rec, f, room, _ := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	waitFor(t, 10*time.Second, "the host's offer", func() bool { return len(v.sc.Signal) > 0 })
	hostile := "v=0 $(calc) ]]><x \u202egnp.exe " + strings.Repeat("A", 5000)
	_ = v.sc.SendSignal(map[string]string{"type": "answer", "sdp": hostile})
	waitSnap(t, a, 5*time.Second, "waiting", "setup-failed")
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
	if n := f.count("request-seal"); n != 0 {
		t.Fatalf("%d request-seal frames for a failed setup", n)
	}
	for _, js := range rec.allRaw() {
		for _, h := range []string{"calc", "]]>", "\u202e", "AAAAAAAA", "remote description"} {
			if strings.Contains(js, h) {
				t.Fatalf("an event carries %q from the hostile SDP or its error", h)
			}
		}
	}
}

func TestRunRequestDropDeclineCreatesNothing(t *testing.T) {
	a, _, f, room, base := dropApp(t, nil)
	paths := writeFiles(t, t.TempDir(), map[string][]byte{"a.txt": []byte("abcd")})
	v := joinVisitor(t, f, room)
	v.connect(t)
	sent := make(chan error, 1)
	go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
	s := deciding(t, a)
	a.AnswerRequest(s.PromptGen, "decline")
	var err error
	select {
	case err = <-sent:
	case <-time.After(15 * time.Second):
		t.Fatal("the send did not end")
	}
	var ps *transfer.PeerStoppedError
	if !errors.As(err, &ps) || ps.Code != transfer.CodeDeclined {
		t.Fatalf("the visitor got %v, want the declined code", err)
	}
	waitState(t, a, 5*time.Second, "declined")
	if got := treeUnder(t, base); len(got) != 0 {
		t.Fatalf("a declined drop left %q", got)
	}
}

func TestRunRequestDropAcceptCreatesExclusiveSubfolder(t *testing.T) {
	clock := time.Date(2026, 9, 14, 14, 5, 30, 0, time.Local)
	a, _, f, room, base := dropApp(t, func(a *App) {
		l := a.lane()
		l.mu.Lock()
		l.now = func() time.Time { return clock }
		l.mu.Unlock()
	})
	taken := filepath.Join(base, "Acme footage 2026-09-14 1405")
	if err := os.MkdirAll(taken, 0o755); err != nil {
		t.Fatal(err)
	}
	paths := writeFiles(t, t.TempDir(), map[string][]byte{"a.txt": []byte("abcd")})
	v := joinVisitor(t, f, room)
	v.connect(t)
	sent := make(chan error, 1)
	go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
	s := deciding(t, a)
	if got := treeUnder(t, base); len(got) != 1 || got[0] != "Acme footage 2026-09-14 1405" {
		t.Fatalf("before Accept the base holds %q", got)
	}
	if want := filepath.Join("Floe requests", "Acme footage 2026-09-14 1405"); s.Prompt.Folder != want {
		t.Fatalf("prompt folder %q, want %q", s.Prompt.Folder, want)
	}
	a.AnswerRequest(s.PromptGen, "accept")
	if err := <-sent; err != nil {
		t.Fatalf("the visitor's send: %v", err)
	}
	v.leave()
	d := waitState(t, a, 15*time.Second, "done")
	if want := taken + " (2)"; d.Result == nil || d.Result.Folder != want {
		t.Fatalf("drop folder %+v, want %q", d.Result, want)
	}
	if got, err := os.ReadFile(filepath.Join(taken+" (2)", "a.txt")); err != nil || string(got) != "abcd" {
		t.Fatalf("the file is not in the exclusive folder: %v", err)
	}
	if got := treeUnder(t, taken); len(got) != 0 {
		t.Fatalf("the existing folder was written to: %q", got)
	}
}

func TestRunRequestDropIgnoresPeerLeftAfterChannelOpen(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	v.connect(t)
	data := []byte("abcd")
	v.sendText(metaFrame(1, 1, "a.txt", 4, 4))
	acceptNext(t, a)
	v.frameOfType(t, "ack", 10*time.Second)
	f.peerDisconnected() // the visitor's socket blinked; its channel did not
	time.Sleep(200 * time.Millisecond)
	if st := stateOf(a).State; st != "receiving" {
		t.Fatalf("a peer-disconnected after the channel opened moved the drop to %q", st)
	}
	v.sendBin(data)
	v.sendText(endFrame(data))
	v.frameOfType(t, "received", 10*time.Second)
	v.leave()
	if s := waitState(t, a, 15*time.Second, "done"); s.Result == nil || s.Result.Saved != 1 {
		t.Fatalf("result %+v", s.Result)
	}
}

func TestRunRequestDropCancelSendsStopped(t *testing.T) {
	a, _, f, room, base := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	v.connect(t)
	one, two := []byte("first file"), randomBytes(t, 64<<10)
	total := int64(len(one) + len(two))
	v.sendText(metaFrame(1, 2, "one.txt", int64(len(one)), total))
	acceptNext(t, a)
	v.frameOfType(t, "ack", 10*time.Second)
	v.sendBin(one)
	v.sendText(endFrame(one))
	v.sendText(metaFrame(2, 2, "two.bin", int64(len(two)), total))
	v.frameOfType(t, "ack", 10*time.Second) // file 1 is committed before this ack
	v.sendBin(two[:1<<10])
	time.Sleep(100 * time.Millisecond)
	a.CancelRequestDrop()
	stop := v.frameOfType(t, "incompatible", 10*time.Second)
	if stop["code"] != "stopped" {
		t.Fatalf("the visitor got code %v, want stopped", stop["code"])
	}
	s := waitSnap(t, a, 15*time.Second, "stopped", "stopped")
	if s.Result == nil || s.Result.Saved != 1 {
		t.Fatalf("result %+v, want the committed file counted", s.Result)
	}
	if got, err := os.ReadFile(filepath.Join(s.Result.Folder, "one.txt")); err != nil || !bytes.Equal(got, one) {
		t.Fatalf("the committed file is gone: %v", err)
	}
	for _, p := range treeUnder(t, base) {
		if strings.HasSuffix(p, ".part") || strings.Contains(p, "two.bin") {
			t.Fatalf("the cancelled file left %q", p)
		}
	}
}

func TestRunRequestDropStatsFollowReportStats(t *testing.T) {
	for _, on := range []bool{false, true} {
		t.Run(fmt.Sprintf("reportStats=%v", on), func(t *testing.T) {
			a, _, f, room, _ := dropApp(t, func(a *App) { a.cfg.ReportStats = on })
			data := randomBytes(t, 20<<10)
			paths := writeFiles(t, t.TempDir(), map[string][]byte{"a.bin": data})
			v := joinVisitor(t, f, room)
			v.connect(t)
			sent := make(chan error, 1)
			go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
			acceptNext(t, a)
			if err := <-sent; err != nil {
				t.Fatalf("the visitor's send: %v", err)
			}
			v.leave()
			waitState(t, a, 15*time.Second, "done")
			// The engine reported before the lane went to done; the lane's own
			// report (a stopped drop's, E-32) would come after, so the count
			// is read once the lane has ended, where a second report on a done
			// drop, a double count, would show.
			waitLaneEnded(t, a)
			posts := statsPostsOf(f)
			want := 0
			if on {
				want = 1
			}
			if len(posts) != want {
				t.Fatalf("%d stats reports, want %d", len(posts), want)
			}
			if on && posts[0] != fmt.Sprintf(`{"bytes":%d}`, len(data)) {
				t.Fatalf("stats report %q, want the drop's %d bytes", posts[0], len(data))
			}
		})
	}
}

// TestRunRequestDropStopReportsSavedBytesOnce (S1-ENG-10, E-32): a drop that
// stops after Accept counts the bytes of the files it saved under their final
// names toward the global stats, once, from the lane, and only with the
// switch on. File 1 is committed; file 2 is cut off by Cancel drop, so its
// .part never counts; the engine itself reports nothing for a receive that
// did not complete.
func TestRunRequestDropStopReportsSavedBytesOnce(t *testing.T) {
	for _, on := range []bool{false, true} {
		t.Run(fmt.Sprintf("reportStats=%v", on), func(t *testing.T) {
			a, _, f, room, _ := dropApp(t, func(a *App) { a.cfg.ReportStats = on })
			v := joinVisitor(t, f, room)
			v.connect(t)
			one, two := []byte("first file"), randomBytes(t, 64<<10)
			total := int64(len(one) + len(two))
			v.sendText(metaFrame(1, 2, "one.txt", int64(len(one)), total))
			acceptNext(t, a)
			v.frameOfType(t, "ack", 10*time.Second)
			v.sendBin(one)
			v.sendText(endFrame(one))
			v.sendText(metaFrame(2, 2, "two.bin", int64(len(two)), total))
			v.frameOfType(t, "ack", 10*time.Second) // file 1 is committed before this ack
			v.sendBin(two[:1<<10])
			time.Sleep(100 * time.Millisecond)
			a.CancelRequestDrop()
			s := waitSnap(t, a, 15*time.Second, "stopped", "stopped")
			if s.Result == nil || s.Result.Saved != 1 || s.Result.Bytes != int64(len(one)) {
				t.Fatalf("result %+v, want file 1 alone saved, %d bytes", s.Result, len(one))
			}
			waitLaneEnded(t, a) // the lane reports after its last state change
			posts := statsPostsOf(f)
			var want []string
			if on {
				want = []string{fmt.Sprintf(`{"bytes":%d}`, len(one))}
			}
			if strings.Join(posts, "\n") != strings.Join(want, "\n") {
				t.Fatalf("stats reports %q, want %q", posts, want)
			}
		})
	}
}

// waitLaneEnded waits for the lane goroutine to return: every report it
// makes has been made by then, so a count read afterwards is final.
func waitLaneEnded(t *testing.T, a *App) {
	t.Helper()
	done := make(chan struct{})
	go func() { a.lane().wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("the lane goroutine did not end")
	}
}

// statsPostsOf returns the bodies the fake server's stats endpoint got.
func statsPostsOf(f *fakeSignalServer) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.statsPosts...)
}

// TestEndRequestDropRelayCapKeepsWhatWasSaved (ST6): the engine applies the
// relay cap at each file of a drop and its refusal carries how many it had
// saved (transfer's refuseRelay; its TestHostRelayCheckRefusesOverCapOnRelay
// shows the committed first file), so a relay-cap stop can follow saved files.
// The stopped result then counts them and keeps their folder, which is what
// the card's count and Show in folder read. With none saved the folder goes.
func TestEndRequestDropRelayCapKeepsWhatWasSaved(t *testing.T) {
	setVar(t, &requestVolumeStreamsFn, func(string) (bool, error) { return true, nil })
	end := func(t *testing.T, saved int) (RequestLinkSnapshot, string) {
		a := &App{wake: &wakeGuard{onBlock: func() {}, onAllow: func() {}}, notifyFn: func(string, string) {}}
		a.lane().emitFn = func(string, any) {}
		forceGen(a, 1)
		forceState(a, "receiving", 0)
		folder := filepath.Join(t.TempDir(), "Acme 2026-10-14 0105")
		if err := os.Mkdir(folder, 0o755); err != nil {
			t.Fatal(err)
		}
		// No statsURL: the stop's own report of saved bytes posts nothing.
		d := &requestDrop{closed: make(chan struct{}), files: 3, folder: folder}
		d.accepted.Store(true)
		for i := 0; i < saved; i++ {
			name := fmt.Sprintf("%d.bin", i+1)
			if err := os.WriteFile(filepath.Join(folder, name), []byte("abcd"), 0o600); err != nil {
				t.Fatal(err)
			}
			d.tally.add(transfer.FileDone{SavedName: name, Bytes: 4, Verified: true})
		}
		refused := &transfer.RefusedError{Code: transfer.CodeRelayCap, Saved: saved, Err: transfer.ErrRelayOverLimit}
		_ = a.endRequestDrop(1, nil, d, refused)
		return stateOf(a), folder
	}
	t.Run("after two saved files", func(t *testing.T) {
		s, folder := end(t, 2)
		if s.State != "stopped" || s.Code != "relay-cap" {
			t.Fatalf("ended %s %q, want stopped relay-cap", s.State, s.Code)
		}
		if r := s.Result; r == nil || r.Saved != 2 || r.Files != 3 || r.Bytes != 8 || r.Folder != folder || len(r.Names) != 2 {
			t.Fatalf("result %+v, want 2 of 3 saved in %s", s.Result, folder)
		}
		if !dirExists(folder) {
			t.Fatal("the folder holding the saved files was removed")
		}
	})
	t.Run("before any file", func(t *testing.T) {
		s, folder := end(t, 0)
		if s.State != "stopped" || s.Code != "relay-cap" || s.Result == nil || s.Result.Saved != 0 {
			t.Fatalf("ended %s %q with %+v, want stopped relay-cap with nothing saved", s.State, s.Code, s.Result)
		}
		if dirExists(folder) {
			t.Fatal("an empty drop folder was left behind")
		}
	})
}

// TestRunRequestDropPromptNeverCarriesFirstName (OD-04): the first file's name
// is the visitor's words, and no lane event before Accept carries it.
func TestRunRequestDropPromptNeverCarriesFirstName(t *testing.T) {
	a, rec, f, room, _ := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 2, "Call +1 555 0100 to confirm.txt", 4, 8))
	s := deciding(t, a)
	if s.Prompt == nil || s.Prompt.Files != 2 || s.Prompt.TotalBytes != 8 {
		t.Fatalf("prompt %+v", s.Prompt)
	}
	for _, js := range rec.allRaw() {
		if strings.Contains(js, "555 0100") || strings.Contains(js, "Call +1") {
			t.Fatal("a lane event carries the visitor's first file name")
		}
	}
	a.AnswerRequest(s.PromptGen, "decline")
	waitState(t, a, 5*time.Second, "declined")
}

func TestRunRequestDropRemovesEmptySubfolderOnEarlyStop(t *testing.T) {
	a, _, f, room, base := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, "a.txt", 4, 4))
	acceptNext(t, a)
	v.frameOfType(t, "ack", 10*time.Second)
	v.leave() // after Accept, before a byte
	waitState(t, a, 15*time.Second, "stopped")
	if got := treeUnder(t, base); len(got) != 0 {
		t.Fatalf("an early stop left %q under the save base", got)
	}
}

// TestRunRequestDropRemovesNestedEmptyFoldersOnEarlyStop (CP-QA F2-CPQA-02) is
// the early stop of a folder drop: the engine made the visitor's subfolders
// before the stop, and with nothing saved there is no History row and no Show
// in folder, so nothing may be left for the owner to find.
func TestRunRequestDropRemovesNestedEmptyFoldersOnEarlyStop(t *testing.T) {
	a, _, f, room, base := dropApp(t, nil)
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, "Project/raw/a.txt", 4, 4))
	acceptNext(t, a)
	v.frameOfType(t, "ack", 10*time.Second)
	v.leave() // after Accept, before a byte
	s := waitState(t, a, 15*time.Second, "stopped")
	if got := treeUnder(t, base); len(got) != 0 {
		t.Fatalf("an early stop of a nested drop (state %q, code %q) left %q under the save base", s.State, s.Code, got)
	}
}

// TestRunRequestDropMapsErrorsToFixedCodes (E-42): every way a drop can fail
// reaches the owner as a fixed code, never as the peer's words, pion's SDP
// error or an OS error, and the pairing spike's hostile metadata is refused
// before any folder exists.
func TestRunRequestDropMapsErrorsToFixedCodes(t *testing.T) {
	hostileReason := "$(calc) ]]><x \u202egnp.exe " + strings.Repeat("R", 5000)
	scan := func(t *testing.T, rec *snapRecorder, bad ...string) {
		t.Helper()
		for _, js := range rec.allRaw() {
			for _, h := range bad {
				if strings.Contains(js, h) {
					t.Fatalf("an event carries %q", h)
				}
			}
		}
	}
	// A sender's abort frame fits the 1,000-byte control cap (the engine's
	// incompatibleFrame shrinks the reason to fit), so the within-cap hostile
	// reason is the abort; the 5,000-character one is prose the engine refuses
	// as an oversize control message, which no peer abort explains.
	for _, c := range []struct {
		name, reason, code string
	}{
		{"hostile reason after Accept is peer-abort", "$(calc) ]]><x \u202egnp.exe " + strings.Repeat("R", 600), "peer-abort"},
		{"5000-character reason after Accept is unknown", hostileReason, "unknown"},
	} {
		t.Run(c.name, func(t *testing.T) {
			a, rec, f, room, _ := dropApp(t, nil)
			v := joinVisitor(t, f, room)
			v.connect(t)
			v.sendText(metaFrame(1, 1, "a.txt", 4, 4))
			acceptNext(t, a)
			v.frameOfType(t, "ack", 10*time.Second)
			b, _ := json.Marshal(map[string]any{"type": "incompatible", "reason": c.reason, "pv": 1, "pvMin": 1})
			v.sendText(string(b))
			waitSnap(t, a, 15*time.Second, "stopped", c.code)
			scan(t, rec, "calc", "]]>", "\u202e", "RRRRRRRR")
		})
	}
	t.Run("hostile SDP is setup-failed", func(t *testing.T) {
		a, rec, f, room, _ := dropApp(t, nil)
		v := joinVisitor(t, f, room)
		waitFor(t, 10*time.Second, "the host's offer", func() bool { return len(v.sc.Signal) > 0 })
		_ = v.sc.SendSignal(map[string]string{"type": "answer", "sdp": hostileReason})
		waitSnap(t, a, 5*time.Second, "waiting", "setup-failed")
		scan(t, rec, "calc", "]]>", "\u202e", "RRRRRRRR")
	})
	t.Run("bare close after Accept is unknown", func(t *testing.T) {
		a, rec, f, room, _ := dropApp(t, nil)
		v := joinVisitor(t, f, room)
		v.connect(t)
		v.sendText(metaFrame(1, 1, "a.txt", 1<<20, 1<<20))
		acceptNext(t, a)
		v.frameOfType(t, "ack", 10*time.Second)
		v.sendBin(make([]byte, 1<<10))
		time.Sleep(100 * time.Millisecond)
		v.leave()
		waitSnap(t, a, 15*time.Second, "stopped", "unknown")
		scan(t, rec, "closed mid-transfer", "connection closed")
	})
	for _, fx := range []struct{ name, meta string }{
		{"F2 path 40 levels", metaFrame(1, 1, strings.Repeat("d/", 40)+"f.txt", 4, 4)},
		{"F4b absolute Windows path", metaFrame(1, 1, `C:\Windows\System32\evil.dll`, 4, 4)},
		{"F6 704-byte name", metaFrame(1, 1, strings.Repeat("n", 700)+".txt", 4, 4)},
	} {
		t.Run(fx.name+" is refused before the prompt", func(t *testing.T) {
			a, rec, f, room, base := dropApp(t, nil)
			v := joinVisitor(t, f, room)
			v.connect(t)
			v.sendText(fx.meta)
			s := waitSnap(t, a, 15*time.Second, "stopped", "path-too-long")
			if s.Result != nil && s.Result.Saved != 0 {
				t.Fatalf("result %+v", s.Result)
			}
			for _, snap := range rec.all() {
				if snap.State == "deciding" {
					t.Fatal("the owner was asked about a path the receiver refuses")
				}
			}
			if got := treeUnder(t, base); len(got) != 0 {
				t.Fatalf("the refused metadata left %q", got)
			}
			scan(t, rec, "cannot create file", "syntax is incorrect", "System32", strings.Repeat("n", 64))
		})
	}
	t.Run("F5 8 PiB is refused after the prompt and leaves nothing", func(t *testing.T) {
		if runtime.GOOS != "windows" {
			t.Skip("free space is known on Windows only; elsewhere the engine cannot refuse F5")
		}
		a, rec, f, room, base := dropApp(t, nil)
		v := joinVisitor(t, f, room)
		v.connect(t)
		v.sendText(metaFrame(1, 1, "big.bin", 9007199254740991, 9007199254740991))
		s := deciding(t, a)
		if s.Prompt == nil || !strings.Contains(strings.Join(s.Prompt.Warnings, ","), "low-space") {
			t.Fatalf("the 8 PiB prompt carries no low-space warning: %+v", s.Prompt)
		}
		a.AnswerRequest(s.PromptGen, "accept")
		st := waitState(t, a, 15*time.Second, "stopped")
		if st.Code != "disk-full" && st.Code != "file-too-large-for-folder" {
			t.Fatalf("code %q", st.Code)
		}
		if got := treeUnder(t, base); len(got) != 0 {
			t.Fatalf("the refused 8 PiB file left %q", got)
		}
		scan(t, rec, "big.bin")
	})
}

// setVar swaps a package var for the test and restores it.
func setVar[T any](t *testing.T, v *T, val T) {
	t.Helper()
	old := *v
	*v = val
	t.Cleanup(func() { *v = old })
}

// countOpenChannelExpiries counts the E-35 timer firing.
func countOpenChannelExpiries(t *testing.T) *atomic.Int32 {
	t.Helper()
	var n atomic.Int32
	setVar(t, &requestOpenChannelExpired, func() { n.Add(1) })
	return &n
}

func TestRunRequestDropDrainsStaleSignals(t *testing.T) {
	f := newFakeSignalServer(t)
	sc, err := signaling.Connect(f.url())
	if err != nil {
		t.Fatal(err)
	}
	defer sc.Close()
	for i := 0; i < 5; i++ {
		sc.Signal <- json.RawMessage(`{"candidate":{"candidate":"candidate:1 1 udp 1 192.0.2.1 9 typ host"}}`)
	}
	sc.PeerLeft <- struct{}{}
	if n := drainSignals(sc); n != 5 {
		t.Fatalf("drained %d stale signals, want 5", n)
	}
	if len(sc.Signal) != 0 || len(sc.PeerLeft) != 0 {
		t.Fatalf("left %d signals and %d leaves for the next visitor", len(sc.Signal), len(sc.PeerLeft))
	}
	if n := drainSignals(sc); n != 0 {
		t.Fatalf("an empty socket drained %d", n)
	}
}

// TestRunRequestDropAcceptWithClosedChannelCreatesNothing (implication 8,
// spike case c): requestDecide with an accept already queued and the channel
// already closed. Both are ready when it selects, so over 50 runs both orders
// occur, and every one refuses with nothing on disk.
func TestRunRequestDropAcceptWithClosedChannelCreatesNothing(t *testing.T) {
	for i := 0; i < 50; i++ {
		a := &App{notifyFn: func(string, string) {}, wake: &wakeGuard{onBlock: func() {}, onAllow: func() {}}}
		l := a.lane()
		l.flashFn, l.setTitleFn = func(bool) {}, func(string) {}
		var raw []string
		l.emitFn = func(event string, data any) {
			b, _ := json.Marshal(data)
			raw = append(raw, string(b))
			if s, ok := data.(RequestLinkSnapshot); ok && s.State == "deciding" {
				a.AnswerRequest(s.PromptGen, "accept") // queued before requestDecide selects
			}
		}
		forceGen(a, 1)
		forceState(a, "connecting", 0)
		closed := make(chan struct{})
		close(closed)
		d := &requestDrop{closed: closed, abort: func(transfer.RefusalCode) {}}
		base := filepath.Join(t.TempDir(), "Floe requests")
		p := requestPairing{saveDir: base, label: "Acme footage", stop: make(chan struct{})}
		dec := a.requestDecide(1, p, d, transfer.IncomingInfo{Files: 1, TotalBytes: 4, FirstSize: 4})
		if dec.Kind == transfer.DecisionAccept || d.accepted.Load() {
			t.Fatalf("run %d: an Accept on a closed channel was taken", i)
		}
		if got := treeUnder(t, base); len(got) != 0 {
			t.Fatalf("run %d: an Accept on a closed channel left %q", i, got)
		}
		for _, js := range raw {
			if strings.Contains(js, "connection closed mid-transfer") {
				t.Fatalf("run %d: a snapshot says connection closed mid-transfer", i)
			}
		}
	}
}

// TestRunRequestDropJunkFloodReopens (E-35): a visitor that holds the channel
// open with junk and never sends a metadata is stopped when the open-channel
// timer fires: the coded stop reaches it, the room reopens, the link waits.
func TestRunRequestDropJunkFloodReopens(t *testing.T) {
	var fired *atomic.Int32
	a, _, f, room, _ := dropApp(t, func(a *App) {
		setVar(t, &requestOpenChannelTimeout, 200*time.Millisecond)
		fired = countOpenChannelExpiries(t)
	})
	v := joinVisitor(t, f, room)
	v.connect(t)
	stopFlood := make(chan struct{})
	go func() {
		for {
			select {
			case <-stopFlood:
				return
			case <-time.After(10 * time.Millisecond):
				_ = v.sendText("junk that is not a control frame")
				_ = v.sendBin([]byte("binary with no file open"))
			}
		}
	}()
	stop := v.frameOfType(t, "incompatible", 10*time.Second)
	close(stopFlood)
	if stop["code"] != "stopped" {
		t.Fatalf("the flood was stopped with code %v, want stopped", stop["code"])
	}
	waitSnap(t, a, 10*time.Second, "waiting", "setup-failed")
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
	if n := fired.Load(); n != 1 {
		t.Fatalf("the open-channel timer fired %d times, want 1", n)
	}
}

// TestRunRequestDropCancelsOpenChannelTimerOnReturn (WP-A2 review L3a): a
// first metadata the limits refuse never reaches OnIncoming, so the E-35
// timer is cancelled when the receive returns too, and never fires on the
// ended drop.
func TestRunRequestDropCancelsOpenChannelTimerOnReturn(t *testing.T) {
	var fired *atomic.Int32
	a, _, f, room, _ := dropApp(t, func(a *App) {
		setVar(t, &requestOpenChannelTimeout, 400*time.Millisecond)
		fired = countOpenChannelExpiries(t)
	})
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, strings.Repeat("d/", 40)+"f.txt", 4, 4))
	waitSnap(t, a, 10*time.Second, "stopped", "path-too-long")
	time.Sleep(800 * time.Millisecond)
	if n := fired.Load(); n != 0 {
		t.Fatalf("the open-channel timer fired %d times after the receive returned", n)
	}
}

func TestRunRequestDropDecideTimeoutRecordsMissed(t *testing.T) {
	a, _, f, room, base := dropApp(t, func(a *App) { setVar(t, &requestDecideWindow, 400*time.Millisecond) })
	paths := writeFiles(t, t.TempDir(), map[string][]byte{"a.txt": []byte("abcd")})
	v := joinVisitor(t, f, room)
	v.connect(t)
	sent := make(chan error, 1)
	go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
	s := deciding(t, a)
	if s.Prompt == nil || s.Prompt.AnswerBy <= time.Now().UnixMilli()-1000 {
		t.Fatalf("prompt %+v has no answer-by time", s.Prompt)
	}
	var err error
	select {
	case err = <-sent:
	case <-time.After(15 * time.Second):
		t.Fatal("the send did not end")
	}
	var ps *transfer.PeerStoppedError
	if !errors.As(err, &ps) || ps.Code != transfer.CodeExpired {
		t.Fatalf("the visitor got %v, want the expired code", err)
	}
	w := waitSnap(t, a, 10*time.Second, "waiting", "")
	if w.MissedAt == 0 {
		t.Fatal("a missed request left no missedAt")
	}
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
	if got := treeUnder(t, base); len(got) != 0 {
		t.Fatalf("a missed request left %q", got)
	}
}

func TestRunRequestDropTimeLimitAbortsWithCode(t *testing.T) {
	a, _, f, room, _ := dropApp(t, func(a *App) { setVar(t, &requestDropCap, 400*time.Millisecond) })
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, "slow.bin", 1<<20, 1<<20))
	acceptNext(t, a)
	v.frameOfType(t, "ack", 10*time.Second)
	v.sendBin(make([]byte, 1<<10))
	stop := v.frameOfType(t, "incompatible", 10*time.Second)
	if stop["code"] != string(transfer.CodeTimeLimit) {
		t.Fatalf("the cap stopped the drop with code %v, want time-limit", stop["code"])
	}
	waitSnap(t, a, 10*time.Second, "stopped", "time-limit")
}

func TestRunRequestDropPassesCommitRetry(t *testing.T) {
	l := requestLimits()
	if l.CommitRetry != 5*time.Minute {
		t.Fatalf("CommitRetry %v, want 5 minutes (E-36)", l.CommitRetry)
	}
	if l.MaxFiles != 10000 || l.FreeReserve != 2<<30 || !l.BlockShellTypes || !l.HostRelayCheck {
		t.Fatalf("limits %+v", l)
	}
}

// TestRequestDropCancelReturnsAtOnce (WP-A2 review L3b): Cancel drop never
// waits on the stop it sends: not on the flush, not on the close, and not on
// a receive that a commit retry holds for up to 5 minutes.
func TestRequestDropCancelReturnsAtOnce(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	started := make(chan transfer.RefusalCode, 1)
	d := &requestDrop{abort: func(code transfer.RefusalCode) {
		started <- code
		<-block
	}}
	returned := make(chan struct{})
	go func() {
		d.cancelFunc()()
		close(returned)
	}()
	select {
	case <-returned:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("Cancel drop waited on its stop")
	}
	if !d.ownerCancel.Load() {
		t.Fatal("Cancel drop did not record the owner's stop")
	}
	select {
	case code := <-started:
		if code != transfer.CodeStopped {
			t.Fatalf("Cancel drop sent %q", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Cancel drop never sent its stop")
	}
}

func TestRequestProgressThrottled(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	var got []transfer.Progress
	emit := throttleProgress(100*time.Millisecond, func() time.Time { return clock }, func(p transfer.Progress) { got = append(got, p) })
	step := func(d time.Duration, bytes, size int64) {
		clock = clock.Add(d)
		emit(transfer.Progress{FileBytes: bytes, FileSize: size})
	}
	step(0, 1, 100)                    // first: sent
	step(10*time.Millisecond, 2, 100)  // inside the window: dropped
	step(10*time.Millisecond, 3, 100)  // dropped
	step(100*time.Millisecond, 4, 100) // window passed: sent
	step(1*time.Millisecond, 100, 100) // the file's final update: always sent
	step(1*time.Millisecond, 1, 50)    // the next file, inside the window: dropped
	step(1*time.Millisecond, 50, 50)   // its final update: sent
	var sent []int64
	for _, p := range got {
		sent = append(sent, p.FileBytes)
	}
	if fmt.Sprint(sent) != "[1 4 100 50]" {
		t.Fatalf("emitted %v, want [1 4 100 50]", sent)
	}
}

// watcherFloodBudget is the byte budget the watcher's queue shares with the
// pump (peer.EarlyBufferBytes): 256 frames of the largest chunk any Floe
// sender sends, 256 KiB. A literal, so this test also runs against code that
// predates the constant.
const watcherFloodBudget = 64 << 20

// fillWatcher sends frames into in until a send has waited 200 ms, with
// nobody reading the watcher's queue: the receive loop held by Decide, a
// commit retry or the terminal prompt. It returns how many went in.
func fillWatcher(in chan<- dataMessage, frame dataMessage, most int) int {
	sent := 0
	for sent < most {
		select {
		case in <- frame:
			sent++
			continue
		case <-time.After(200 * time.Millisecond):
		}
		break
	}
	return sent
}

// TestWatchAbortFramesBoundsHeldBytes (F2-01): while the receive loop reads
// nothing, the watcher's queue holds at most the byte budget of a visitor's
// frames, whatever size the visitor picks. It used to hold cap(in) of them, so
// 256 frames of 4 MiB (pion delivers frames that large) came to 1 GiB here on
// top of the pump's own. Once the loop reads again, every frame still arrives.
func TestWatchAbortFramesBoundsHeldBytes(t *testing.T) {
	const frame = 4 << 20
	in := make(chan dataMessage, 256)
	quit := make(chan struct{})
	defer close(quit)
	var saw atomic.Bool
	out, _ := watchAbortFrames(in, make(chan struct{}), quit, &saw)
	// One backing array for every frame: what the budget counts is the frames'
	// lengths, and the test need not allocate a gigabyte to show it.
	payload := make([]byte, frame)
	sent := fillWatcher(in, dataMessage{Data: payload}, 2*cap(in)+2)
	if held := len(out) * frame; held > watcherFloodBudget {
		t.Fatalf("the watcher holds %d frames of 4 MiB (%d MiB) for a loop that reads nothing, want at most %d MiB",
			len(out), held>>20, watcherFloodBudget>>20)
	}
	for i := 0; i < sent; i++ {
		select {
		case m := <-out:
			if len(m.Data) != frame {
				t.Fatalf("frame %d has %d bytes", i, len(m.Data))
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("frame %d of %d never reached the loop once it read again", i+1, sent)
		}
	}
	if saw.Load() {
		t.Fatal("binary frames were taken for an abort")
	}
}

// TestWatchAbortFramesSeesAbortBehindChunks: a legitimate visitor's abort is
// seen while the loop reads nothing, as it always was, both right behind the
// metadata (the Decide case) and behind a full queue of Floe-sized chunks: 256
// chunks of 256 KiB fill the watcher's queue to exactly its byte budget, so
// the byte bound never costs the watcher a frame of lookahead that a Floe
// sender can use.
func TestWatchAbortFramesSeesAbortBehindChunks(t *testing.T) {
	abort := dataMessage{IsString: true, Data: []byte(`{"type":"incompatible","reason":"stopped","pv":1,"pvMin":1}`)}
	for _, c := range []struct {
		name   string
		chunks int
	}{
		{"right behind the metadata", 0},
		{"behind a full queue of 256 KiB chunks", 256},
	} {
		t.Run(c.name, func(t *testing.T) {
			in := make(chan dataMessage, 256)
			quit := make(chan struct{})
			defer close(quit)
			var saw atomic.Bool
			out, _ := watchAbortFrames(in, make(chan struct{}), quit, &saw)
			in <- dataMessage{IsString: true, Data: []byte(metaFrame(1, 1, "a.txt", 4, 4))}
			select {
			case <-out: // the loop takes the metadata, then Decide holds it
			case <-time.After(5 * time.Second):
				t.Fatal("the metadata never reached the loop")
			}
			chunk := make([]byte, 256<<10)
			for i := 0; i < c.chunks; i++ {
				in <- dataMessage{Data: chunk}
			}
			in <- abort
			waitFor(t, 5*time.Second, "the watcher to see the abort", saw.Load)
		})
	}
}

func TestRequestResultNamesCapped(t *testing.T) {
	var tally dropTally
	for i := 0; i < 201; i++ {
		name := fmt.Sprintf("f%03d.txt", i)
		if i == 7 {
			name = "evil.lnk.floe-blocked"
		}
		tally.add(transfer.FileDone{SavedName: name, Bytes: 10, Verified: i%2 == 0, Renamed: i == 7})
	}
	r := tally.result(201, "D:\\x")
	if r.Files != 201 || r.Saved != 201 || len(r.Names) != 200 || r.Bytes != 2010 || r.Verified != 101 || r.Renamed != 1 {
		t.Fatalf("result files %d saved %d names %d bytes %d verified %d renamed %d", r.Files, r.Saved, len(r.Names), r.Bytes, r.Verified, r.Renamed)
	}
	if r.Names[0] != "f000.txt" || r.Names[199] != "f199.txt" {
		t.Fatalf("names kept %q .. %q, want the first 200 in order", r.Names[0], r.Names[199])
	}
}

// TestRequestResultRenamedOnlyForHookRenames (A2-04): Renamed counts the files
// the name hook renamed (FileDone.Renamed), never a name that only ends in
// .floe-blocked. A visitor's own notes.floe-blocked is saved as sent and
// counts 0; the hook's a.lnk.floe-blocked counts 1.
func TestRequestResultRenamedOnlyForHookRenames(t *testing.T) {
	var tally dropTally
	tally.add(transfer.FileDone{SavedName: "notes.floe-blocked", Bytes: 4, Verified: true})
	if r := tally.result(1, "D:\\x"); r.Renamed != 0 {
		t.Fatalf("a visitor file already named notes.floe-blocked counts Renamed %d, want 0", r.Renamed)
	}
	tally.add(transfer.FileDone{SavedName: "a.lnk.floe-blocked", Bytes: 4, Verified: true, Renamed: true})
	if r := tally.result(2, "D:\\x"); r.Renamed != 1 || r.Saved != 2 {
		t.Fatalf("after the hook renamed a.lnk: Renamed %d of %d saved, want 1 of 2", r.Renamed, r.Saved)
	}
}

// TestRequestResultSizesBesideNames (D-171): every kept name has its committed
// size at the same index, under the same cap, and the JSON carries them.
func TestRequestResultSizesBesideNames(t *testing.T) {
	var tally dropTally
	for i := 0; i < 203; i++ {
		tally.add(transfer.FileDone{SavedName: fmt.Sprintf("f%03d.txt", i), Bytes: int64(i * 3), Verified: true})
	}
	r := tally.result(203, "D:\\x")
	if len(r.Sizes) != len(r.Names) || len(r.Sizes) != 200 {
		t.Fatalf("sizes %d names %d, want 200 each", len(r.Sizes), len(r.Names))
	}
	for i, n := range r.Sizes {
		if n != int64(i*3) {
			t.Fatalf("size %d = %d, want %d (the file's own committed bytes)", i, n, i*3)
		}
	}
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"sizes":[0,3,6,`) {
		t.Fatalf("JSON carries no sizes: %s", b[:120])
	}
	// A snapshot copy does not share the slice with the lane.
	l := &requestLane{state: "done", result: &r}
	l.result.Sizes[0] = 0
	s := l.snapshotLocked()
	s.Result.Sizes[0] = 99
	if l.result.Sizes[0] != 0 {
		t.Fatal("the snapshot's sizes alias the lane's")
	}
}

// TestVolumeLacksMarkFailsSafe (S-7): the Done view's not-scanned line stays
// unless the volume positively says it carries named streams. A volume that
// says no, and one that could not be asked at all (an error beside a yes is
// still no answer), lack the mark.
func TestVolumeLacksMarkFailsSafe(t *testing.T) {
	for _, c := range []struct {
		name    string
		carries bool
		err     error
		want    bool
	}{
		{"carries named streams", true, nil, false},
		{"no named streams", false, nil, true},
		{"could not be asked", false, errors.New("boom"), true},
		{"a yes beside an error", true, errors.New("boom"), true},
	} {
		setVar(t, &requestVolumeStreamsFn, func(string) (bool, error) { return c.carries, c.err })
		if got := volumeLacksMark(`D:\x`); got != c.want {
			t.Errorf("%s: volumeLacksMark = %v, want %v", c.name, got, c.want)
		}
	}
}

// TestRunRequestDropResultFlagsAVolumeWithoutNamedStreams (S-7): a done drop's
// result says whether its folder's volume can carry the Windows downloaded-file
// mark, asked of the drop's own folder. The Done view draws the not-scanned
// line from this flag alone, so a volume that cannot be marked keeps it.
func TestRunRequestDropResultFlagsAVolumeWithoutNamedStreams(t *testing.T) {
	for _, c := range []struct {
		name    string
		carries bool
		want    bool
	}{
		{"a volume with named streams", true, false},
		{"a volume without named streams", false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			var mu sync.Mutex
			var asked []string
			setVar(t, &requestVolumeStreamsFn, func(dir string) (bool, error) {
				mu.Lock()
				defer mu.Unlock()
				asked = append(asked, dir)
				return c.carries, nil
			})
			a, _, f, room, _ := dropApp(t, nil)
			paths := writeFiles(t, t.TempDir(), map[string][]byte{"a.txt": randomBytes(t, 1<<10)})
			v := joinVisitor(t, f, room)
			v.connect(t)
			sent := make(chan error, 1)
			go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
			acceptNext(t, a)
			select {
			case err := <-sent:
				if err != nil {
					t.Fatalf("the visitor's send: %v", err)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("the send did not finish")
			}
			v.leave()
			s := waitState(t, a, 15*time.Second, "done")
			if s.Result == nil || s.Result.NoNamedStreams != c.want {
				t.Fatalf("result %+v, want NoNamedStreams %v", s.Result, c.want)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(asked) == 0 || asked[len(asked)-1] != s.Result.Folder {
				t.Fatalf("the volume was asked about %q, want the drop's own folder %q", asked, s.Result.Folder)
			}
		})
	}
}

// blockedVolume stands in a volume whose answer does not come: it holds the
// question until release is closed or five seconds pass (a network share that
// stops answering holds the real handle open for the SMB timeout), then says
// it carries named streams. returned closes once the stub has handed its late
// answer back.
type blockedVolume struct {
	release  chan struct{}
	returned chan struct{}
	once     sync.Once
}

func newBlockedVolume(t *testing.T) *blockedVolume {
	b := &blockedVolume{release: make(chan struct{}), returned: make(chan struct{})}
	t.Cleanup(b.let)
	return b
}

func (b *blockedVolume) let() { b.once.Do(func() { close(b.release) }) }

func (b *blockedVolume) ask(string) (bool, error) {
	defer close(b.returned)
	select {
	case <-b.release:
	case <-time.After(5 * time.Second):
	}
	return true, nil
}

// askingGoroutines counts goroutines still inside volumeMark's own ask.
func askingGoroutines() int {
	buf := make([]byte, 1<<20)
	buf = buf[:runtime.Stack(buf, true)]
	n := 0
	for _, g := range strings.Split(string(buf), "\n\n") {
		if strings.Contains(g, "volumeMark.func") {
			n++
		}
	}
	return n
}

// TestRunRequestDropDoesNotWaitOnASlowVolume (RC-1): the volume question for
// the Done view's not-scanned line is asked after the last file committed, and
// on a share that stops answering the handle open can hold for the SMB timeout.
// The lane still reaches done within the bound, with the line kept (the volume
// counts as unable to be asked), and the late answer changes nothing.
func TestRunRequestDropDoesNotWaitOnASlowVolume(t *testing.T) {
	vol := newBlockedVolume(t)
	setVar(t, &requestVolumeStreamsFn, vol.ask)
	a, _, f, room, _ := dropApp(t, nil)
	paths := writeFiles(t, t.TempDir(), map[string][]byte{"a.txt": randomBytes(t, 1<<10)})
	v := joinVisitor(t, f, room)
	v.connect(t)
	sent := make(chan error, 1)
	go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
	acceptNext(t, a)
	select {
	case err := <-sent:
		if err != nil {
			t.Fatalf("the visitor's send: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the send did not finish")
	}
	v.leave()
	// The stub holds for 5 s; the bound is shorter, so done must arrive first.
	s := waitState(t, a, 4*time.Second, "done")
	select {
	case <-vol.returned:
		t.Fatal("the stub answered before done: it never blocked, so the test proves nothing")
	default:
	}
	if s.Result == nil || !s.Result.NoNamedStreams {
		t.Fatalf("result %+v, want NoNamedStreams true: a volume that could not be asked keeps the line", s.Result)
	}
	vol.let()
	select {
	case <-vol.returned:
	case <-time.After(5 * time.Second):
		t.Fatal("the stub never returned after release")
	}
	waitFor(t, 5*time.Second, "the late answer to be dropped", func() bool { return askingGoroutines() == 0 })
	if got := stateOf(a); got.State != "done" || got.Result == nil || !got.Result.NoNamedStreams {
		t.Fatalf("after the late answer: state %q result %+v, want done with NoNamedStreams still true", got.State, got.Result)
	}
}

// TestVolumeLacksMarkBoundsTheQuestion (RC-1): a question that outlasts the
// bound counts as unable (the line stays), the call returns at the bound and not
// at the answer, and the goroutine that was asking ends on its own once the
// answer comes, instead of leaking on a send nobody receives.
func TestVolumeLacksMarkBoundsTheQuestion(t *testing.T) {
	setVar(t, &requestVolumeStreamsBound, 100*time.Millisecond)
	vol := newBlockedVolume(t)
	setVar(t, &requestVolumeStreamsFn, vol.ask)
	start := time.Now()
	if !volumeLacksMark(`D:\x`) {
		t.Fatal("a question that timed out: volumeLacksMark = false, want true (unable counts as no mark)")
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Fatalf("volumeLacksMark took %v, want about the 100 ms bound, not the stub's 5 s", took)
	}
	if askingGoroutines() == 0 {
		t.Fatal("no goroutine is asking: the stack scan cannot see the question, so the leak check below proves nothing")
	}
	vol.let()
	waitFor(t, 5*time.Second, "the asking goroutine to end after the late answer", func() bool { return askingGoroutines() == 0 })

	// An answer inside the bound still counts, in both directions.
	setVar(t, &requestVolumeStreamsBound, 5*time.Second)
	setVar(t, &requestVolumeStreamsFn, func(string) (bool, error) { return true, nil })
	if volumeLacksMark(`D:\x`) {
		t.Error("a volume that answers yes in time: volumeLacksMark = true, want false")
	}
	setVar(t, &requestVolumeStreamsFn, func(string) (bool, error) { return false, nil })
	if !volumeLacksMark(`D:\x`) {
		t.Error("a volume that answers no in time: volumeLacksMark = false, want true")
	}
}

// TestRunRequestDropHideIPWithoutRelayReopens: Hide my IP is read at pairing,
// so turning it on after Make link holds the next pairing to a relay. With no
// TURN URL in the list, the room reopens and the link waits with no-relay
// before any offer leaves.
func TestRunRequestDropHideIPWithoutRelayReopens(t *testing.T) {
	a, _, f, room, _ := dropApp(t, nil)
	a.mu.Lock()
	a.cfg.HideIP = true
	a.mu.Unlock()
	joinVisitor(t, f, room)
	waitSnap(t, a, 10*time.Second, "waiting", "no-relay")
	waitFor(t, 5*time.Second, "request-reopen", func() bool { return f.count("request-reopen") >= 1 })
	f.mu.Lock()
	offers := f.hostSignals
	f.mu.Unlock()
	if offers != 0 {
		t.Fatalf("%d signals left the host without a relay", offers)
	}
}

// TestRequestPromptFolderAtDriveRoot (deep QA A2-05): a drive-root Save to
// names the drive on the prompt, not a bare separator.
func TestRequestPromptFolderAtDriveRoot(t *testing.T) {
	// deep QA A2-05: filepath.Base of a drive root is a bare separator, so a
	// Save to of D:\ drew "\Acme 2026-10-08 1405" on the prompt. promptBase is
	// pure; one prompt is built end to end (a share root there would ask a
	// server for its free space).
	if runtime.GOOS != "windows" {
		t.Skip("drive and share roots are Windows paths")
	}
	for saveDir, want := range map[string]string{
		`D:\`:                   `D:\`,
		`\\server\share\`:       `\\server\share\`,
		`D:\Footage`:            `Footage`,
		`C:\Users\x\Downloads\`: `Downloads`,
	} {
		if got := promptBase(saveDir); got != want {
			t.Errorf("promptBase(%q) = %q, want %q", saveDir, got, want)
		}
	}
	now := time.Date(2026, 10, 8, 14, 5, 0, 0, time.Local)
	got := requestPromptFor(requestPairing{saveDir: `D:\`, label: "Acme"}, transfer.IncomingInfo{Files: 1, TotalBytes: 1}, "", now).Folder
	if want := `D:\` + dropFolderName("Acme", now); got != want {
		t.Errorf("Save to the D: root: prompt folder %q, want %q", got, want)
	}
}

// TestRequestPromptWarnsOnlyAboutSpaceAndTheRelay: the prompt's warning codes
// are low-space and relay-over-cap and nothing else, the two the frontend has
// a line for (requestCopy.ts warningLine, P4 and P6). There is no drive-limit
// code: a first file past the save drive's largest file never reaches a prompt,
// because the engine refuses it before OnIncoming and Decide (the engine's own
// TestUniversalVolumeMaxRefusesFileTooLargeForFolder pins that order), so the
// prompt has nothing to warn about and asks the volume nothing of the kind.
// The relay code follows the route as well as Hide my IP, which is why its
// line names the relay and not the setting.
func TestRequestPromptWarnsOnlyAboutSpaceAndTheRelay(t *testing.T) {
	over := transfer.RelaySizeLimit + 1
	in := func(files int, total, first int64) transfer.IncomingInfo {
		return transfer.IncomingInfo{Files: files, TotalBytes: total, FirstSize: first}
	}
	for _, tc := range []struct {
		name   string
		free   int64
		hideIP bool
		route  string
		in     transfer.IncomingInfo
		want   string
	}{
		{"a 5 GiB first file, roomy drive, direct", 500 * gib, false, "direct", in(1, 5*gib, 5*gib), ""},
		{"a 5 GiB first file, route unknown", 500 * gib, false, "", in(1, 5*gib, 5*gib), ""},
		{"too little room", 3 * gib, false, "direct", in(3, 2*gib, 1<<20), "low-space"},
		{"over the cap on a relay, Hide my IP off", 500 * gib, false, "relay", in(2, over, 1<<20), "relay-over-cap"},
		{"over the cap with Hide my IP on, route unknown", 500 * gib, true, "", in(2, over, 1<<20), "relay-over-cap"},
		{"over the cap, direct, Hide my IP off", 500 * gib, false, "direct", in(2, over, 1<<20), ""},
		{"exactly the cap on a relay", 500 * gib, false, "relay", in(1, transfer.RelaySizeLimit, transfer.RelaySizeLimit), ""},
		{"too little room and over the cap", 3 * gib, true, "relay", in(1, 5*gib, 5*gib), "low-space,relay-over-cap"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setVar(t, &requestDiskFreeFn, func(string) (int64, error) { return tc.free, nil })
			p := requestPairing{saveDir: t.TempDir(), label: "x", hideIP: tc.hideIP}
			if got := strings.Join(requestPromptFor(p, tc.in, tc.route, time.Now()).Warnings, ","); got != tc.want {
				t.Fatalf("warnings %q, want %q", got, tc.want)
			}
		})
	}
}

// TestRequestDecideWindowStartsAtThePrompt (review 2a N3): the answer window
// runs from the moment the prompt's answer-by time was taken, not from after
// the flash, the title and the toast: a slow toast must not move the
// expired answer later, which would eat the margin before the visitor's own
// ack timer.
func TestRequestDecideWindowStartsAtThePrompt(t *testing.T) {
	const window, toast = 400 * time.Millisecond, 300 * time.Millisecond
	setVar(t, &requestDecideWindow, window)
	a := &App{notifyFn: func(string, string) { time.Sleep(toast) }, wake: &wakeGuard{onBlock: func() {}, onAllow: func() {}}}
	l := a.lane()
	l.flashFn, l.setTitleFn = func(bool) {}, func(string) {}
	l.emitFn = func(string, any) {}
	forceGen(a, 1)
	forceState(a, "connecting", 0)
	d := &requestDrop{closed: make(chan struct{}), abort: func(transfer.RefusalCode) {}}
	p := requestPairing{saveDir: filepath.Join(t.TempDir(), "Floe requests"), label: "x", stop: make(chan struct{})}
	start := time.Now()
	dec := a.requestDecide(1, p, d, transfer.IncomingInfo{Files: 1, TotalBytes: 4, FirstSize: 4})
	elapsed := time.Since(start)
	if dec.Kind != transfer.DecisionRefuse || dec.Code != transfer.CodeExpired {
		t.Fatalf("decision %+v, want the expired refusal", dec)
	}
	if elapsed >= window+toast-50*time.Millisecond {
		t.Fatalf("expired came %v after the prompt, want about %v: the toast's time came out of the window's margin", elapsed, window)
	}
}

// TestRunRequestDropAutoAcceptEndToEnd (D-173, G4 to G7): over real pion, a
// link made with Auto-accept on takes a drop that needs no asking with no
// prompt at all. The visitor's files arrive intact and verified, no snapshot
// is a prompt, TO4 and TO2 are the only notifications, no flash or title is
// set, the result marks the drop as accepted automatically, and no lane event
// carries the host token.
func TestRunRequestDropAutoAcceptEndToEnd(t *testing.T) {
	var att *attentionRec
	a, rec, f, room, _ := dropAppWith(t, true, func(a *App) {
		roomyVolume().install(t)
		att = watchAttention(a, nil)
	})
	files := map[string][]byte{"a.txt": randomBytes(t, 10<<10), "b.bin": randomBytes(t, 300<<10)}
	paths := writeFiles(t, t.TempDir(), files)
	v := joinVisitor(t, f, room)
	v.connect(t)
	sent := make(chan error, 1)
	go func() { sent <- v.sendFiles(paths, transfer.SendOptions{AckTimeout: time.Minute}) }()
	deadline := time.After(30 * time.Second)
	for done := false; !done; {
		select {
		case err := <-sent:
			if err != nil {
				t.Fatalf("the visitor's send: %v", err)
			}
			done = true
		case <-deadline:
			t.Fatal("the send did not finish")
		case <-time.After(20 * time.Millisecond):
			if s := stateOf(a); s.State == "deciding" {
				t.Fatalf("the automatic link asked: %+v (route %q)", s.Prompt, s.Route)
			}
		}
	}
	v.leave()
	s := waitState(t, a, 15*time.Second, "done")
	r := s.Result
	if r == nil || r.Files != 2 || r.Saved != 2 || r.Verified != 2 || !r.AutoAccepted {
		t.Fatalf("result %+v, want 2 files saved and verified, marked automatic", r)
	}
	for name, want := range files {
		got, err := os.ReadFile(filepath.Join(r.Folder, name))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s did not arrive intact: %v", name, err)
		}
	}
	for _, snap := range rec.all() {
		if snap.State == "deciding" || snap.Prompt != nil || snap.PromptGen != 0 {
			t.Fatalf("an automatic drop emitted a prompt: %+v", snap)
		}
	}
	titles, flashes, toasts := att.snapshot()
	if len(titles) != 0 || len(flashes) != 0 {
		t.Fatalf("title %q, flash %v on a drop that asked nothing", titles, flashes)
	}
	if len(toasts) != 2 || toasts[0] != to4 || toasts[1] != to2 {
		t.Fatalf("notifications %q, want TO4 then TO2", toasts)
	}
	token := f.tokenJoins()[0].token
	for _, js := range rec.allRaw() {
		for i := 0; i+8 <= len(token); i++ {
			if strings.Contains(js, token[i:i+8]) {
				t.Fatal("a lane event carries part of the host token")
			}
		}
	}
}

// TestRunRequestDropAutoAcceptRefusesHostileMetadataFirst (layer 1 before
// Decide): on a link made with Auto-accept on, a first metadata the limits
// refuse is refused before Decide ever runs, exactly as on a link made with
// it off: nothing is made under the save base and TO4 never fires.
func TestRunRequestDropAutoAcceptRefusesHostileMetadataFirst(t *testing.T) {
	var att *attentionRec
	a, _, f, room, base := dropAppWith(t, true, func(a *App) {
		roomyVolume().install(t)
		att = watchAttention(a, nil)
	})
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, strings.Repeat("d/", 40)+"f.txt", 4, 4))
	waitSnap(t, a, 10*time.Second, "stopped", "path-too-long")
	if got := treeUnder(t, base); len(got) != 0 {
		t.Fatalf("a refused first metadata left %q", got)
	}
	if n := att.count(to4[0], to4[1]); n != 0 {
		t.Fatalf("TO4 fired %d times for a drop the limits refused", n)
	}
}

// TestRunRequestDropAutoAcceptAbandonedQuietsTO4 (review 1 R2 a): over real
// pion, a visitor that closes its channel while its automatic Accept is being
// announced leaves no drop, and the link waits again. After two such pairings
// within 10 minutes the third automatic Accept sends no TO4; that third drop
// goes on, so the owner still sees it (the chip, Receiving, History).
func TestRunRequestDropAutoAcceptAbandonedQuietsTO4(t *testing.T) {
	var att *attentionRec
	var leaving atomic.Pointer[testVisitor]
	a, _, f, room, _ := dropAppWith(t, true, func(a *App) {
		roomyVolume().install(t)
		att = watchAttention(a, nil)
		a.notifyFn = func(title, body string) {
			att.toast(title, body)
			// The visitor goes while TO4 runs, before the engine's own check.
			if [2]string{title, body} == to4 {
				if v := leaving.Swap(nil); v != nil {
					v.leave()
					time.Sleep(300 * time.Millisecond)
				}
			}
		}
	})
	for i := 1; i <= 2; i++ {
		v := joinVisitor(t, f, room)
		v.connect(t)
		leaving.Store(v)
		v.sendText(metaFrame(1, 1, "a.bin", 4, 4))
		waitSnap(t, a, 15*time.Second, "waiting", "visitor-left")
		waitFor(t, 5*time.Second, "the room to reopen", f.roomOpen)
		if n := att.count(to4[0], to4[1]); n != i {
			t.Fatalf("pairing %d: %d TO4, want %d", i, n, i)
		}
		if s := stateOf(a); s.Result != nil {
			t.Fatalf("pairing %d: the link waits again with the abandoned drop's result %+v", i, s.Result)
		}
	}
	v := joinVisitor(t, f, room)
	v.connect(t)
	v.sendText(metaFrame(1, 1, "a.bin", 4, 4))
	waitState(t, a, 15*time.Second, "receiving")
	if n := att.count(to4[0], to4[1]); n != 2 {
		t.Fatalf("after two abandoned automatic Accepts in 10 minutes, the third sent TO4 again (%d in all)", n)
	}
	v.leave()
	waitState(t, a, 15*time.Second, "stopped")
}

// TestLinkServerRefusalNamesTheFixForEachDirection: the host rule
// (code.CheckLinkServer) for a code or link pasted into Receive. Floe Desktop
// chooses a server when Settings names one that is not api.floe.one, so a
// link from another server is refused while Floe uses floe.one, and a
// floe.one link while it uses another server. A code is never refused here.
func TestLinkServerRefusalNamesTheFixForEachDirection(t *testing.T) {
	const room = "6f1c2b9e-4a5d-4c3b-9f7e-2d1a0b9c8e7f"
	floe := "https://floe.one/#room=" + room
	other := "https://files.example.com/#room=" + room
	for _, c := range []struct {
		input, server string
		want          error
	}{
		{"olive-tiger-castle", defaultServer, nil},
		{"olive-tiger-castle", "https://files.example.com", nil},
		{floe, defaultServer, nil},
		{floe, "https://API.floe.one:443/", nil},
		{other, "https://files.example.com", nil},
		{floe, "https://files.example.com", errLinkFloeOneOtherServer},
		{other, defaultServer, errLinkOtherFloeServer},
		{other, "https://api.floe.one", errLinkOtherFloeServer},
	} {
		if got := linkServerRefusal(c.input, c.server); got != c.want {
			t.Errorf("linkServerRefusal(%q, %q) = %v, want %v", c.input, c.server, got, c.want)
		}
	}
	// The approved lines (round 6 of the docs final run), no closing period
	// like every line the desktop shows.
	if errLinkFloeOneOtherServer.Error() != "That link is for floe.one, but Floe is set to use another server. Clear Server address in Settings, then try again" ||
		errLinkOtherFloeServer.Error() != "That link is for another Floe server. Set its address as Server address in Settings, then try again" {
		t.Fatalf("the approved lines changed: %q, %q", errLinkFloeOneOtherServer, errLinkOtherFloeServer)
	}
}

// TestStartSendWalksTheFolderBeforeAnythingStarts: the folder is walked when
// Send is clicked, as floe send walks it before it connects. A link inside it
// that cannot be sent (one that points nowhere) is refused right there, so no
// code is registered and no receiver is left with an unexplained close.
func TestStartSendWalksTheFolderBeforeAnythingStarts(t *testing.T) {
	folder := filepath.Join(t.TempDir(), "album")
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(t.TempDir(), "gone"), filepath.Join(folder, "link")); err != nil {
		t.Skipf("cannot make a symbolic link here: %v", err)
	}
	a := &App{}
	err := a.StartSend([]string{folder}, false)
	if err == nil || !strings.Contains(err.Error(), "cannot read") {
		t.Fatalf("StartSend = %v, want the walk's refusal before the send starts", err)
	}
	if slotOf(a).busy {
		t.Fatal("a transfer was started")
	}
}

// heldWalk is a send kept inside StartSend's walk of its paths, as a large folder or a
// slow drive keeps one there.
type heldWalk struct {
	letGo  func()       // ends the walk; a second call does nothing
	answer <-chan error // what StartSend returned
}

// startHeldSend starts a's Send of one file and returns once its walk is under way. The
// walk ends at letGo, with refusal when that is not nil; every later walk is the real one.
func startHeldSend(t *testing.T, a *App, refusal error) heldWalk {
	t.Helper()
	walk := summarizeFn
	entered, release := make(chan struct{}), make(chan struct{})
	var held, freed sync.Once
	summarizeFn = func(paths []string) (transfer.Summary, error) {
		first := false
		held.Do(func() { first = true })
		if first {
			close(entered)
			<-release
			if refusal != nil {
				return transfer.Summary{}, refusal
			}
		}
		return walk(paths)
	}
	letGo := func() { freed.Do(func() { close(release) }) }
	paths := writeFiles(t, t.TempDir(), map[string][]byte{"canceled.bin": []byte("the canceled send's file")})
	answer := make(chan error, 1)
	returned := make(chan struct{})
	go func() {
		answer <- a.StartSend(paths, false)
		close(returned)
	}()
	t.Cleanup(func() {
		letGo()
		<-returned
		summarizeFn = walk
	})
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		t.Fatal("StartSend never walked its paths")
	}
	return heldWalk{letGo: letGo, answer: answer}
}

// duringWalk runs fn, which takes a.mu, and fails when it does not return: CancelTransfer
// and closeBlocked must never wait for the walk, and the window's own thread makes the
// second of the two calls.
func duringWalk(t *testing.T, what string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		fn()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatalf("%s waits for the walk", what)
	}
}

// TestCancelDuringTheWalkStartsNothing: a Cancel pressed while Send is still reading a
// folder ends that send. StartSend claimed the slot only after the walk, and the claim
// undid the Cancel: the window said Canceled, and the send took a code and waited for a
// receiver that nobody knew about.
func TestCancelDuringTheWalkStartsNothing(t *testing.T) {
	f := roomFake(t)
	a, sent := transferApp(t, f)
	walk := startHeldSend(t, a, nil)
	duringWalk(t, "CancelTransfer", a.CancelTransfer)
	walk.letGo()
	if err := <-walk.answer; err != nil {
		t.Fatalf("StartSend = %v after a Cancel, want nothing", err)
	}
	if slotOf(a).busy {
		t.Fatal("the canceled send went on")
	}
	f.mu.Lock()
	hits := f.turnHits
	f.mu.Unlock()
	if hits != 0 || f.count("join-room") != 0 || len(sent.of("send:code")) != 0 {
		t.Fatalf("the canceled send reached the server: %d TURN requests, %d joins, %d codes", hits, f.count("join-room"), len(sent.of("send:code")))
	}
}

// TestCanceledWalkNeverTakesTheNextSendsPlace: Cancel during a long walk, then Send of
// something else. When the first walk ends, the second send keeps its code, its link and
// its receiver. The first used to take the slot, and its code replaced the one on screen.
func TestCanceledWalkNeverTakesTheNextSendsPlace(t *testing.T) {
	f := roomFake(t)
	a, sent := transferApp(t, f)
	walk := startHeldSend(t, a, nil)
	duringWalk(t, "CancelTransfer", a.CancelTransfer)
	data, link, _ := startSend(t, a, sent)
	before := slotOf(a)

	walk.letGo()
	if err := <-walk.answer; err != nil {
		t.Fatalf("the canceled StartSend = %v, want nothing", err)
	}
	if now := slotOf(a); now.gen != before.gen || !now.busy {
		t.Fatalf("the canceled send took the next one's place: generation %d, then %d, busy %v", before.gen, now.gen, now.busy)
	}

	receiver, _ := transferApp(t, f)
	dir, err := receiver.ReceiveByCode(link, t.TempDir(), false, false)
	if err != nil {
		t.Fatalf("the receive of the second send's link: %v", err)
	}
	sent.wait(t, 15*time.Second, "send:done")
	if got, err := os.ReadFile(filepath.Join(dir, "a.bin")); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("the second send's file did not arrive intact: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "canceled.bin")); err == nil {
		t.Fatal("the canceled send's file arrived")
	}
	if n := len(sent.of("send:code")); n != 1 {
		t.Fatalf("the window was given %d codes, want the second send's alone", n)
	}
	f.mu.Lock()
	hits := f.turnHits
	f.mu.Unlock()
	if joins := f.count("join-room"); hits != 2 || joins != 2 {
		t.Fatalf("the server saw %d TURN requests and %d joins, want the second send's and its receiver's", hits, joins)
	}
}

// TestWalkRefusedAfterCancelSaysNothing: the window says Canceled by then, or shows the
// next send, and either would give way to an error about the send that was canceled.
func TestWalkRefusedAfterCancelSaysNothing(t *testing.T) {
	for _, next := range []bool{false, true} {
		t.Run(fmt.Sprintf("next send waiting %v", next), func(t *testing.T) {
			a, sent := transferApp(t, roomFake(t))
			walk := startHeldSend(t, a, errors.New("cannot read album"))
			duringWalk(t, "CancelTransfer", a.CancelTransfer)
			if next {
				startSend(t, a, sent)
			}
			walk.letGo()
			if err := <-walk.answer; err != nil {
				t.Fatalf("StartSend = %v after a Cancel, want nothing", err)
			}
			if slotOf(a).busy != next {
				t.Fatalf("the slot is busy %v, want %v", !next, next)
			}
		})
	}
}

// TestCloseAsksDuringTheWalk: the window reads Setting up... while the folder is read, so
// closing it asks first, as it does for the rest of the send, and not after a Cancel.
func TestCloseAsksDuringTheWalk(t *testing.T) {
	a, _ := transferApp(t, roomFake(t))
	walk := startHeldSend(t, a, nil)
	var asks bool
	duringWalk(t, "closeBlocked", func() { asks = a.closeBlocked() })
	if !asks {
		t.Error("closing the window during the walk asks nothing")
	}
	duringWalk(t, "CancelTransfer", a.CancelTransfer)
	duringWalk(t, "closeBlocked", func() { asks = a.closeBlocked() })
	if asks {
		t.Error("closing the window after a Cancel still asks")
	}
	walk.letGo()
	<-walk.answer
	if a.closeBlocked() {
		t.Error("closing the window once the canceled walk has ended asks again")
	}
}

// TestRefusedWalkLeavesNothingRunning: a refusal nobody canceled is returned for the
// window to show, and it gives the slot back, or closing Floe would ask for ever.
func TestRefusedWalkLeavesNothingRunning(t *testing.T) {
	gone := filepath.Join(t.TempDir(), "gone")
	for _, c := range []struct {
		what  string
		paths []string
		want  string
	}{
		{"a path that is gone", []string{gone}, "cannot read " + gone},
		{"a folder with no file in it", []string{t.TempDir()}, "no files"},
	} {
		a := &App{}
		err := a.StartSend(c.paths, false)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: StartSend = %v, want %q", c.what, err, c.want)
		}
		if slotOf(a).busy || a.closeBlocked() {
			t.Errorf("%s: the refused send still holds the slot", c.what)
		}
		if slotOf(a).gen == 0 {
			t.Errorf("%s: the paths were read before the send was claimed, so a Cancel meanwhile is lost", c.what)
		}
	}
}

// TestAnEmptySelectionHoldsNothing: a send of nothing is refused and holds no slot.
func TestAnEmptySelectionHoldsNothing(t *testing.T) {
	a := &App{}
	if err := a.StartSend(nil, false); err == nil || a.closeBlocked() {
		t.Fatalf("StartSend of nothing = %v, and a close asks %v", err, a.closeBlocked())
	}
}

// TestCancelWithNothingRunningLeavesTheNextSendAlone: Start over calls CancelTransfer
// with nothing running too, and the send after it is a new one.
func TestCancelWithNothingRunningLeavesTheNextSendAlone(t *testing.T) {
	a, sent := transferApp(t, roomFake(t))
	a.CancelTransfer()
	if _, _, phrase := startSend(t, a, sent); phrase != fakeCode {
		t.Fatalf("the send after a Cancel shared code %q", phrase)
	}
}

// TestReceiveByCodeChecksTheLinkServerInOrder pins the wiring the helper test
// cannot see: in receiveByCode the host rule runs after code.ResolveLink (so a
// request link keeps its own sentence) and before the first network call for
// a link, and ReceiveByCode treats its two refusals as a paste mix-up, with
// no failure toast. Read from the source, as server.test.js pins the order of
// the upgrade handler.
func TestReceiveByCodeChecksTheLinkServerInOrder(t *testing.T) {
	src, err := os.ReadFile("transfer.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	start := strings.Index(s, "func (a *App) receiveByCode(")
	if start < 0 {
		t.Fatal("receiveByCode not found")
	}
	body := s[start:]
	resolve := strings.Index(body, "code.ResolveLink(server, codeOrLink)")
	check := strings.Index(body, "linkServerRefusal(codeOrLink, server)")
	fetch := strings.Index(body, "ice.FetchDetail(server)")
	if resolve < 0 || check < 0 || fetch < 0 || !(resolve < check && check < fetch) {
		t.Fatalf("want code.ResolveLink, then linkServerRefusal, then ice.FetchDetail; offsets %d, %d, %d", resolve, check, fetch)
	}
	wrapper := s[strings.Index(s, "func (a *App) ReceiveByCode("):start]
	if !strings.Contains(wrapper, "errors.Is(err, errLinkFloeOneOtherServer) || errors.Is(err, errLinkOtherFloeServer)") {
		t.Fatal("ReceiveByCode no longer keeps the failure toast off a link for another server")
	}
}

// A stop past the receiver's first answer never says nothing was sent, and Desktop
// reads it through errors.ts as the ordinary stop. Before an answer those frames keep
// their sentences, which are then true (final audit report 27 F1).
func TestSendEndPastAnAnswer(t *testing.T) {
	want := (&transfer.PeerStoppedError{Code: transfer.CodeStopped}).Error()
	for _, code := range []transfer.RefusalCode{transfer.CodeDeclined, transfer.CodeExpired, transfer.CodeUnverified} {
		stop := &transfer.PeerStoppedError{Code: code}
		if got := sendEnd(stop, false, true).Error(); got != want {
			t.Errorf("%s past an answer: %q, want %q", code, got, want)
		}
		if got := sendEnd(stop, false, false).Error(); got != stop.Error() {
			t.Errorf("%s before an answer: %q, want %q", code, got, stop.Error())
		}
	}
	full := &transfer.PeerStoppedError{Code: transfer.CodeDiskFull}
	if got := sendEnd(full, false, true).Error(); got != full.Error() {
		t.Errorf("disk-full past an answer: %q", got)
	}
}
