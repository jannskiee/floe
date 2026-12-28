package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestEveryConnectionTakesTheSharedFlags: a connection made without peerOptions
// ignores --relay-only and --iface, and nothing on screen says so, because the
// transfer works all the same. So every peer.New call of this package has to
// pass them, and --relay-only has to be one of them.
func TestEveryConnectionTakesTheSharedFlags(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	made := 0
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		src, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, call := range regexp.MustCompile(`peer\.New\(.*`).FindAllString(string(src), -1) {
			made++
			if call = strings.TrimSpace(call); !strings.HasSuffix(call, ", peerOptions()...)") {
				t.Errorf("%s: %s does not pass peerOptions()...", file, call)
			}
		}
	}
	if made < 3 {
		t.Fatalf("found %d peer.New calls, want those of send, receive and send --to; re-anchor this test", made)
	}

	was := flagRelayOnly
	t.Cleanup(func() { flagRelayOnly = was })
	flagRelayOnly = false
	without := len(peerOptions())
	flagRelayOnly = true
	if with := len(peerOptions()); with != without+1 {
		t.Errorf("peerOptions returns %d options with --relay-only and %d without, want one more", with, without)
	}
}
