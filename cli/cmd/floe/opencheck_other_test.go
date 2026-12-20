//go:build !windows

package main

import (
	"os"
	"testing"
)

// lockForTest makes path a file this account cannot open, as its mode can on
// Linux and macOS: mode 0, which a stat still answers. Root opens such a file
// anyway, so the test is skipped there.
func lockForTest(t *testing.T, path string) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root opens a file whatever its mode")
	}
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o600) })
}
