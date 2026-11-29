//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// lockFolder makes dir a folder this process can read but cannot create
// anything in: a protected DACL that denies everyone FILE_ADD_FILE and
// FILE_ADD_SUBDIRECTORY (0x6) and allows the rest, the shape Program Files
// has for a standard user. The cleanup gives the folder an allow-all DACL
// back before t.TempDir removes it. It skips when the lock does not hold, so
// the test never passes on a folder it failed to lock.
func lockFolder(t *testing.T, dir string) {
	t.Helper()
	set := func(sddl string) error {
		sd, err := windows.SecurityDescriptorFromString(sddl)
		if err != nil {
			return err
		}
		dacl, _, err := sd.DACL()
		if err != nil {
			return err
		}
		return windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
			windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
	}
	if err := set("D:P(D;;0x6;;;WD)(A;OICI;FA;;;WD)"); err != nil {
		t.Fatalf("locking %s: %v", dir, err)
	}
	t.Cleanup(func() {
		if err := set("D:P(A;OICI;FA;;;WD)"); err != nil {
			t.Errorf("unlocking %s: %v", dir, err)
		}
	})
	if err := os.Mkdir(filepath.Join(dir, "probe"), 0o755); err == nil {
		t.Skip("the deny ACE did not stop a mkdir here, so the lock cannot be tested")
	}
}

// TestSaveDirUsableRefusesAFolderFloeCannotWriteIn (deep QA R2-02 rest): a
// folder that exists but takes no new entry, like Program Files for a
// standard user, passed Make link and failed at Accept, when makeDropFolder
// could not make the drop's folder, so the link was spent on write-failed.
// The folder itself and a folder still to be made under it are both refused.
func TestSaveDirUsableRefusesAFolderFloeCannotWriteIn(t *testing.T) {
	locked := filepath.Join(t.TempDir(), "locked")
	if err := os.Mkdir(locked, 0o755); err != nil {
		t.Fatal(err)
	}
	lockFolder(t, locked)
	if saveDirUsable(locked) {
		t.Errorf("%s takes no new folder, yet it is usable", locked)
	}
	if saveDirUsable(filepath.Join(locked, "Floe")) {
		t.Errorf("a folder to be made under %s is usable", locked)
	}
}

// TestMakeRequestLinkRefusesAFolderFloeCannotWriteIn: the same folder ends Make
// link with save-folder, E9's "Couldn't use that folder", before any server is
// asked.
func TestMakeRequestLinkRefusesAFolderFloeCannotWriteIn(t *testing.T) {
	locked := filepath.Join(t.TempDir(), "locked")
	if err := os.Mkdir(locked, 0o755); err != nil {
		t.Fatal(err)
	}
	lockFolder(t, locked)
	fs := newFakeSignalServer(t)
	a, _ := laneApp(t, fs)
	a.MakeRequestLink("x", locked, "24h", false)
	s := waitState(t, a, 10*time.Second, "error")
	if s.Code != "save-folder" {
		t.Fatalf("Make link into %q: code %q, want save-folder", locked, s.Code)
	}
	if n := len(fs.tokenJoins()); n != 0 {
		t.Fatalf("Make link into %q asked the server %d time(s)", locked, n)
	}
}

// restrictFolder gives dir the protected DACL sddl until the test ends, and
// then an allow-all one, so t.TempDir can remove it.
func restrictFolder(t *testing.T, dir, sddl string) {
	t.Helper()
	set := func(sddl string) error {
		sd, err := windows.SecurityDescriptorFromString(sddl)
		if err != nil {
			return err
		}
		dacl, _, err := sd.DACL()
		if err != nil {
			return err
		}
		return windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
			windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
	}
	if err := set(sddl); err != nil {
		t.Fatalf("restricting %s: %v", dir, err)
	}
	t.Cleanup(func() {
		if err := set("D:P(A;OICI;FA;;;WD)"); err != nil {
			t.Errorf("unrestricting %s: %v", dir, err)
		}
	})
}

// denyNewFiles makes dir a folder that takes a new folder but not a new file:
// a protected DACL that denies everyone FILE_ADD_FILE (0x2) alone, the way
// C:\ grants Authenticated Users only FILE_ADD_SUBDIRECTORY on itself. With
// inherit, the deny is inherited too (OICI), so a folder made in dir takes no
// new file either. It skips when the DACL does not act that way here.
func denyNewFiles(t *testing.T, dir string, inherit bool) {
	t.Helper()
	sddl := "D:P(D;;0x2;;;WD)(A;OICI;FA;;;WD)"
	if inherit {
		sddl = "D:P(D;OICI;0x2;;;WD)(A;OICI;FA;;;WD)"
	}
	restrictFolder(t, dir, sddl)
	if err := os.WriteFile(filepath.Join(dir, "probe.txt"), nil, 0o644); err == nil {
		t.Skip("the deny ACE did not stop a new file here, so the case cannot be tested")
	}
	sub := filepath.Join(dir, "probe")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Skipf("the deny ACE also stopped a new folder here (%v), so the case cannot be tested", err)
	}
	defer os.Remove(sub)
	err := os.WriteFile(filepath.Join(sub, "probe.txt"), nil, 0o644)
	if inherit && err == nil {
		t.Skip("the inherited deny ACE did not stop a new file in a new folder, so the case cannot be tested")
	}
	if !inherit && err != nil {
		t.Skipf("a new folder here took no new file (%v), so the case cannot be tested", err)
	}
	_ = os.Remove(filepath.Join(sub, "probe.txt"))
}

// TestReceiveByCodeRefusesAFolderFloeCannotWriteInBeforeAnyServer: a Save to
// folder that is there but takes no new file (C:\ or Program Files for a
// standard user, a read-only share, Controlled folder access) passed the
// MkdirAll, and the receive went on to resolve the code, fetch the relays and
// join the room, which spends the sender's code, and failed only at the first
// file. It now ends before any server is asked, with the MkdirAll's own
// prefix and the system's reason alone, as floe receive's checkOutputDir does
// since #925, so the same code can be tried again. The folder that takes a
// new folder but no file is the case a probe that makes a folder lets through,
// and the folder still to be made is the case a check of an existing folder
// alone misses.
func TestReceiveByCodeRefusesAFolderFloeCannotWriteInBeforeAnyServer(t *testing.T) {
	cases := []struct {
		name string
		sub  string
		lock func(t *testing.T, dir string)
	}{
		{"takes nothing new", "", lockFolder},
		{"takes a folder but not a file", "", func(t *testing.T, dir string) { denyNewFiles(t, dir, false) }},
		{"a folder still to be made that will take no file", "Floe", func(t *testing.T, dir string) { denyNewFiles(t, dir, true) }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			server, hits := codeAPIStub(t)
			locked := filepath.Join(t.TempDir(), "locked")
			if err := os.Mkdir(locked, 0o755); err != nil {
				t.Fatal(err)
			}
			c.lock(t, locked)
			dir := filepath.Join(locked, c.sub)
			a := &App{wake: &wakeGuard{}, notifyFn: func(string, string) {}, cfg: appConfig{Server: server}}
			_, err := a.ReceiveByCode("amber-otter-cloud", dir, false, false)
			if n := hits.Load(); n != 0 {
				t.Errorf("receive into %s asked the server %d time(s), want 0", dir, n)
			}
			// errors.ts shows this prefix as "Can't write to the save folder".
			if err == nil || !strings.HasPrefix(err.Error(), "cannot create output directory: ") {
				t.Fatalf("receive into %s: error %v, want cannot create output directory", dir, err)
			}
			if strings.Contains(err.Error(), locked) {
				t.Errorf("the error names a path, want the system's reason alone: %q", err.Error())
			}
		})
	}
}

// TestReceiveByCodeGoesOnInAFolderFloeCanWriteIn: a folder Floe can write in
// goes on to the server as before, here to a code the stub does not know, and
// the check leaves nothing in it: the folder the receive made is there and
// empty. One is made in a folder that takes a new folder but not a new file,
// as C:\Floe is for a standard user: the new folder takes files, so it must
// not be refused for its parent.
func TestReceiveByCodeGoesOnInAFolderFloeCanWriteIn(t *testing.T) {
	cases := []struct {
		name string
		lock func(t *testing.T, dir string)
	}{
		{"a new folder", func(*testing.T, string) {}},
		{"a new folder in one that takes a folder but not a file", func(t *testing.T, dir string) { denyNewFiles(t, dir, false) }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			server, hits := codeAPIStub(t)
			parent := filepath.Join(t.TempDir(), "parent")
			if err := os.Mkdir(parent, 0o755); err != nil {
				t.Fatal(err)
			}
			c.lock(t, parent)
			dir := filepath.Join(parent, "Floe")
			a := &App{wake: &wakeGuard{}, notifyFn: func(string, string) {}, cfg: appConfig{Server: server}}
			_, err := a.ReceiveByCode("amber-otter-cloud", dir, false, false)
			if err == nil || !strings.HasPrefix(err.Error(), "could not resolve: ") {
				t.Errorf("receive into %s: error %v, want could not resolve", dir, err)
			}
			if n := hits.Load(); n != 1 {
				t.Errorf("receive into %s asked the server %d time(s), want 1", dir, n)
			}
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatalf("the folder was not made: %v", err)
			}
			for _, e := range entries {
				t.Errorf("the folder holds %s, want nothing", e.Name())
			}
		})
	}
}
