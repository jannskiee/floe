package peer

// What a relay-only connection lets the other side learn about this device: the
// relay's address and nothing else. The live tests run a TURN server of their
// own on this machine and read every frame the engine sends, or listen for what
// it asks the local network.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"net"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/logging"
	"github.com/pion/turn/v5"
	"github.com/pion/webrtc/v4"
	"golang.org/x/net/ipv4"
)

// relayTestIP is the first private IPv4 address of an interface that is up and
// not the loopback, which peer.New gathers nothing on.
func relayTestIP(t *testing.T) string {
	t.Helper()
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatalf("interfaces: %v", err)
	}
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok {
				if ip4 := ipn.IP.To4(); ip4 != nil && ip4.IsPrivate() {
					return ip4.String()
				}
			}
		}
	}
	t.Skip("no private IPv4 address on an interface that is up")
	return ""
}

// localRelay is a TURN server on ip, over UDP and TCP, that says its relayed
// addresses are on public. Its secret is new each run and its log is dropped.
// The two tests that need it have run on Windows and Linux only, so they are
// left out on macOS until a run there has shown that they pass.
func localRelay(t *testing.T, ip, public string) (udpURL, tcpURL, user, pass string) {
	t.Helper()
	if runtime.GOOS == "darwin" {
		t.Skip("a relay inside this test has not been run on macOS yet")
	}
	key := make([]byte, 16)
	if _, err := rand.Read(key); err != nil {
		t.Fatalf("TURN secret: %v", err)
	}
	secret := hex.EncodeToString(key)
	pc, err := net.ListenPacket("udp4", ip+":0")
	if err != nil {
		t.Fatalf("TURN over UDP: %v", err)
	}
	ln, err := net.Listen("tcp4", ip+":0")
	if err != nil {
		_ = pc.Close()
		t.Fatalf("TURN over TCP: %v", err)
	}
	quiet := logging.NewDefaultLoggerFactory()
	quiet.Writer = &bytes.Buffer{}
	gen := func() turn.RelayAddressGenerator {
		return &turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP(public), Address: ip}
	}
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm:             "floe.test",
		AuthHandler:       turn.NewLongTermAuthHandler(secret, quiet.NewLogger("auth")),
		LoggerFactory:     quiet,
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: pc, RelayAddressGenerator: gen()}},
		ListenerConfigs:   []turn.ListenerConfig{{Listener: ln, RelayAddressGenerator: gen()}},
	})
	if err != nil {
		t.Fatalf("TURN server: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	user, pass, err = turn.GenerateLongTermCredentials(secret, time.Hour)
	if err != nil {
		t.Fatalf("TURN credentials: %v", err)
	}
	return "turn:" + pc.LocalAddr().String() + "?transport=udp", "turn:" + ln.Addr().String() + "?transport=tcp", user, pass
}

// ownAddresses is every address this machine has, the loopback's left out.
func ownAddresses(t *testing.T) []string {
	t.Helper()
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatalf("interface addresses: %v", err)
	}
	var own []string
	for _, a := range addrs {
		if ipn, ok := a.(*net.IPNet); ok && !ipn.IP.IsLoopback() {
			own = append(own, ipn.IP.String())
		}
	}
	return own
}

// TestRelayOnlyNamesNoAddressOfThisDevice reads every frame a relay-only
// connection sends until gathering has ended. The promise of --relay-only and
// Hide my IP is that the peer sees the relay's address and not this device's,
// and pion's relay candidates carry the address of the socket that reached the
// relay (raddr and rport), which is this device's own.
func TestRelayOnlyNamesNoAddressOfThisDevice(t *testing.T) {
	const relayed = "203.0.113.7" // TEST-NET-3: never an address of this machine
	ip := relayTestIP(t)
	udpURL, tcpURL, user, pass := localRelay(t, ip, relayed)
	for name, url := range map[string]string{"over UDP": udpURL, "over TCP": tcpURL} {
		for _, role := range []string{"sender", "receiver"} {
			t.Run(role+" "+name, func(t *testing.T) {
				sc, s := joinedClient(t, role)
				conn, err := New([]webrtc.ICEServer{{URLs: []string{url}, Username: user, Credential: pass}}, sc, WithRelayOnly())
				if err != nil {
					t.Fatalf("New: %v", err)
				}
				gathered := webrtc.GatheringCompletePromise(conn.pc)
				if role == "sender" {
					runSetup(t, conn, conn.SetupAsSender)
				} else {
					runSetup(t, conn, conn.SetupAsReceiver)
					tell(t, s, signalPayload{Type: "offer", SDP: offerFrom(t).SDP})
				}
				select {
				case <-gathered:
				case <-time.After(20 * time.Second):
					t.Fatal("gathering did not end")
				}
				// The last candidate is handed over before gathering reads as
				// complete, and frames keep their order: once this one is here,
				// every one before it is too.
				if err := sc.SendSignal(map[string]string{"type": "last"}); err != nil {
					t.Fatalf("SendSignal: %v", err)
				}
				own, relays := ownAddresses(t), 0
				for limit := time.After(5 * time.Second); ; {
					var f setupFrame
					select {
					case f = <-s.frames:
					case <-limit:
						t.Fatal("the last frame never arrived")
					}
					raw := string(f.Signal)
					if strings.Contains(raw, `"last"`) {
						break
					}
					for _, a := range own {
						if strings.Contains(raw, a) {
							t.Errorf("a frame names this device's own address %s:\n%s", a, raw)
						}
					}
					var sig struct {
						Candidate webrtc.ICECandidateInit `json:"candidate"`
					}
					if json.Unmarshal(f.Signal, &sig) != nil || sig.Candidate.Candidate == "" {
						continue
					}
					relays++
					if !strings.Contains(sig.Candidate.Candidate, " "+relayed+" ") || !strings.Contains(sig.Candidate.Candidate, " typ relay raddr 0.0.0.0 rport 9") {
						t.Errorf("candidate = %q, want the relay's own address and raddr 0.0.0.0 rport 9 (RFC 8839, 5.1)", sig.Candidate.Candidate)
					}
				}
				if relays == 0 {
					t.Fatal("no relay candidate was sent, so the run shows nothing")
				}
			})
		}
	}
}

// tell sends the connection under test a signal from the other side.
func tell(t *testing.T, s *setupWS, signal signalPayload) {
	t.Helper()
	if err := s.ws.WriteJSON(map[string]any{"type": "signal", "signal": signal}); err != nil {
		t.Fatalf("signal: %v", err)
	}
}

// multicastQuestions is every packet multicast DNS carries on this machine's
// networks until the test ends. Go turns loopback off on a multicast listener,
// and on Windows that setting is the reader's: without the line that turns it
// on, nothing this machine asks is heard.
func multicastQuestions(t *testing.T) <-chan []byte {
	t.Helper()
	group := &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: 5353}
	l, err := net.ListenMulticastUDP("udp4", nil, group)
	if err != nil {
		t.Skipf("cannot listen for multicast DNS: %v", err)
	}
	packets, stop := make(chan []byte, 64), make(chan struct{})
	t.Cleanup(func() { close(stop); _ = l.Close() })
	p := ipv4.NewPacketConn(l)
	_ = p.SetMulticastLoopback(true)
	ifaces, _ := net.Interfaces()
	for i := range ifaces {
		_ = p.JoinGroup(&ifaces[i], group) // refused by one without multicast
	}
	go func() {
		buf := make([]byte, 9000) // the longest mDNS message (RFC 6762, 17)
		for {
			n, _, err := l.ReadFrom(buf)
			if err != nil {
				return
			}
			select {
			case packets <- bytes.Clone(buf[:n]):
			case <-stop:
				return
			}
		}
	}()
	return packets
}

// TestRelayOnlyAsksTheNetworkForNoName gives two connections a candidate whose
// address is a .local name, as browsers send them, and listens for the
// question that looks the name up. It leaves from this device's own address and
// carries a name the peer chose, so a peer on the same network could tell whose
// question it is. The ordinary connection must be heard asking, or the silence
// of the relay-only one shows nothing.
func TestRelayOnlyAsksTheNetworkForNoName(t *testing.T) {
	asked := multicastQuestions(t)
	give := func(name string, opts ...Option) {
		sc, s := joinedClient(t, "receiver")
		conn, err := New(nil, sc, opts...)
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		runSetup(t, conn, conn.SetupAsReceiver)
		mid, line := "0", uint16(0)
		tell(t, s, signalPayload{Type: "offer", SDP: offerFrom(t).SDP})
		tell(t, s, signalPayload{Candidate: &webrtc.ICECandidateInit{
			Candidate: "candidate:1 1 udp 2113937151 " + name + ".local 50000 typ host", SDPMid: &mid, SDPMLineIndex: &line}})
	}
	hiding, ordinary := uuid.NewString(), uuid.NewString()
	give(hiding, WithRelayOnly())
	give(ordinary)
	var first time.Time
	for limit := time.After(8 * time.Second); ; {
		select {
		case p := <-asked:
			switch {
			case bytes.Contains(p, []byte(hiding)):
				t.Fatal("a relay-only connection asked the local network for a name the peer chose")
			case !bytes.Contains(p, []byte(ordinary)):
			case first.IsZero():
				first = time.Now()
			case time.Since(first) > 900*time.Millisecond:
				return // pion asks once a second: the other had its turn as well
			}
		case <-limit:
			if first.IsZero() {
				t.Skip("this machine carries no multicast DNS question back to itself")
			}
			return
		}
	}
}

// TestRelayOnlyStillConnects sends a message between two relay-only
// connections through a local relay, so what the other side is told is still
// enough to reach this one.
func TestRelayOnlyStillConnects(t *testing.T) {
	ip := relayTestIP(t)
	udpURL, _, user, pass := localRelay(t, ip, ip)
	servers := []webrtc.ICEServer{{URLs: []string{udpURL}, Username: user, Credential: pass}}
	side := func(role string) (*Connection, *setupWS) {
		sc, s := joinedClient(t, role)
		conn, err := New(servers, sc, WithRelayOnly())
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		t.Cleanup(conn.Close)
		return conn, s
	}
	send, sendWS := side("sender")
	recv, recvWS := side("receiver")
	var wg sync.WaitGroup
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop); wg.Wait() })
	carry := func(from, to *setupWS) {
		defer wg.Done()
		for {
			select {
			case f := <-from.frames:
				_ = to.ws.WriteJSON(map[string]any{"type": "signal", "signal": f.Signal})
			case <-stop:
				return
			}
		}
	}
	wg.Add(2)
	go carry(sendWS, recvWS)
	go carry(recvWS, sendWS)

	sent, got := runSetup(t, send, send.SetupAsSender), runSetup(t, recv, recv.SetupAsReceiver)
	now := time.Now()
	if _, err := waitSetup(t, sent, now, 30*time.Second); err != nil {
		t.Fatalf("SetupAsSender: %v", err)
	}
	if _, err := waitSetup(t, got, now, 30*time.Second); err != nil {
		t.Fatalf("SetupAsReceiver: %v", err)
	}
	if kind, _ := send.ConnectionType(); kind != "relay" {
		t.Errorf("ConnectionType = %q, want relay", kind)
	}
}

// TestHideRelatedAddress is the rule by itself: the blank is of the relayed
// address's own family, whatever family the relay was reached over.
func TestHideRelatedAddress(t *testing.T) {
	for _, tc := range []struct {
		name     string
		in, want webrtc.ICECandidate
	}{
		{"an IPv4 relay reached over IPv4",
			webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeRelay, Address: "203.0.113.7", Port: 50000, RelatedAddress: "192.168.1.20", RelatedPort: 61234},
			webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeRelay, Address: "203.0.113.7", Port: 50000, RelatedAddress: "0.0.0.0", RelatedPort: 9}},
		{"an IPv4 relay reached over IPv6",
			webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeRelay, Address: "203.0.113.7", Port: 50000, RelatedAddress: "2001:db8::20", RelatedPort: 61234},
			webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeRelay, Address: "203.0.113.7", Port: 50000, RelatedAddress: "0.0.0.0", RelatedPort: 9}},
		{"an IPv6 relay",
			webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeRelay, Address: "2001:db8::7", Port: 50000, RelatedAddress: "2001:db8::20", RelatedPort: 61234},
			webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeRelay, Address: "2001:db8::7", Port: 50000, RelatedAddress: "::", RelatedPort: 9}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.in
			hideRelatedAddress(&got)
			if got != tc.want {
				t.Errorf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}

// TestNewHidesUnderRelayOnly reads New for the two things relayOnly has to do,
// each a statement of its own that hangs on that option and nothing else: the
// candidate handler blanks the related address before it writes a candidate
// out, and a peer's .local names are not looked up. The live tests above skip
// on a machine with no private IPv4 address or no multicast, and two of them on
// macOS; this one never does.
func TestNewHidesUnderRelayOnly(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "connection.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var body, handler []ast.Stmt
	handlers, written := 0, 0
	ast.Inspect(file, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.FuncDecl:
			if n.Recv == nil && n.Name.Name == "New" {
				body = n.Body.List
			}
		case *ast.CallExpr:
			sel, ok := n.Fun.(*ast.SelectorExpr)
			switch {
			case !ok:
			case sel.Sel.Name == "ToJSON":
				written++
			case sel.Sel.Name == "OnICECandidate" && len(n.Args) == 1:
				handlers++
				if lit, ok := n.Args[0].(*ast.FuncLit); ok {
					handler = lit.Body.List
				}
			}
		}
		return true
	})
	if handlers != 1 || written != 1 {
		t.Fatalf("connection.go has %d candidate handlers and writes a candidate out %d times, want 1 and 1; does each hide the address?", handlers, written)
	}
	// comes reports whether the statement want stands in list ahead of the
	// first one that holds end.
	comes := func(list []ast.Stmt, want, end string) bool {
		for _, stmt := range list {
			var b strings.Builder
			if err := printer.Fprint(&b, fset, stmt); err != nil {
				t.Fatal(err)
			}
			switch text := strings.Join(strings.Fields(b.String()), " "); {
			case text == want:
				return true
			case strings.Contains(text, end):
				return false
			}
		}
		return false
	}
	if !comes(handler, "if cfg.relayOnly { hideRelatedAddress(c) }", "ToJSON") {
		t.Error("New's candidate handler does not blank the related address before it writes the candidate out")
	}
	if !comes(body, "if cfg.relayOnly { se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled) }", "webrtc.NewAPI(") {
		t.Error("New does not turn the lookup of .local names off")
	}
}
