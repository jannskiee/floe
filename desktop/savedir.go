package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// envRef matches a %NAME% reference as cmd.exe and Explorer write one, so a
// folder typed as %USERPROFILE%\Downloads means what it does there.
var envRef = regexp.MustCompile(`%([A-Za-z_][A-Za-z0-9_()]*)%`)

// errNotFullPath is a typed folder that names no place the owner can see: one
// rooted without a drive ("\Floe") or relative to a drive's own current
// directory ("D:Floe").
var errNotFullPath = errors.New("not a full folder path")

// resolveSaveDir turns a folder the person typed into the absolute folder
// Floe writes to. filepath.Abs alone resolved a relative value against the
// process working directory, which for the installed build is the install
// folder: a drop sent to "Downloads\Floe" (the field's own placeholder) landed
// where the uninstaller deleted it, folder and all (it now deletes only what
// it installed, A3-B2). A relative path now means relative to the
// home folder, as the placeholder reads; %NAME% and ~ are expanded; the quotes
// Explorer's Copy as path adds are dropped. A path rooted without a drive, or
// relative to a drive's current directory, is refused (errNotFullPath). An
// empty value stays empty so each caller keeps its own default.
func resolveSaveDir(dir string) (string, error) {
	dir, err := expandSaveDir(dir)
	if err != nil || dir == "" {
		return "", err
	}
	if filepath.IsAbs(dir) {
		return filepath.Clean(dir), nil
	}
	if filepath.VolumeName(dir) != "" || os.IsPathSeparator(dir[0]) {
		return "", errNotFullPath
	}
	// Read only here and for ~, so an unset USERPROFILE refuses no absolute
	// folder (W3 R2-11).
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, dir), nil
}

// expandSaveDir trims a typed folder, drops the quotes Explorer's Copy as path
// adds, and expands %NAME% and ~. A value that leaves nothing is "".
func expandSaveDir(dir string) (string, error) {
	dir = strings.TrimSpace(dir)
	if len(dir) >= 2 && strings.HasPrefix(dir, `"`) && strings.HasSuffix(dir, `"`) {
		dir = strings.TrimSpace(dir[1 : len(dir)-1])
	}
	if dir == "" {
		return "", nil
	}
	dir = envRef.ReplaceAllStringFunc(dir, func(ref string) string {
		if v, ok := os.LookupEnv(ref[1 : len(ref)-1]); ok {
			return v
		}
		return ref
	})
	// A %NAME% set to nothing (or to blanks) leaves nothing to resolve: the
	// caller's default, as for an empty field. resolveSaveDir used to index
	// dir[0] past this and panic (W3 R2-01).
	if strings.TrimSpace(dir) == "" {
		return "", nil
	}
	if dir == "~" || strings.HasPrefix(dir, `~/`) || strings.HasPrefix(dir, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(home, dir[1:])
	}
	return dir, nil
}

// resolveReceiveDir is resolveSaveDir for a code receive, which also takes the
// two forms Floe Desktop 0.2.12 accepted and saved there (W3 R2-05): a folder
// rooted without its drive (\Floe) and one relative to a drive's current
// folder (D:Floe), resolved as filepath.Abs resolves them, against the current
// drive. Only a request link refuses both, at Make link (D-177).
func resolveReceiveDir(dir string) (string, error) {
	abs, err := resolveSaveDir(dir)
	if !errors.Is(err, errNotFullPath) {
		return abs, err
	}
	if dir, err = expandSaveDir(dir); err != nil {
		return "", err
	}
	return filepath.Abs(dir)
}

// saveDirUsable reports whether an absolute save folder can be made: no name
// in it holds a character Windows refuses or ends the way Windows trims, the
// nearest part of it that exists is a folder, and Floe can make a folder in
// that one. A missing drive, an offline share, a path through a file, a name
// like a|b or "foo ", and a folder Floe may not write in (Program Files for a
// standard user, a read-only share, a folder Controlled folder access guards)
// have none, and a link made there would only fail at Accept, spending the
// link on a refusal that blames the sender. Stat can stall for an offline
// share's network timeout, so callers ask it off the UI's path.
func saveDirUsable(dir string) bool {
	dir = filepath.Clean(dir)
	if runtime.GOOS == "windows" {
		rest := dir[len(filepath.VolumeName(dir)):]
		if strings.ContainsFunc(rest, badNameRune) {
			return false
		}
		for _, name := range strings.Split(rest, string(filepath.Separator)) {
			if badNameEnd(name) {
				return false
			}
		}
	}
	for p := dir; ; {
		if fi, err := os.Stat(p); err == nil {
			return fi.IsDir() && canMakeFolderIn(p)
		}
		parent := filepath.Dir(p)
		if parent == p {
			return false
		}
		p = parent
	}
}

// canMakeFolderIn reports whether a folder can be made in dir, by making one
// and removing it at once (deep QA R2-02 rest). A folder, because that is
// what Accept makes there first (makeDropFolder: the save folder itself when
// it is missing, then the drop's own), and Windows grants making a folder
// apart from making a file. Asking the ACL instead would miss what only a
// write meets: Controlled folder access, a read-only volume, a share's own
// rules. The name starts with a dot and is gone before Make link goes on.
func canMakeFolderIn(dir string) bool {
	probe, err := os.MkdirTemp(dir, ".floe-check-")
	if err != nil {
		return false
	}
	_ = os.Remove(probe)
	return true
}

// canMakeFileIn reports why a file cannot be made in dir, or nil, by making
// one with os.CreateTemp and removing it at once. A file, not a folder as
// canMakeFolderIn makes, because a receive of one file writes it straight
// into dir, and Windows grants making a file apart from making a folder: C:\
// takes a new folder but not a new file from an app not run as
// administrator. CreateTemp picks a name nobody keeps, so the removal never
// takes a file of the person's. The error is the system's reason alone, as
// floe receive's checkOutputDir returns it, so the line never names the probe.
func canMakeFileIn(dir string) error {
	probe, err := os.CreateTemp(dir, ".floe-check-")
	if err != nil {
		var pathErr *fs.PathError
		if errors.As(err, &pathErr) {
			return pathErr.Err
		}
		return err
	}
	_ = probe.Close()
	_ = os.Remove(probe.Name())
	return nil
}

// badNameRune is a character Windows refuses in a file or folder name: one of
// < > : " | ? * or a control character (W3 R2-02). The volume (C:, a share's
// \\server\share) is left to the Stat walk.
func badNameRune(r rune) bool {
	return r < 0x20 || strings.ContainsRune(`<>:"|?*`, r)
}

// badNameEnd reports whether a name ends the way Windows trims (C1-08). Windows
// takes a space, and a period after the one it removes, off the end of a name
// it is handed whole, but not off the same name inside a longer path: "foo " is
// made as "foo", and "foo \Floe" then cannot be found. A single trailing
// period is trimmed both ways, so "foo." works. Clean has already removed the
// "." and ".." steps.
func badNameEnd(name string) bool {
	name = strings.TrimSuffix(name, ".")
	return strings.HasSuffix(name, " ") || strings.HasSuffix(name, ".")
}
