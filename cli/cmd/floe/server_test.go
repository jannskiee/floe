package main

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"
)

// runRefused runs `floe args...` with env in the environment and every network
// call refused and counted: the ICE fetch, the signaling connection and the
// lookup of a code. It returns what floe printed and the count. Nothing prints
// once execute has returned here, so stdout and stderr go back at once.
func runRefused(t *testing.T, env map[string]string, args ...string) (stdout, stderr string, calls int) {
	t.Helper()
	printed := captureOutput(t)
	network, lookups := stubNetwork(t, ""), 0
	transport := http.DefaultTransport
	http.DefaultTransport = updateRoundTripper(func(r *http.Request) (*http.Response, error) {
		lookups++
		return nil, fmt.Errorf("test: no request to %s", r.URL)
	})
	resetSharedFlags(t)
	resetSendFlags(t)
	for k, v := range env {
		t.Setenv(k, v)
	}
	err := execute(args)
	stdout, stderr = printed.text()

	// cobra keeps a typed flag on the tree for the next run in this process,
	// and a send or a receive leaves its Ctrl+C hooks in place.
	http.DefaultTransport = transport
	rootCmd.SetArgs(nil)
	resetSharedFlags(t)
	resetSendFlags(t)
	interruptHook.Store(nil)
	resetReceiveStop()
	if err == nil {
		t.Errorf("floe %q ended without an error, with every network call refused", args)
	}
	return stdout, stderr, int(network.ice.Load()+network.connect.Load()) + lookups
}

// TestServerAddressIsCheckedBeforeTheNetwork: an address that is not a whole
// http or https one ends every kind of send and receive on one line that names
// the flag, before the files are looked at and before any network call. It used
// to reach the network code, which answered with a relay warning, a malformed
// ws URL or an unsupported scheme.
func TestServerAddressIsCheckedBeforeTheNetwork(t *testing.T) {
	const line = "Error: --server (or FLOE_SERVER) needs a full address that starts with https:// or http://, such as https://floe.example.com\n"
	file := sendFile(t)
	for _, tc := range []struct {
		name string
		args []string
	}{
		{"send", []string{"send", file}},
		{"send a file that is not there", []string{"send", file + ".gone"}},
		{"send --link-only", []string{"send", file, "--link-only"}},
		{"send --to", []string{"send", file, "--to", linkFor()}},
		{"receive with a code", []string{"receive", "olive-tiger-castle"}},
		{"receive with a link", []string{"receive", "https://floe.example.com/#room=" + uuid.New().String()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, server := range []string{
				"floe.example.com",
				"localhost:3001",   // Go reads localhost as the scheme.
				"192.168.1.5:3001", // Go cannot parse it.
				"//floe.example.com",
				"https:/floe.example.com",
				"https://",
				"https://:3001",
				"https://floe.example.com:port",
				"ftp://floe.example.com",
				"ws://floe.example.com",
				"wss://floe.example.com",
				"", // "$SERVER" with nothing in the variable
			} {
				stdout, stderr, calls := runRefused(t, nil, append(tc.args, "--server", server)...)
				if stdout != "" || stderr != line || calls != 0 {
					t.Errorf("--server %q: %d network call(s), and floe printed %q", server, calls, stdout+stderr)
				}
			}
			stdout, stderr, calls := runRefused(t, map[string]string{"FLOE_SERVER": "floe.example.com"}, tc.args...)
			if stdout != "" || stderr != line || calls != 0 {
				t.Errorf("FLOE_SERVER=floe.example.com: %d network call(s), and floe printed %q", calls, stdout+stderr)
			}
			if t.Failed() {
				t.Logf("want no network call, and only %q", line)
			}
		})
	}
}

// TestWholeServerAddressStillReachesTheNetwork passes before the check too:
// what the check must not refuse.
func TestWholeServerAddressStillReachesTheNetwork(t *testing.T) {
	file := sendFile(t)
	link := "https://files.example.com/#room=" + uuid.New().String()
	for _, tc := range []struct {
		name string
		env  map[string]string
		args []string
		asks string // the address the first network call goes to
	}{
		{"http with a port", nil, []string{"--server", "http://localhost:3001"}, "http://localhost:3001"},
		{"an IPv6 address", nil, []string{"--server", "http://[::1]:3001"}, "http://[::1]:3001"},
		{"capitals", nil, []string{"--server", "HTTPS://Files.Example.com"}, "https://files.example.com"},
		{"spaces and a slash", nil, []string{"--server", "  https://files.example.com/ "}, "https://files.example.com"},
		{"a path", nil, []string{"--server", "https://files.example.com/Floe"}, "https://files.example.com/Floe"},
		{"an underscore in the name", nil, []string{"--server", "http://floe_server:3001"}, "http://floe_server:3001"},
		{"FLOE_SERVER", map[string]string{"FLOE_SERVER": "HTTP://Files.Example.com/"}, nil, "http://files.example.com"},
		{"--server beats a FLOE_SERVER that is not whole", map[string]string{"FLOE_SERVER": "floe.example.com"}, []string{"--server", "https://files.example.com"}, "https://files.example.com"},
		{"a --web that is not whole", nil, []string{"--server", "https://files.example.com", "--web", "app.example.com"}, "https://files.example.com"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			want := "Error: failed to fetch ICE credentials: test: no ICE fetch from " + tc.asks + "\n"
			for _, args := range [][]string{{"send", file}, {"receive", link, "--output", t.TempDir()}} {
				_, stderr, calls := runRefused(t, tc.env, append(args, tc.args...)...)
				if stderr != want || calls != 1 {
					t.Errorf("floe %s: %d network call(s), and floe printed %q; want 1, and %q", args[0], calls, stderr, want)
				}
			}
		})
	}
}

// TestOtherCommandsTakeAnyServerAddress passes before the check too: floe
// version, floe update and floe help accept --server and do nothing with it.
func TestOtherCommandsTakeAnyServerAddress(t *testing.T) {
	for _, command := range []string{"version", "update", "help"} {
		t.Run(command, func(t *testing.T) {
			stubUpdate(t, "1.12.12", "v1.12.12", "")
			want, _, _ := runUpdateCLI(t, command)
			got, stderr, err := runUpdateCLI(t, command, "--server", "floe.example.com")
			if err != nil || stderr != "" || got == "" || got != want {
				t.Errorf("floe %s --server floe.example.com printed %q and %q (error %v), want %q", command, got, stderr, err, want)
			}
		})
	}
}
