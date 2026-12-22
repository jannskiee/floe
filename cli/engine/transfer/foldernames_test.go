package transfer

// A folder that arrives under a name something else in the save folder has. It
// is saved as "notes (1)", whole and in one place, and what was there stays as
// it was. Every test here drives the real receive loop with a hand-written
// sender, so none of them names the function that picks the folder.

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// folderCase is one receive. In disk, which is what the save folder holds
// first, a name that ends in "/" is a folder, and any other is a file that
// holds its own name. With no disk the save folder is not there yet, and
// neither is the one above it. sent is each file's path as the sender gives it,
// and saved is where each of them lands.
// typed is how the save folder is given: nothing for its path, "/" for its path
// with a slash behind it, as a shell completes it, and "." for the folder the
// receive runs in, which is where floe receive saves when no other is named.
type folderCase struct {
	name   string
	typed  string
	disk   []string
	sent   []string
	saved  []string
	gone   string // taken off the disk once the first file is saved, and that file with it if this is its folder
	limits *ReceiveLimits
}

// sentBytes is what the nth file of a receive holds, counted from 1.
func sentBytes(n int) []byte { return []byte(fmt.Sprintf("file %d", n)) }

// writeOwnName writes a file that holds its own name.
func writeOwnName(t *testing.T, dir, name string) {
	t.Helper()
	path := filepath.Join(dir, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(name), 0o644); err != nil {
		t.Fatal(err)
	}
}

// wantBytes asserts what one file holds.
func wantBytes(t *testing.T, dir, name string, want []byte) {
	t.Helper()
	if got, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name))); err != nil || string(got) != string(want) {
		t.Errorf("%s holds %q (%v), want %q", name, got, err, want)
	}
}

// folderRun is what one receive did. shown is the name each file goes by while
// its bytes arrive, and done is the name it is reported saved under.
type folderRun struct {
	hostileRun
	shown, done []string
}

// receivePaths receives one file for each path of sent into dir. claimed, when
// it is not nil, is called with a file's number once its ack is back and before
// any of its bytes.
func receivePaths(t *testing.T, dir string, sent []string, opts ReceiveOptions, claimed func(n int)) folderRun {
	t.Helper()
	if testing.Short() {
		t.Skip("skipping ICE loopback transfer in -short mode")
	}
	total := 0
	for i := range sent {
		total += len(sentBytes(i + 1))
	}
	meta := func(n int) string {
		return metaFor(sent[n-1], int64(len(sentBytes(n))), int64(n), int64(len(sent)), int64(total))
	}
	var shown, done []string
	opts.OnProgress = func(p Progress) {
		if p.FileIndex > len(shown) {
			shown = append(shown, p.SavedName)
		}
	}
	callerDone := opts.OnFileDone
	opts.OnFileDone = func(d FileDone) {
		done = append(done, d.SavedName)
		// Renamed is the name hook's own answer, and a number is not one.
		if d.Renamed != strings.HasSuffix(d.SavedName, blockedSuffix) {
			t.Errorf("%s is reported with Renamed %v", d.SavedName, d.Renamed)
		}
		if callerDone != nil {
			callerDone(d)
		}
	}
	var sender *handSender
	run := runScripted(t, dir, meta(1), opts, func(h *handSender, n int) {
		sender = h
		if claimed != nil {
			claimed(n)
		}
		h.bytes(sentBytes(n))
		h.text(`{"type":"end"}`)
		if n < len(sent) {
			h.text(meta(n + 1))
		}
	})
	// The names it reports are how a receive tells of a number, as for a file.
	if sender != nil && strings.Contains(sender.restore(), " (1)") {
		t.Error("the receive printed a line about a number")
	}
	return folderRun{run, shown, done}
}

// entries lists paths and every folder above them, as treeOf does.
func entries(paths ...string) []string {
	seen := map[string]bool{}
	for _, p := range paths {
		seen[p] = true
		for i := 0; i < len(p)-1; i++ {
			if p[i] == '/' {
				seen[p[:i+1]] = true
			}
		}
	}
	var out []string
	for p := range seen {
		out = append(out, p)
	}
	return out
}

func runFolderCase(t *testing.T, c folderCase) {
	t.Helper()
	stubDisk(t, 0, 1<<40)
	dir := filepath.Join(t.TempDir(), "new", "save")
	var kept []string
	for _, p := range c.disk {
		if strings.HasSuffix(p, "/") {
			if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(p)), 0o755); err != nil {
				t.Fatal(err)
			}
		} else {
			writeOwnName(t, dir, p)
		}
		if p != c.gone {
			kept = append(kept, p)
		}
	}
	files := 0
	opts := ReceiveOptions{Limits: c.limits, OnFileDone: func(FileDone) {
		if files++; files == 1 && c.gone != "" {
			if err := os.RemoveAll(filepath.Join(dir, filepath.FromSlash(c.gone))); err != nil {
				t.Error(err)
			}
		}
	}}
	lost := 0 // how many files go with c.gone
	if strings.HasSuffix(c.gone, "/") {
		lost = 1
	}
	save := dir
	switch c.typed {
	case "/":
		save += "/"
	case ".":
		t.Chdir(dir)
		save = "."
	}
	run := receivePaths(t, save, c.sent, opts, nil)
	wantSaved(t, run.hostileRun, entries(append(append([]string{}, kept...), c.saved[lost:]...)...)...)
	if want := fmt.Sprint(c.saved); fmt.Sprint(run.shown) != want || fmt.Sprint(run.done) != want {
		t.Errorf("the files were shown as %q and reported as %q, want %q for both", run.shown, run.done, c.saved)
	}
	for i := lost; i < len(c.saved); i++ {
		wantBytes(t, dir, c.saved[i], sentBytes(i+1))
	}
	for _, p := range kept {
		if !strings.HasSuffix(p, "/") {
			wantBytes(t, dir, p, []byte(p))
		}
	}
}

// TestFolderUnderATakenNameIsNumbered is the rule: the folder takes the first
// number that is free or is already a folder, at the end of its name, at any
// depth, and every file of it goes in there.
func TestFolderUnderATakenNameIsNumbered(t *testing.T) {
	// 235 units with its folder, the longest path a receive takes.
	long, leaf := strings.Repeat("n", 200), strings.Repeat("x", 30)+".txt"
	hundred := []string{"notes"}
	for n := 1; n <= 100; n++ {
		hundred = append(hundred, fmt.Sprintf("notes (%d)", n))
	}
	for _, c := range []folderCase{
		{name: "a file has the name",
			disk:  []string{"notes"},
			sent:  []string{"notes/a.txt", "notes/b.txt", "notes/sub/c.txt"},
			saved: []string{"notes (1)/a.txt", "notes (1)/b.txt", "notes (1)/sub/c.txt"}},
		{name: "files of that name come in the same transfer",
			sent:  []string{"notes", "notes/a.txt", "notes", "notes/b.txt"},
			saved: []string{"notes", "notes (1)/a.txt", "notes (2)", "notes (1)/b.txt"}},
		{name: "at the top, in between and at the bottom",
			disk:  []string{"a", "b/c", "d/e/f"},
			sent:  []string{"a/x/y/1.txt", "b/c/x/2.txt", "d/e/f/3.txt"},
			saved: []string{"a (1)/x/y/1.txt", "b/c (1)/x/2.txt", "d/e/f (1)/3.txt"}},
		{name: "two levels of one path",
			disk:  []string{"a", "a (1)/b"},
			sent:  []string{"a/b/1.txt", "a/2.txt"},
			saved: []string{"a (1)/b (1)/1.txt", "a (1)/2.txt"}},
		{name: "other folders keep their own names",
			disk:  []string{"notes", "notes (1)", "trip"},
			sent:  []string{"notes/notes/a.txt", "my/notes/b.txt", "notes-old/c.txt", "trip/d.txt"},
			saved: []string{"notes (2)/notes/a.txt", "my/notes/b.txt", "notes-old/c.txt", "trip (1)/d.txt"}},
		{name: "names with a dot",
			disk:  []string{"v1.2", ".config", "site.tar.gz"},
			sent:  []string{"v1.2/1.txt", ".config/2.txt", "site.tar.gz/3.txt"},
			saved: []string{"v1.2 (1)/1.txt", ".config (1)/2.txt", "site.tar.gz (1)/3.txt"}},
		{name: "names with a capital, a number, a percent sign and a bracket",
			disk:  []string{"Trip (1)", "100% done", "2026 [old]", "2026 [old] (1)"},
			sent:  []string{"Trip (1)/1.txt", "100% done/2.txt", "2026 [old]/3.txt"},
			saved: []string{"Trip (1) (1)/1.txt", "100% done (1)/2.txt", "2026 [old] (2)/3.txt"}},
		{name: "the first number that is free",
			disk:  []string{"notes", "notes (1)", "notes (3)"},
			sent:  []string{"notes/a.txt"},
			saved: []string{"notes (2)/a.txt"}},
		{name: "a hundred taken numbers",
			disk:  hundred,
			sent:  []string{"notes/a.txt"},
			saved: []string{"notes (101)/a.txt"}},
		{name: "a numbered folder that is already there",
			disk:  []string{"notes", "notes (1)", "notes (2)/a.txt"},
			sent:  []string{"notes/a.txt", "notes/b.txt"},
			saved: []string{"notes (2)/a (1).txt", "notes (2)/b.txt"}},
		{name: "two files of one name inside",
			disk:  []string{"notes"},
			sent:  []string{"notes/a.txt", "notes/a.txt"},
			saved: []string{"notes (1)/a.txt", "notes (1)/a (1).txt"}},
		{name: "a save folder given with a slash at its end",
			typed: "/",
			disk:  []string{"notes"},
			sent:  []string{"notes/a.txt"},
			saved: []string{"notes (1)/a.txt"}},
		{name: "the current folder",
			typed: ".",
			disk:  []string{".config"},
			sent:  []string{".config/a.txt", "b.txt"},
			saved: []string{".config (1)/a.txt", "b.txt"}},
		{name: "a name that is taken only once it is made safe",
			disk:  []string{"a_b", "notes"},
			sent:  []string{"a\x07b/1.txt", "../notes/./2.txt"},
			saved: []string{"a_b (1)/1.txt", "notes (1)/2.txt"}},
		{name: "the longest path",
			disk:  []string{long},
			sent:  []string{long + "/" + leaf},
			saved: []string{long + " (1)/" + leaf}},
		{name: "a request link",
			limits: requestLimits(),
			sent:   []string{"notes", "notes." + testCLSID + "/x.lnk", "notes/y.txt"},
			saved:  []string{"notes", "notes (1)/x.lnk.floe-blocked", "notes (1)/y.txt"}},
	} {
		t.Run(c.name, func(t *testing.T) { runFolderCase(t, c) })
	}
}

// TestNumberedFolderKeepsItsNumber: what is in the way can go while files still
// arrive. The folder stays where its first file went. A receive that kept no
// number would also walk every taken one again for each file, which is what
// nameHints stops for files.
func TestNumberedFolderKeepsItsNumber(t *testing.T) {
	for _, c := range []folderCase{
		{name: "the name comes free",
			disk:  []string{"notes"},
			gone:  "notes",
			sent:  []string{"notes/a.txt", "notes/b.txt", "notes/sub/c.txt"},
			saved: []string{"notes (1)/a.txt", "notes (1)/b.txt", "notes (1)/sub/c.txt"}},
		{name: "another folder comes in between",
			disk:  []string{"notes", "trip"},
			gone:  "notes",
			sent:  []string{"notes/a.txt", "trip/b.txt", "notes/c.txt"},
			saved: []string{"notes (1)/a.txt", "trip (1)/b.txt", "notes (1)/c.txt"}},
		{name: "a lower number comes free",
			disk:  []string{"notes", "notes (1)"},
			gone:  "notes (1)",
			sent:  []string{"notes/a.txt", "notes/sub/b.txt"},
			saved: []string{"notes (2)/a.txt", "notes (2)/sub/b.txt"}},
		{name: "below the top",
			disk:  []string{"trip/day"},
			gone:  "trip/day",
			sent:  []string{"trip/day/a.txt", "trip/day/night/b.txt"},
			saved: []string{"trip/day (1)/a.txt", "trip/day (1)/night/b.txt"}},
		{name: "a folder in it takes a number later",
			disk:  []string{"notes"},
			gone:  "notes",
			sent:  []string{"notes/a.txt", "notes/sub", "notes/sub/b.txt"},
			saved: []string{"notes (1)/a.txt", "notes (1)/sub", "notes (1)/sub (1)/b.txt"}},
		{name: "the numbered folder goes, and is made again",
			disk:  []string{"notes"},
			gone:  "notes (1)/",
			sent:  []string{"notes/a.txt", "notes/b.txt"},
			saved: []string{"notes (1)/a.txt", "notes (1)/b.txt"}},
	} {
		t.Run(c.name, func(t *testing.T) { runFolderCase(t, c) })
	}
}

// TestNumberedFolderIsForOneReceive: the next receive asks the disk again, as it
// does for a file. Floe Desktop runs for days, and the name may be free by then.
func TestNumberedFolderIsForOneReceive(t *testing.T) {
	dir := t.TempDir()
	writeOwnName(t, dir, "notes")
	run := receivePaths(t, dir, []string{"notes/a.txt"}, ReceiveOptions{}, nil)
	wantSaved(t, run.hostileRun, "notes", "notes (1)/", "notes (1)/a.txt")
	if err := os.Remove(filepath.Join(dir, "notes")); err != nil {
		t.Fatal(err)
	}
	run = receivePaths(t, dir, []string{"notes/b.txt"}, ReceiveOptions{}, nil)
	wantSaved(t, run.hostileRun, "notes (1)/", "notes (1)/a.txt", "notes/", "notes/b.txt")
	// A numbered folder is made as any other is.
	modes := map[fs.FileMode]bool{}
	for _, name := range []string{"notes", "notes (1)"} {
		st, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		modes[st.Mode()] = true
	}
	if len(modes) != 1 {
		t.Errorf("notes and notes (1) have the modes %v, want one", modes)
	}
}

// TestNumberedFolderFollowsTheDisksLetterCase: on Windows and macOS "notes" and
// "Notes" are one folder and share one number. On Linux they are two.
func TestNumberedFolderFollowsTheDisksLetterCase(t *testing.T) {
	dir := t.TempDir()
	writeOwnName(t, dir, "notes")
	writeOwnName(t, dir, "TRIP")
	_, err := os.Stat(filepath.Join(dir, "trip"))
	oneName := err == nil
	if usual := runtime.GOOS == "windows" || runtime.GOOS == "darwin"; oneName != usual {
		t.Skipf("this disk does not treat letter case as %s usually does", runtime.GOOS)
	}
	saved := []string{"notes (1)/a.txt", "trip/b.txt", "Notes/c.txt"}
	if oneName {
		saved = []string{"notes (1)/a.txt", "trip (1)/b.txt", "notes (1)/c.txt"}
	}
	// The file in the way goes after the first file, so only the receive's own
	// memory can still say where "Notes" belongs.
	opts := ReceiveOptions{OnFileDone: func(FileDone) { _ = os.Remove(filepath.Join(dir, "notes")) }}
	run := receivePaths(t, dir, []string{"notes/a.txt", "trip/b.txt", "Notes/c.txt"}, opts, nil)
	wantSaved(t, run.hostileRun, entries(append([]string{"TRIP"}, saved...)...)...)
	if !strings.EqualFold(fmt.Sprint(run.done), fmt.Sprint(saved)) {
		t.Errorf("the files were reported as %q, want %q in any letter case", run.done, saved)
	}
}

// TestNumberedFolderHoldsItsOwnCollisions: another program takes a file's name
// while the bytes arrive. The file is numbered beside it, in the folder it was
// claimed in, and the caller hears the name it really has.
func TestNumberedFolderHoldsItsOwnCollisions(t *testing.T) {
	dir := t.TempDir()
	writeOwnName(t, dir, "notes")
	run := receivePaths(t, dir, []string{"notes/a.txt"}, ReceiveOptions{}, func(int) {
		writeOwnName(t, dir, "notes (1)/a.txt")
	})
	wantSaved(t, run.hostileRun, "notes", "notes (1)/", "notes (1)/a.txt", "notes (1)/a (1).txt")
	if got := fmt.Sprint(run.shown, run.done); got != "[notes (1)/a.txt] [notes (1)/a (1).txt]" {
		t.Errorf("the file was shown, then reported, as %s", got)
	}
	wantBytes(t, dir, "notes (1)/a.txt", []byte("notes (1)/a.txt"))
	wantBytes(t, dir, "notes (1)/a (1).txt", sentBytes(1))
}

// TestNumberedFolderKeepsNoPart: a file that stops half way is staged inside the
// numbered folder and removed from it, whichever side stops.
func TestNumberedFolderKeepsNoPart(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping ICE loopback transfer in -short mode")
	}
	for name, abandon := range map[string]bool{"the sender leaves": false, "this side abandons it": true} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeOwnName(t, dir, "notes")
			h := newHandSenderOpts(t, dir, ReceiveOptions{})
			h.meta("notes/a.bin", 4096, 1, 1, 4096)
			h.bytes(make([]byte, 1024))
			if got := fmt.Sprint(treeOf(t, dir)); got != "[notes notes (1)/ notes (1)/a.bin.part]" {
				t.Errorf("while the file arrives the save folder holds %s", got)
			}
			if abandon {
				AbandonPartials()
			}
			_ = h.sender.Close()
			if res := h.finish(); res.err == nil {
				t.Error("the receive of half a file reported success")
			}
			if got := fmt.Sprint(treeOf(t, dir)); got != "[notes notes (1)/]" {
				t.Errorf("afterward the save folder holds %s", got)
			}
			wantBytes(t, dir, "notes", []byte("notes"))
		})
	}
}

// TestNumberedFolderLeavesALinkAlone: a link to a file and a link to nothing are
// both something other than a folder, and neither is touched.
func TestNumberedFolderLeavesALinkAlone(t *testing.T) {
	for _, target := range []string{"plain.txt", "nothing"} {
		t.Run("a link to "+target, func(t *testing.T) {
			dir, elsewhere := t.TempDir(), t.TempDir()
			writeOwnName(t, elsewhere, "plain.txt")
			symlinkOrSkip(t, filepath.Join(elsewhere, target), filepath.Join(dir, "notes"))
			run := receivePaths(t, dir, []string{"notes/a.txt"}, ReceiveOptions{}, nil)
			wantSaved(t, run.hostileRun, "notes", "notes (1)/", "notes (1)/a.txt")
			if st, err := os.Lstat(filepath.Join(dir, "notes")); err != nil || st.Mode()&fs.ModeSymlink == 0 {
				t.Errorf("the link is gone or is something else now: %v, %v", st, err)
			}
			if got := fmt.Sprint(treeOf(t, elsewhere)); got != "[plain.txt]" {
				t.Errorf("the folder the link points into holds %s", got)
			}
		})
	}
}

// TestNumberedFolderCanBeALink: a link to a folder is a folder under a number
// too, so the files go where it points.
func TestNumberedFolderCanBeALink(t *testing.T) {
	dir, elsewhere := t.TempDir(), t.TempDir()
	writeOwnName(t, dir, "notes")
	symlinkOrSkip(t, elsewhere, filepath.Join(dir, "notes (1)"))
	run := receivePaths(t, dir, []string{"notes/a.txt"}, ReceiveOptions{}, nil)
	wantSaved(t, run.hostileRun, "notes", "notes (1)")
	wantBytes(t, elsewhere, "a.txt", sentBytes(1))
}

// The three below pass before the change too.

// TestFolderUnderAFreeNameStaysAsSent: a name that is free, or that a folder
// has, is used as it is, and a file is still numbered past a folder.
func TestFolderUnderAFreeNameStaysAsSent(t *testing.T) {
	for _, c := range []folderCase{
		{name: "into a save folder that is not there yet",
			sent:  []string{"c.txt", "notes/a.txt", "notes/sub/b.txt"},
			saved: []string{"c.txt", "notes/a.txt", "notes/sub/b.txt"}},
		{name: "the same folder again",
			disk:  []string{"notes/a.txt"},
			sent:  []string{"notes/a.txt", "notes/b.txt"},
			saved: []string{"notes/a (1).txt", "notes/b.txt"}},
		{name: "a file under a folder's name",
			disk:  []string{"trip/"},
			sent:  []string{"notes/a.txt", "notes", "trip"},
			saved: []string{"notes/a.txt", "notes (1)", "trip (1)"}},
		{name: "a folder that goes half way is made again",
			gone:  "notes/",
			sent:  []string{"notes/a.txt", "notes/b.txt"},
			saved: []string{"notes/a.txt", "notes/b.txt"}},
		{name: "so is the save folder",
			gone:  "./",
			sent:  []string{"a.txt", "b.txt"},
			saved: []string{"a.txt", "b.txt"}},
	} {
		t.Run(c.name, func(t *testing.T) { runFolderCase(t, c) })
	}
}

// TestFolderUnderALinkToAFolderFollowsIt: someone can point "notes", or the save
// folder itself, at another drive.
func TestFolderUnderALinkToAFolderFollowsIt(t *testing.T) {
	for _, c := range []struct{ name, link, save, lands string }{
		{"the folder is a link", "notes", ".", "a.txt"},
		{"the save folder is a link", "save", "save", "notes/a.txt"},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, elsewhere := t.TempDir(), t.TempDir()
			symlinkOrSkip(t, elsewhere, filepath.Join(dir, c.link))
			run := receivePaths(t, filepath.Join(dir, c.save), []string{"notes/a.txt"}, ReceiveOptions{}, nil)
			if run.err != nil {
				t.Fatalf("receive error = %v, want success", run.err)
			}
			if got := fmt.Sprint(treeOf(t, dir)); got != "["+c.link+"]" {
				t.Errorf("beside the link there is %s", got)
			}
			if got := fmt.Sprint(run.shown, run.done); got != "[notes/a.txt] [notes/a.txt]" {
				t.Errorf("the file was shown, then reported, as %s", got)
			}
			wantBytes(t, elsewhere, c.lands, sentBytes(1))
		})
	}
}

// TestFolderUnderAPathNothingCanMakeIsRefused: a number helps only when something
// has the folder's own name. Any other failure tells the sender at once, in the
// words it always had, with the disk's own error kept for the caller, and leaves
// nothing behind. The save folder itself is never numbered.
func TestFolderUnderAPathNothingCanMakeIsRefused(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping ICE loopback transfer in -short mode")
	}
	for _, c := range []struct{ name, save, sent string }{
		{"the save folder's name is a file's", "notes", "notes/a.txt"},
		{"the same, for a file with no folder", "notes", "a.txt"},
		{"a file is above the save folder", "notes/save", "notes/a.txt"},
		{"the save folder takes nothing new", ".", "notes/a.txt"},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			writeOwnName(t, dir, "notes")
			if c.save == "." {
				if runtime.GOOS == "windows" || os.Geteuid() == 0 {
					t.Skip("a folder's mode does not stop this account from writing in it")
				}
				if err := os.Chmod(dir, 0o555); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
			}
			h := newHandSenderOpts(t, filepath.Join(dir, filepath.FromSlash(c.save)), ReceiveOptions{})
			asked := time.Now()
			h.text(metaFor(c.sent, 4, 1, 1, 4))
			res := h.finish()
			refusal := findRefusal(t, res.frames)
			if refusal.Code != string(CodeWriteFailed) || refusal.Reason != "receiver could not create a file" {
				t.Errorf("the sender was told %q, %q", refusal.Code, refusal.Reason)
			}
			if wait := res.firstAt.Sub(asked); wait > 2*time.Second {
				t.Errorf("the sender was told after %v, want at once", wait)
			}
			var refused *RefusedError
			var disk *fs.PathError
			if !errors.As(res.err, &refused) || refused.Code != CodeWriteFailed || !errors.As(res.err, &disk) {
				t.Errorf("the receive ended on %v (%T), want the refusal with the disk's error in it", res.err, res.err)
			}
			if got := fmt.Sprint(treeOf(t, dir)); got != "[notes]" {
				t.Errorf("the folder holds %s, want only the file that was there", got)
			}
			wantBytes(t, dir, "notes", []byte("notes"))
		})
	}
	t.Run("a file takes the save folder's name half way", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "save")
		opts := ReceiveOptions{OnFileDone: func(FileDone) {
			_ = os.RemoveAll(dir)
			writeOwnName(t, filepath.Dir(dir), "save")
		}}
		run := receivePaths(t, dir, []string{"a.txt", "notes/b.txt"}, opts, nil)
		told := -1
		if r := run.refusal; r != nil && r.Code == string(CodeWriteFailed) && r.Saved != nil {
			told = *r.Saved
		}
		if told != 1 {
			t.Errorf("the sender was told of %d saved files, want 1", told)
		}
		wantBytes(t, filepath.Dir(dir), "save", []byte("save"))
	})
}
