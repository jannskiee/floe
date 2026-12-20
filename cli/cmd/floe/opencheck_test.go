package main

// A file this account cannot open ends floe send and floe send --to before
// any network, on a real file made unopenable the way each system allows
// (lockForTest): the engine's own tests stub the open, and this one does not.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestSendStopsOnAFileItCannotOpenBeforeAnyNetwork: the folder holds a.bin,
// which is read-only and still opens, since the walk opens to read as the send
// does, and locked.jpg, which a stat answers and an open refuses.
// Both commands end on "Error: cannot read <path>: " naming locked.jpg, and
// neither fetches ICE servers nor connects to a signaling server, so no code
// is registered and no link's seat is taken.
func TestSendStopsOnAFileItCannotOpenBeforeAnyNetwork(t *testing.T) {
	for name, extra := range map[string][]string{
		"floe send":      nil,
		"floe send --to": {"--to", linkFor()},
	} {
		t.Run(name, func(t *testing.T) {
			o := captureOutput(t)
			net := stubNetwork(t, "")
			// Resolved first, because the walk names a folder's files from
			// the folder's resolved path (macOS /var is /private/var, and a
			// Windows runner's temp folder can be an 8.3 name).
			dir, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			album := filepath.Join(dir, "album")
			a, _ := oneFile(t, album, "a.bin", 16)
			if err := os.Chmod(a, 0o400); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(a, 0o600) })
			locked, _ := oneFile(t, album, "locked.jpg", 16)
			lockForTest(t, locked)
			r := runCLI(t, append([]string{album, "--server", closedServer}, extra...)...).read(o)
			if want := "Error: cannot read " + locked + ": "; r.err == nil || !strings.Contains(r.stderr, want) {
				t.Fatalf("the command returned %v; want it to end on %q\nstderr:\n%s", r.err, want, r.stderr)
			}
			if net.ice.Load() != 0 || net.connect.Load() != 0 {
				t.Fatalf("network calls made: ICE %d, connect %d", net.ice.Load(), net.connect.Load())
			}
		})
	}
}
