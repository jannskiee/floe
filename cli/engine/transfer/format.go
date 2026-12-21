package transfer

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/schollz/progressbar/v3"
)

// Display caps, in runes, for peer-supplied strings. Display only: nothing
// here touches the on-disk name (safeJoin owns that, and its lack of a cap is
// a compatibility surface) or anything on the wire.
const (
	maxDisplayName   = 200 // the browser's MAX_SEGMENT: the two agree on DISPLAY
	maxDisplayVer    = 64  // real values look like "v1.2.3", "desktop-v0.1.2", "dev"
	maxDisplayReason = 300 // a current peer's reason is three short lines
)

func formatBytes(n int64) string {
	// <= 0, not == 0: math.Log of a negative is NaN, int(NaN) is MinInt64 on
	// amd64, and the clamp below only guards the top, so units[i] panicked on
	// any negative input. int64(1e300) is MinInt64 too, so a sender announcing
	// an absurd size arrived here as a negative one. parseMetadata now rejects
	// both before they reach this function; this keeps the next caller safe.
	if n <= 0 {
		return "0 Bytes"
	}
	units := []string{"Bytes", "KB", "MB", "GB", "TB"}
	k := 1024.0
	i := int(math.Log(float64(n)) / math.Log(k))
	if i >= len(units) {
		i = len(units) - 1
	}
	text := fmt.Sprintf("%.2f", float64(n)/math.Pow(k, float64(i)))
	// The unit is settled after rounding: 1048575 bytes is 1023.999 KB, which
	// rounds to "1024.00", so it steps up and reads "1 MB". TB is the last
	// unit, so a count just under a petabyte still reads "1024 TB".
	if val, err := strconv.ParseFloat(text, 64); err == nil && val >= k && i < len(units)-1 {
		i++
		text = fmt.Sprintf("%.2f", float64(n)/math.Pow(k, float64(i)))
	}
	// Trim trailing zeros after decimal (e.g. "1.20 GB" → "1.2 GB")
	return strings.TrimRight(strings.TrimRight(text, "0"), ".") + " " + units[i]
}

// formatSpeed renders a byte rate for the progress line: one decimal, MB/s
// once the KB/s figure would round to 1024.0, KB/s below, "" when the rate is
// not a positive finite number. formatSpeed in client/lib/transferUtils.ts and fmtSpeed in
// desktop/frontend/src/progress.ts print the same shape; keep the three in step.
func formatSpeed(bytesPerSec float64) string {
	if !isFinitePositive(bytesPerSec) {
		return ""
	}
	kb := fmt.Sprintf("%.1f", bytesPerSec/1024)
	if val, err := strconv.ParseFloat(kb, 64); err == nil && val >= 1024 {
		return fmt.Sprintf("%.1f MB/s", bytesPerSec/1024/1024)
	}
	return kb + " KB/s"
}

// formatDuration renders an ETA for the progress line: "Ns" under a minute,
// "Nm Ns" under an hour, "Nh Nm" beyond. formatETA in
// client/lib/transferUtils.ts and fmtEta in desktop/frontend/src/progress.ts
// print the same shape, but they round up to whole seconds where this
// truncates; keep the three in step.
func formatDuration(d time.Duration) string {
	secs := int(d.Seconds())
	if secs < 0 {
		secs = 0
	}
	if secs < 60 {
		return fmt.Sprintf("%ds", secs)
	}
	if secs < 3600 {
		return fmt.Sprintf("%dm %ds", secs/60, secs%60)
	}
	return fmt.Sprintf("%dh %dm", secs/3600, (secs%3600)/60)
}

// FormatBytes is formatBytes for other packages: the request-link send
// (cli/cmd/floe/sendto.go) prints its own START and ending lines in place of
// the summary box (TL-01, TL-03), and a size there must read exactly as it
// does everywhere else here.
func FormatBytes(n int64) string { return formatBytes(n) }

// FormatDuration is formatDuration for other packages, for the same reason.
func FormatDuration(d time.Duration) string { return formatDuration(d) }

func pluralize(n int, word string) string {
	if n == 1 {
		return fmt.Sprintf("1 %s", word)
	}
	return fmt.Sprintf("%d %ss", n, word)
}

// truncateName caps name at maxLen runes, ending a cut name with an ellipsis.
// Runes, not bytes: a byte slice could land inside a multi-byte sequence and
// hand the terminal a broken UTF-8 tail.
func truncateName(name string, maxLen int) string {
	if utf8.RuneCountInString(name) <= maxLen {
		return name
	}
	r := []rune(name)
	return string(r[:maxLen-1]) + "…"
}

// What the progress line shows of a file's name, in runes: all of a name of
// progressNameMax or fewer, and of a longer one its first progressNameHead,
// an ellipsis and its last progressNameTail.
const (
	progressNameMax  = 30
	progressNameHead = 15
	progressNameTail = progressNameMax - 1 - progressNameHead
)

// progressName fits a name into the progress line. A long name is cut in the
// middle, the rule Floe Desktop's shortPath and the request page follow, so
// the folder a file is in and the end that tells it from its neighbors (a
// number, the " (1)" of a file saved under a new name, the extension) both
// show. Cut at the end, as truncateName cuts, every file of a folder with a
// long name read alike.
//
// Runes, not bytes, for truncateName's reason. A combining mark (category M)
// at the start of the end part belongs to a character in the part that is
// cut, so it goes with it: left in, a terminal draws it on the ellipsis. The
// end can come out empty that way, because a name can end in nothing but
// marks. Nothing else is added or changed, which matters on a receive, where
// the name is the saved one and a sender had a hand in it: the line holds no
// rune the name does not, and no name can stop the transfer here.
func progressName(name string) string {
	if utf8.RuneCountInString(name) <= progressNameMax {
		return name
	}
	r := []rune(name)
	tail := r[len(r)-progressNameTail:]
	for len(tail) > 0 && unicode.IsMark(tail[0]) {
		tail = tail[1:]
	}
	return string(r[:progressNameHead]) + "…" + string(tail)
}

// displayExtMax is the longest tail after the final "." that displayText keeps
// when it shortens a name, matching the 16-unit rule of the browser's
// sanitizeSegment so both surfaces agree on what counts as an extension.
const displayExtMax = 16

// DisplayText is displayText for other packages that print a string a peer
// had a hand in: the peer package's SetupError wraps the SDP token pion quotes
// in its error, and a command that prints a RefusedError's cause line goes
// through here too. Same treatment, same caps; callers pass maxDisplayReason's
// value (300) for an error string.
func DisplayText(s string, maxRunes int) string {
	return displayText(s, maxRunes)
}

// displayText makes a peer-supplied string safe to print to a terminal, hand
// to a GUI callback, or embed in an error: C0/C1 controls, DEL and the Unicode
// bidi controls become "_" through the same sanitizeRune the on-disk sanitizer
// uses, and the result is capped at maxRunes. It is deliberately NOT
// sanitizeComponent: the Windows-only rules describe what a filesystem can
// store, and a name shown on screen is not stored anywhere.
//
// When the cap bites, the stem is shortened and the extension is kept. A plain
// cut at the end would hide what a long name IS at the accept prompt: 251 a's
// plus ".exe" would show as 199 a's and an ellipsis, which is exactly the
// disguise this function exists to close. A tail longer than displayExtMax is
// not an extension and a leading "." is a dotfile, so both get the plain cut.
// The progress bar has a cut of its own, progressName: its label is already
// the on-disk name.
//
// Everything that arrives from the peer and reaches a person goes through
// here: the file name (Incoming box, accept prompt, OnIncoming, OnProgress,
// error strings), the peer's ver, and an incompatible reason.
func displayText(s string, maxRunes int) string {
	clean := strings.Map(func(r rune) rune { return sanitizeRune(r, false) }, s)
	r := []rune(clean)
	if len(r) <= maxRunes {
		return clean
	}
	var ext []rune
	if dot := strings.LastIndex(clean, "."); dot > 0 {
		if tail := []rune(clean[dot:]); len(tail) <= displayExtMax {
			ext = tail
		}
	}
	stem := maxRunes - 1 - len(ext)
	if stem < 1 {
		return truncateName(clean, maxRunes)
	}
	return string(r[:stem]) + "…" + string(ext)
}

func newProgressBar(size int64, index, total int, name string, visible bool) *progressbar.ProgressBar {
	opts := []progressbar.Option{
		progressbar.OptionSetDescription(
			fmt.Sprintf("  [%d/%d] %s", index, total, progressName(name)),
		),
		// Size the bar to the terminal width so the whole line always fits.
		// A fixed width could overflow a narrow window; on Windows the library
		// clears with a bare "\r", so a wrapped line scrolls a new row on every
		// redraw (one line per percentage). Full width keeps it on one line and
		// falls back to an 80-column layout when stdout is not a TTY.
		progressbar.OptionFullWidth(),
		// Default throttle is 0, so the bar re-renders (and fsyncs) on every
		// chunk. Cap redraws to keep the display smooth and cut I/O; the final
		// 100% still renders because render() bypasses the throttle at max.
		progressbar.OptionThrottle(65 * time.Millisecond),
		progressbar.OptionShowBytes(true),
		progressbar.OptionSetTheme(progressbar.Theme{
			Saucer:        "█",
			SaucerPadding: "░",
			BarStart:      "[",
			BarEnd:        "]",
		}),
	}
	// CLI --no-progress: keep the bar object (report closures need a non-nil
	// bar) but never draw it. OptionSetVisibility(false) is in schollz
	// progressbar v3.19.1; an invisible bar never starts, so EndBarLine stays quiet.
	if !visible {
		opts = append(opts, progressbar.OptionSetVisibility(false))
	}
	return progressbar.NewOptions64(size, opts...)
}

const divider = "  ─────────────────────────────────────────────────"

// PrintBox prints a divider-bordered block of aligned label/value rows.
// It does NOT print a leading blank line — callers add spacing as needed.
func PrintBox(rows [][2]string) {
	maxLabel := 0
	for _, r := range rows {
		if len(r[0]) > maxLabel {
			maxLabel = len(r[0])
		}
	}
	fmt.Println(divider)
	for _, r := range rows {
		pad := strings.Repeat(" ", maxLabel-len(r[0]))
		fmt.Printf("  %s%s   %s\n", r[0], pad, r[1])
	}
	fmt.Println(divider)
}

// printSummary prints a boxed block with aligned label/value rows, preceded by
// a blank line. Used for the "Sent" / "Received" summaries at transfer end.
func printSummary(rows [][2]string) {
	fmt.Println()
	PrintBox(rows)
}

// Summary holds pre-computed file-list metadata for display before a send.
type Summary struct {
	TotalBytes int64
	Label      string // e.g. "report.pdf · 2.1 MB" or "5 files · 127.3 MB"
}

// Summarize walks paths as a send does and returns a Summary for
// pre-transfer display. Single files show their name; multiple files show the
// count. It also opens and closes each file once (checkReadable), so a file
// this account cannot open is refused here, before anything touches the
// network.
func Summarize(paths []string) (Summary, error) {
	files, err := collectFiles(paths)
	if err != nil {
		return Summary{}, err
	}
	if len(files) == 0 {
		return Summary{}, ErrNoFiles
	}
	if err := checkReadable(files); err != nil {
		return Summary{}, err
	}
	var total int64
	for _, f := range files {
		total += f.size
	}
	var label string
	if len(files) == 1 {
		label = files[0].displayName + " · " + formatBytes(total)
	} else {
		label = pluralize(len(files), "file") + " · " + formatBytes(total)
	}
	return Summary{TotalBytes: total, Label: label}, nil
}

func isFinitePositive(f float64) bool {
	return !math.IsNaN(f) && !math.IsInf(f, 0) && f > 0
}
