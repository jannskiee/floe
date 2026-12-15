package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jannskiee/floe/cli/engine/transfer"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const desktopUpdateHint = "Update Floe from the Microsoft Store or floe.one/download"

// filterFileArgs keeps only arguments that point at an existing file or
// directory, dropping flags, empty strings, and stale paths.
func filterFileArgs(args []string) []string {
	var out []string
	for _, arg := range args {
		if arg == "" || strings.HasPrefix(arg, "-") {
			continue
		}
		if _, err := os.Stat(arg); err == nil {
			out = append(out, arg)
		}
	}
	return out
}

// resolveLaunchArgs prepends wd to each relative file argument from a second
// launch without cleaning the path, so trailing "." and ".." stay intact for
// transfer naming.
func resolveLaunchArgs(wd string, args []string) []string {
	if wd == "" {
		return args
	}
	out := make([]string, len(args))
	for i, arg := range args {
		if arg == "" || strings.HasPrefix(arg, "-") || filepath.IsAbs(arg) || filepath.VolumeName(arg) != "" || os.IsPathSeparator(arg[0]) {
			out[i] = arg
			continue
		}
		out[i] = wd + string(filepath.Separator) + arg
	}
	return out
}

// closer is the one method CancelTransfer needs from the signaling client and
// the peer connection. An interface so unit tests can register recorders.
type closer interface{ Close() }

type App struct {
	ctx context.Context

	// mu guards the transfer generation and the handles to the in-flight
	// transfer's signaling and peer connections so CancelTransfer can close
	// them from the UI goroutine. gen is the id of the transfer that owns the
	// slots: a transfer goroutine carries the gen it was born with, and every
	// setter, clear, wake release, event emit, and toast refuses once a newer
	// transfer has begun or the user cancelled. A cancelled or superseded
	// goroutine can therefore never clobber a live transfer's handles (the old
	// bug: cancel, instantly restart, and up to 30 seconds later the dead
	// goroutine's deferred clear wiped the live transfer's cancel handles).
	mu        sync.Mutex
	gen       uint64
	cancelled bool // the OWNING generation was cancelled by the user
	curSC     closer
	curConn   closer

	// busy is true from beginTransfer until the owning goroutine's deferred
	// clearTransfer, or StartSend's own when its walk of the paths was refused
	// or canceled; together with !cancelled it is the close guard's
	// predicate. allowClose is the one-way "Close anyway" latch: once set,
	// onBeforeClose can never again prevent quitting, no matter what any
	// later transfer does.
	busy       bool
	allowClose bool

	// wake keeps the machine awake for the duration of a connected transfer
	// (Windows only; a no-op on other platforms). See wake.go.
	wake *wakeGuard

	// pendingFiles holds file paths passed on the command line (Explorer's
	// "Send with Floe", drag-onto-exe) until the frontend pulls them.
	// frontendReady flips true, once and forever, the moment the frontend
	// pulls: from then on second-instance files are emitted as events instead
	// of staged, because the pull proves the 'files:open' listener exists (the
	// frontend registers it in the same synchronous effect, just before the
	// pull). Before that flip the JS event bus silently discards emits, which
	// is how a multi-select "Send with Floe" used to deliver one file of five.
	pendingFiles  []string
	frontendReady bool

	// cfg is every persisted setting: the server override plus the preference
	// toggles. Written from the UI goroutine when the user saves Settings and read
	// from the transfer goroutine, so it is guarded by mu like everything else here.
	cfg appConfig

	// cfgMu serializes the settings writers (saveSettings, endpoints.go), so mu
	// is never held across their desktop.json write; endpoints takes it too, so
	// a read waits for a write in flight. It is taken before mu, never while mu
	// is held.
	cfgMu sync.Mutex

	// transferEmitFn is the test seam for the events of a Send and a code
	// Receive; nil means the Wails runtime, which log.Fatals on the nil context
	// a bare test App carries.
	transferEmitFn func(event string, payload any)

	// saveConfigFn is the test seam for the desktop.json write saveSettings
	// makes; nil means saveConfig.
	saveConfigFn func(appConfig) error

	// notifyFn is the test seam for OS notifications; nil means the real
	// delivery: pushFn, or pushToast when that is nil too (see notify).
	notifyFn func(title, body string)

	// pushFn is the second test seam: delivery with the sound flag, reached
	// when notifyFn is nil. nil means pushToast.
	pushFn func(title, body string, silent bool)

	// quitFn is the test seam for quitting; nil means runtime.Quit, which
	// log.Fatals on the nil context a bare test App carries.
	quitFn func()

	// shuttingDown is set first thing in shutdown; quitRetryArmed keeps the
	// quit retry (closequit.go) to one loop at a time; quitRetryWait is its
	// test seam for the first wait, zero meaning quitRetryFirst.
	shuttingDown   atomic.Bool
	quitRetryArmed atomic.Bool
	quitRetryWait  time.Duration

	// shutdownWait is the test seam for the bound on shutdown's waits (the
	// partial files and a settings write in flight), zero meaning 5 s.
	shutdownWait time.Duration

	// req is the Request link lane (requestlink.go): its own mutex,
	// generation and handles, never the transfer slot above. Created by
	// NewApp; lane() creates it on first use for a bare test App.
	req     *requestLane
	reqOnce sync.Once
}

func NewApp() *App {
	// Loaded here rather than in startup: startup runs on a goroutine after the
	// window exists, which would leave a window where a transfer could begin
	// against the wrong server. Failures fall back to the Floe defaults.
	a := &App{wake: newWakeGuard(), cfg: loadConfig()}
	a.req = newRequestLane(a)
	return a
}

// startup is called when the app starts. The context is saved so we can call the
// runtime methods (events, dialogs).
func (a *App) startup(ctx context.Context) {
	// Under mu: onSecondInstanceLaunch runs on its own goroutine and reads
	// a.ctx, so an unguarded write here is a race exactly during the
	// multi-select cold-start burst this code exists to survive.
	a.mu.Lock()
	a.ctx = ctx
	a.mu.Unlock()
	// Name the toast sender "Floe" before Wails registers it: Wails and
	// go-toast fill the name in only while it is empty, and what Windows would
	// list otherwise is the exe's file name (S-14).
	setToastDisplayName()
	// Best-effort: register the app for OS notifications (sets up the toast
	// AppUserModelID on Windows). Errors are non-fatal.
	_ = runtime.InitializeNotifications(ctx)

	// Reclaim any pasted-image and text-note staging dirs left by a previous
	// run.
	sweepStagingTemps()

	// Files passed on the command line go through the same stage-or-emit seam
	// as second-instance forwards. Staging must MERGE, not assign: a second
	// instance can land before this goroutine runs, and an assignment would
	// silently discard what it staged. The emit branch covers the reverse
	// interleave, where the frontend somehow pulled first.
	if files := filterFileArgs(os.Args[1:]); a.stageOrEmit(files) {
		runtime.EventsEmit(ctx, "files:open", files)
	}

	// A request drop Floe closed during shows once, as stopped (A5-09, ST13).
	// Here and not in NewApp: only the instance that holds the single-instance
	// lock gets here, so a second launch in an Explorer burst cannot read the
	// record and exit with it. The emit reaches a frontend that pulled
	// GetRequestLink before this ran; one that pulls later reads it there.
	if q, ok := takeQuitDrop(quitDropPath()); ok {
		a.lane().restoreQuitDrop(q)
		a.emitCurrent()
	}

	// No Explorer entry is touched here (DSK-04). This used to re-point any
	// entry that ran another executable at this one, so a portable copy run
	// once took over the installed copy's entry and left it dead when its
	// folder was deleted. The frontend's launch rule (initCtxMenu, through
	// ContextMenuState) registers a missing or dead entry when it may, and
	// never re-points a live copy's.
}

// shutdown runs when the app is quitting. A transfer goroutine may still hold
// its .part staging file open; its deferred cleanup will not get to run before
// the process ends, so tidy the staging file here. Safe at any moment: only
// .part files are registered, and a completed file's commit rename vacated
// that path, so nothing that finished can be touched. Bounded, so a Close
// that parks cannot keep the app from quitting: past 5 s the .part stays,
// which never looks like a finished file, and a settings write still running
// is left to finish or not.
func (a *App) shutdown(ctx context.Context) {
	a.shuttingDown.Store(true) // ends the quit retry (closequit.go)
	wait := a.shutdownWait
	if wait <= 0 {
		wait = 5 * time.Second
	}
	// The close no longer waits for a settings write (closeBlocked), so one
	// still in flight lands here, off the message pump: the window is gone.
	// It shares the partial files' bound, so the quit takes no longer than
	// before, and a write that never returns cannot hold it.
	settled := make(chan struct{})
	go func() {
		a.cfgMu.Lock()
		close(settled)
		a.cfgMu.Unlock()
	}()
	bound := time.NewTimer(wait)
	defer bound.Stop()
	transfer.AbandonPartialsWithin(wait)
	select {
	case <-settled:
	case <-bound.C:
	}
	// A text send's note, for the same reason: its goroutine's cleanup may
	// not run before the process ends (A3-B6). A folder still open here is
	// left to the next launch's sweep.
	sweepTextTemps()
	// A quit that did not come through ConfirmClose (no link was live when it
	// started) still ends the lane; idempotent after ConfirmClose.
	a.lane().closeForQuit()
}

// onSecondInstanceLaunch fires when Floe is launched again while already running.
// Rather than open a second window, bring the existing one to the front and
// forward any file arguments (the Explorer context menu launches one process
// per selected file; each lands here).
func (a *App) onSecondInstanceLaunch(data options.SecondInstanceData) {
	files := filterFileArgs(resolveLaunchArgs(data.WorkingDirectory, data.Args))
	a.mu.Lock()
	ctx := a.ctx
	if ctx == nil {
		// startup has not stored the context yet: its goroutine races this
		// callback during a multi-select cold-start burst. Every runtime call
		// below log.Fatals on a nil context, which used to kill the first
		// instance outright and lose every file. Stage and return; the window
		// being raised is still being created anyway.
		a.pendingFiles = append(a.pendingFiles, files...)
		a.mu.Unlock()
		return
	}
	a.mu.Unlock()
	runtime.WindowUnminimise(ctx)
	runtime.WindowShow(ctx)
	if a.stageOrEmit(files) {
		runtime.EventsEmit(ctx, "files:open", files)
	}
}

// stageOrEmit decides delivery for command-line files: before the frontend's
// one pull, stage them (append: a burst of Explorer launches lands one file
// per call, and cold-start args merge in whatever order they arrive); after
// it, tell the caller to emit. State only, no runtime calls, so tests can
// drive it on a bare &App{}.
func (a *App) stageOrEmit(files []string) (emit bool) {
	if len(files) == 0 {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.frontendReady {
		a.pendingFiles = append(a.pendingFiles, files...)
		return false
	}
	return true
}

// GetPendingFiles returns files passed on the command line and clears them.
// The frontend calls this once on mount. Draining and flipping frontendReady
// in one critical section is what makes delivery lossless: anything staged
// before this instant is in the returned slice, and anything after it sees
// frontendReady and is emitted into a listener the frontend provably
// registered before making this call.
func (a *App) GetPendingFiles() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.frontendReady = true
	p := a.pendingFiles
	a.pendingFiles = nil
	return p
}

// PasteFiles returns files to send from the OS clipboard for a Ctrl+V paste:
// file paths copied in Explorer (sent as-is, zero copy), or, failing that, a
// screenshot / copied image staged as a pasted-image.png temp file. Best-effort
// and Windows-only today; an empty or non-file clipboard yields nothing.
func (a *App) PasteFiles() []string {
	if paths := filterFileArgs(clipboardFilePaths()); len(paths) > 0 {
		return paths
	}
	if png := clipboardImagePNG(); len(png) > 0 {
		if path, err := writeImageTemp(png); err == nil {
			return []string{path}
		}
	}
	return nil
}

// floeInFrontFn is the foreground rule's seam: whether Floe is the window in
// front on a PC that is in use (attention_windows.go; always false elsewhere).
// It lives here, in an untagged file, so notify compiles on every platform.
// testmain_test.go pins it false so no test depends on the machine it runs on.
var floeInFrontFn = floeInFront

// notify is the one gate every OS toast passes (S-11, S-12). It sends a
// best-effort notification: failures are ignored so a transfer outcome never
// depends on the notification succeeding. Nothing is sent when Show
// notifications is off, or while Floe is the window in front on a PC in use
// (the screen already shows the prompt or the result). The flash, the title
// and the in-app notice are not here and never turn off.
//
// The preferences are read now, under mu, and mu is released before delivery:
// delivery only queues the toast (Windows) or calls the Wails runtime, and no
// caller of notify holds mu or the lane's lock. notifyFn and pushFn are the
// test seams; with neither set the toast goes to pushToast, with the sound
// preference as its silent flag.
func (a *App) notify(title, body string) {
	a.mu.Lock()
	off, silent, ctx := a.cfg.NoToasts, a.cfg.SilentToasts, a.ctx
	a.mu.Unlock()
	if off || floeInFrontFn() {
		return
	}
	if a.notifyFn != nil {
		a.notifyFn(title, body)
		return
	}
	if a.pushFn != nil {
		a.pushFn(title, body, silent)
		return
	}
	pushToast(ctx, title, body, silent)
}

// notifyTransferFailed sends the failure toast unless the transfer was
// cancelled by the user or superseded by a newer attempt: a cancel is not a
// failure, and a dead attempt must not toast over the live one. The body is
// deliberately generic (the toast matters exactly when the window is
// backgrounded); the in-app status line carries the mapped detail.
func (a *App) notifyTransferFailed(g uint64, title string) {
	if !a.transferActive(g) {
		return
	}
	a.notify(title, "The transfer didn't finish")
}

// EngineProtocolVersion returns the wire protocol version of the embedded engine.
// It proves the shared engine is linked into the desktop binary.
func (a *App) EngineProtocolVersion() int {
	return transfer.ProtocolVersion
}

// GetVersion returns the app's build version string ("dev" for local builds).
func (a *App) GetVersion() string {
	return version
}

// SelectFiles opens a native file picker and returns the chosen absolute paths.
func (a *App) SelectFiles() ([]string, error) {
	return runtime.OpenMultipleFilesDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select files to send",
	})
}

// SelectFolder opens a native folder picker and returns the chosen path.
// Used both to choose a folder to send and to choose where to save received files.
func (a *App) SelectFolder() (string, error) {
	return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select a folder",
	})
}
