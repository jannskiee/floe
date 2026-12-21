package transfer

// The two walks a send makes before any network, Summarize (floe send and
// Floe Desktop's Send) and PrecheckDrop (floe send --to), open each file once
// through openForSend and close it, reading none of it, so a file this
// account cannot open stops the send there, in the words a path that cannot
// be read already ends on, before a code is registered or a request link's
// seat is taken.

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// errHeld is how the stand-in refuses locked.jpg. Like the sharing violation
// Windows gives for a file another program holds, it is not a permission
// error, so only a check that stops on any error from the open stops on it.
var errHeld = errors.New("held by another program")

// openStub stands in for openForSend. It refuses locked.jpg with errHeld; it
// answers b.bin with the read end of a pipe nobody writes to, so a walk that
// reads it waits; and it opens anything else. It keeps every name it was asked
// for, every handle it gave out, and each handle still open when the next
// open came.
type openStub struct {
	mu      sync.Mutex
	asked   []string
	handles map[*os.File]string
	held    []string
	writers []*os.File
}

func stubOpens(t *testing.T) *openStub {
	t.Helper()
	s := &openStub{handles: map[*os.File]string{}}
	prev := openForSend
	t.Cleanup(func() {
		openForSend = prev
		s.unblock()
	})
	openForSend = func(name string) (*os.File, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.asked = append(s.asked, name)
		for f, open := range s.handles {
			if _, err := f.Stat(); err == nil {
				s.held = append(s.held, open+" while opening "+name)
			}
		}
		var f *os.File
		var err error
		switch filepath.Base(name) {
		case "locked.jpg":
			return nil, &fs.PathError{Op: "open", Path: name, Err: errHeld}
		case "b.bin":
			var w *os.File
			if f, w, err = os.Pipe(); err == nil {
				s.writers = append(s.writers, w)
			}
		default:
			f, err = prev(name)
		}
		if err == nil {
			s.handles[f] = name
		}
		return f, err
	}
	return s
}

// names is every name openForSend was asked for, in order.
func (s *openStub) names() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.asked)
}

// unblock closes the pipes' write ends, so a read of b.bin ends.
func (s *openStub) unblock() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, w := range s.writers {
		_ = w.Close()
	}
	s.writers = nil
}

// closedEach fails for each handle the walk held while it opened the next
// file, and for each it left open, which it closes.
func (s *openStub) closedEach(t *testing.T, walk string) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, h := range s.held {
		t.Errorf("%s held %s; want each file closed before the next is opened", walk, h)
	}
	for f, name := range s.handles {
		if err := f.Close(); !errors.Is(err, os.ErrClosed) {
			t.Errorf("%s left %s open", walk, name)
		}
	}
}

// writeTree writes each file under dir, its folders made, holding its own
// name: "album/a.txt" holds the 11 bytes album/a.txt.
func writeTree(t *testing.T, dir string, files ...string) {
	t.Helper()
	for _, name := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// beforeTheNetwork is each walk a send makes before any network, reduced to
// its error.
var beforeTheNetwork = map[string]func(paths []string) error{
	"Summarize": func(paths []string) error {
		_, err := Summarize(paths)
		return err
	},
	"PrecheckDrop": func(paths []string) error {
		_, _, err := PrecheckDrop(paths, "1.10.11")
		return err
	},
}

// TestTheWalksBeforeTheNetworkRefuseAFileThatCannotBeOpened: locked.jpg
// passes a stat and cannot be opened. Wherever it sits, named itself, after a
// file that opens, or deep inside a folder, both walks open it through
// openForSend and stop on it with "cannot read <path>: " and the open's own
// error, wrapped, though it is not a permission error, and close every file
// they opened. The locked.jpg named directly is empty, as the send opens an
// empty file too.
func TestTheWalksBeforeTheNetworkRefuseAFileThatCannotBeOpened(t *testing.T) {
	dir := t.TempDir()
	writeTree(t, dir, "a.txt", "locked.jpg", "album/a.txt", "album/raw/locked.jpg", "album/z.txt")
	if err := os.WriteFile(filepath.Join(dir, "locked.jpg"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for tree, paths := range map[string][]string{
		"named itself":            {filepath.Join(dir, "locked.jpg")},
		"after a file that opens": {filepath.Join(dir, "a.txt"), filepath.Join(dir, "locked.jpg")},
		"inside a folder":         {filepath.Join(dir, "album")},
	} {
		for walk, run := range beforeTheNetwork {
			t.Run(tree+", "+walk, func(t *testing.T) {
				s := stubOpens(t)
				err := run(paths)
				asked := s.names()
				i := slices.IndexFunc(asked, func(name string) bool { return filepath.Base(name) == "locked.jpg" })
				if i < 0 {
					t.Fatalf("%s returned %v without opening locked.jpg through openForSend (it opened %q); want every file the walk lists opened", walk, err, asked)
				}
				want := "cannot read " + asked[i] + ": " + (&fs.PathError{Op: "open", Path: asked[i], Err: errHeld}).Error()
				if err == nil || err.Error() != want || !errors.Is(err, errHeld) {
					t.Fatalf("%s returned %v; want %q, wrapping the open's error", walk, err, want)
				}
				s.closedEach(t, walk)
			})
		}
	}
}

// TestTheWalksBeforeTheNetworkOpenEachFileOnceAndReadNone: on files that all
// open, both walks return what they return today, ask openForSend for each
// file the send's own walk lists, once, and for nothing else (not the folder,
// not a path given twice), close every one, and read none: b.bin is a pipe
// nobody writes to, so a walk that reads it does not return.
func TestTheWalksBeforeTheNetworkOpenEachFileOnceAndReadNone(t *testing.T) {
	dir := t.TempDir()
	writeTree(t, dir, "notes.txt", "album/a.txt", "album/raw/b.bin", "album/raw/c.bin")
	notes := filepath.Join(dir, "notes.txt")
	paths := []string{filepath.Join(dir, "album"), notes, notes}
	listed, err := collectFiles(paths)
	if err != nil || len(listed) != 4 {
		t.Fatalf("the send's walk listed %d files (%v), want 4", len(listed), err)
	}
	var want []string
	for _, e := range listed {
		want = append(want, e.absPath)
	}
	slices.Sort(want)
	// 9, 11, 15 and 15 bytes.
	today := map[string]any{
		"Summarize":    Summary{TotalBytes: 50, Label: "4 files · 50 Bytes"},
		"PrecheckDrop": [2]int64{4, 50},
	}
	for walk, run := range map[string]func() (any, error){
		"Summarize": func() (any, error) { return Summarize(paths) },
		"PrecheckDrop": func() (any, error) {
			n, total, err := PrecheckDrop(paths, "1.10.11")
			return [2]int64{int64(n), total}, err
		},
	} {
		t.Run(walk, func(t *testing.T) {
			s := stubOpens(t)
			type result struct {
				got any
				err error
			}
			done := make(chan result, 1)
			go func() {
				got, err := run()
				done <- result{got, err}
			}()
			var r result
			select {
			case r = <-done:
			case <-time.After(10 * time.Second):
				s.unblock()
				<-done
				t.Fatalf("%s was still running after 10 s: it read b.bin, which it should only open and close", walk)
			}
			if r.err != nil || r.got != today[walk] {
				t.Fatalf("%s = %v, %v; want %v, nil, as today", walk, r.got, r.err, today[walk])
			}
			asked := s.names()
			slices.Sort(asked)
			if !slices.Equal(asked, want) {
				t.Fatalf("%s opened %q; want each file the send lists, once: %q", walk, asked, want)
			}
			s.closedEach(t, walk)
		})
	}
}

// TestTheWalksBeforeTheNetworkOpenOneFileAtATimeAndWaitForEach: each walk
// asks openForSend for one file at a time and waits for each answer, however
// long it takes, as the send's own open does: on a share that has gone away
// an open can take a minute to fail. Each open here is held for a day of
// synctest's clock, which passes at once.
func TestTheWalksBeforeTheNetworkOpenOneFileAtATimeAndWaitForEach(t *testing.T) {
	dir := t.TempDir()
	writeTree(t, dir, "a.txt", "b.txt", "c.txt")
	paths := []string{filepath.Join(dir, "a.txt"), filepath.Join(dir, "b.txt"), filepath.Join(dir, "c.txt")}
	for walk, run := range beforeTheNetwork {
		t.Run(walk, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var waiting atomic.Int32
				answer := make(chan struct{})
				prev := openForSend
				openForSend = func(name string) (*os.File, error) {
					waiting.Add(1)
					defer waiting.Add(-1)
					<-answer
					return prev(name)
				}
				t.Cleanup(func() {
					openForSend = prev
					close(answer)
				})
				done := make(chan error, 1)
				go func() { done <- run(paths) }()
				for range paths {
					time.Sleep(24 * time.Hour)
					select {
					case err := <-done:
						t.Fatalf("%s returned %v without waiting for the open of every file; want it to wait for each, however long", walk, err)
					default:
					}
					if n := waiting.Load(); n != 1 {
						t.Fatalf("%s had %d opens waiting at once; want one at a time", walk, n)
					}
					answer <- struct{}{}
				}
				if err := <-done; err != nil {
					t.Fatalf("%s returned %v; want nil", walk, err)
				}
			})
		})
	}
}

// TestTheWalksBeforeTheNetworkOpenNothingForARefusedDrop: PrecheckDrop checks
// the count and the names before it opens a file, so a drop it refuses for
// those opens nothing and gets the refusal it gets today, even with a file in
// it that cannot be opened. A release string as long as a whole control
// message makes every file's description too long.
func TestTheWalksBeforeTheNetworkOpenNothingForARefusedDrop(t *testing.T) {
	dir := t.TempDir()
	writeTree(t, dir, "album/a.txt", "album/locked.jpg")
	s := stubOpens(t)
	_, _, err := PrecheckDrop([]string{filepath.Join(dir, "album")}, strings.Repeat("9", controlMsgMax))
	if !errors.Is(err, ErrMetadataTooLarge) {
		t.Fatalf("PrecheckDrop returned %v; want ErrMetadataTooLarge, as today", err)
	}
	if asked := s.names(); len(asked) != 0 {
		t.Fatalf("PrecheckDrop opened %q for a drop it refuses; want nothing opened", asked)
	}
}

// TestTheWalksBeforeTheNetworkAnswerLinksAsToday: inside a folder, a link to
// a file still passes, and anything opened is a path the send opens (the
// link's own, not its target's), while a link that points nowhere and a link
// to a folder still stop each walk on the send's own walk error, with nothing
// opened.
func TestTheWalksBeforeTheNetworkAnswerLinksAsToday(t *testing.T) {
	dir := t.TempDir()
	writeTree(t, dir, "target.txt", "elsewhere/x.txt")
	for link, target := range map[string]string{
		"a link to a file":           filepath.Join(dir, "target.txt"),
		"a link that points nowhere": filepath.Join(dir, "gone.txt"),
		"a link to a folder":         filepath.Join(dir, "elsewhere"),
	} {
		for walk, run := range beforeTheNetwork {
			t.Run(link+", "+walk, func(t *testing.T) {
				album := filepath.Join(t.TempDir(), "album")
				writeTree(t, album, "a.txt")
				symlinkOrSkip(t, target, filepath.Join(album, "link"))
				listed, today := collectFiles([]string{album})
				s := stubOpens(t)
				err := run([]string{album})
				if today == nil {
					if err != nil {
						t.Fatalf("%s returned %v; want nil, as today", walk, err)
					}
					for _, name := range s.names() {
						if !slices.ContainsFunc(listed, func(e fileEntry) bool { return e.absPath == name }) {
							t.Fatalf("%s opened %s; want only the paths the send opens, a link by its own path", walk, name)
						}
					}
					return
				}
				if err == nil || err.Error() != today.Error() {
					t.Fatalf("%s returned %v; want the send's own walk error, %v", walk, err, today)
				}
				if asked := s.names(); len(asked) != 0 {
					t.Fatalf("%s opened %q before its walk failed; want nothing opened", walk, asked)
				}
			})
		}
	}
}
