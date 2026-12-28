package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestEveryConnectionTakesHideMyIP: a connection made without relayOpts ignores
// Hide my IP address, and nothing on screen says so, because the transfer works
// all the same. So every peer.New call of this package has to pass the setting:
// Send, a code Receive and a request link's host. The CLI has the same test.
func TestEveryConnectionTakesHideMyIP(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	made, passed := 0, regexp.MustCompile(`, relayOpts\((p\.)?hideIP\)\.\.\.\)$`)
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
			if call = strings.TrimSpace(call); !passed.MatchString(call) {
				t.Errorf("%s: %s does not pass Hide my IP address on", file, call)
			}
		}
	}
	if made < 3 {
		t.Fatalf("found %d peer.New calls, want those of Send, Receive and a request link's host; re-anchor this test", made)
	}
	if on, off := len(relayOpts(true)), len(relayOpts(false)); on != 1 || off != 0 {
		t.Errorf("relayOpts returns %d options with the setting on and %d with it off, want 1 and 0", on, off)
	}
}
