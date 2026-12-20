package main

import (
	"errors"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// lockForTest makes path a file this process cannot open, as another program
// can on Windows: it holds the file open, sharing nothing, until the test
// ends. A stat still answers. A scanner that has the new file open for a
// moment refuses the hold, so it is tried again for up to 10 s.
func lockForTest(t *testing.T, path string) {
	t.Helper()
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		h, err := windows.CreateFile(name, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
		if err == nil {
			t.Cleanup(func() { _ = windows.CloseHandle(h) })
			return
		}
		if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) || time.Now().After(deadline) {
			t.Fatalf("hold %s with no sharing: %v", path, err)
		}
	}
}
