package transfer

// Formatting for people (format.go): batch summaries, byte and name
// formatting, and the display sanitizer every peer string passes through on
// its way to a terminal or a status line.

import (
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// TestSummarizeSingleFile covers the single-file label format ("name · size").
func TestSummarizeSingleFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "report.pdf")
	if err := os.WriteFile(path, make([]byte, 1024*512), 0644); err != nil { // 512 KB
		t.Fatal(err)
	}
	s, err := Summarize([]string{path})
	if err != nil {
		t.Fatalf("Summarize error: %v", err)
	}
	if s.TotalBytes != 1024*512 {
		t.Errorf("TotalBytes = %d, want %d", s.TotalBytes, 1024*512)
	}
	// Label must contain the filename and a size component.
	if !strings.Contains(s.Label, "report.pdf") {
		t.Errorf("Label %q does not contain filename", s.Label)
	}
	if !strings.Contains(s.Label, "KB") && !strings.Contains(s.Label, "MB") {
		t.Errorf("Label %q has no size unit", s.Label)
	}
}

// TestSummarizeMultiFile covers the multi-file label format ("N files · size").
func TestSummarizeMultiFile(t *testing.T) {
	dir := t.TempDir()
	for i, name := range []string{"a.txt", "b.txt"} {
		data := make([]byte, (i+1)*1024)
		if err := os.WriteFile(filepath.Join(dir, name), data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	s, err := Summarize([]string{filepath.Join(dir, "a.txt"), filepath.Join(dir, "b.txt")})
	if err != nil {
		t.Fatalf("Summarize error: %v", err)
	}
	if !strings.Contains(s.Label, "2 files") {
		t.Errorf("Label %q does not contain '2 files'", s.Label)
	}
}

// TestSummarizeCountsARepeatOnce: the Sending line counts a path given twice
// once, because Summarize walks with collectFiles, as the send does.
func TestSummarizeCountsARepeatOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.txt")
	if err := os.WriteFile(path, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := Summarize([]string{path, path})
	if err != nil {
		t.Fatal(err)
	}
	if s.Label != "a.txt · 5 Bytes" || s.TotalBytes != 5 {
		t.Fatalf("Summarize = %q, %d bytes; want %q, 5", s.Label, s.TotalBytes, "a.txt · 5 Bytes")
	}
}

// TestDisplayText pins the display sanitizer: the on-disk rune mapping, a rune
// cap with an ellipsis, and nothing else. The Windows-only rules do not apply,
// because a name on screen is not stored anywhere. Every row is also checked
// for idempotence, which is what lets a value that was displayed once be run
// through again (the desktop persists FirstName into history) unchanged.
func TestDisplayText(t *testing.T) {
	exact := []struct {
		name string
		in   string
		max  int
		want string
	}{
		{"right to left override", "photo\u202egnp.exe", maxDisplayName, "photo_gnp.exe"},
		{"escape sequence", "\x1b[2Kfake.txt", maxDisplayName, "_[2Kfake.txt"},
		{"carriage return", "a\rb", maxDisplayName, "a_b"},
		{"line and paragraph separators", "a\u2028b\u2029c.txt", maxDisplayName, "a_b_c.txt"},
		{"arabic script untouched", "تقرير.pdf", maxDisplayName, "تقرير.pdf"},
		{"accented latin untouched", "réport résumé.pdf", maxDisplayName, "réport résumé.pdf"},
		{"underscore untouched", "a_b.txt", maxDisplayName, "a_b.txt"},
		{"windows reserved char kept on screen", "backup:2026.log", maxDisplayName, "backup:2026.log"},
		{"empty", "", maxDisplayName, ""},
		{"real version string", "v1.10.4", maxDisplayVer, "v1.10.4"},
		// The cap shortens the stem and keeps the extension, so a long name
		// cannot hide what it is at the accept prompt.
		{"long name keeps its extension", strings.Repeat("n", 250) + ".txt", maxDisplayName, strings.Repeat("n", 195) + "….txt"},
		{"long stem before exe still says exe", strings.Repeat("a", 251) + ".exe", maxDisplayName, strings.Repeat("a", 195) + "….exe"},
		{"tail past 16 runes is not an extension", strings.Repeat("n", 250) + "." + strings.Repeat("e", 20), maxDisplayName, strings.Repeat("n", 199) + "…"},
		{"dotfile has no extension to keep", "." + strings.Repeat("n", 250), maxDisplayName, "." + strings.Repeat("n", 198) + "…"},
	}
	for _, tc := range exact {
		t.Run(tc.name, func(t *testing.T) {
			got := displayText(tc.in, tc.max)
			if got != tc.want {
				t.Errorf("displayText(%q, %d) = %q, want %q", tc.in, tc.max, got, tc.want)
			}
			if again := displayText(got, tc.max); again != got {
				t.Errorf("not idempotent: displayText(%q) = %q", got, again)
			}
		})
	}

	capped := []struct {
		name  string
		in    string
		max   int
		check func(t *testing.T, got string)
	}{
		{"5000 ascii runes", strings.Repeat("x", 5000), maxDisplayName, func(t *testing.T, got string) {
			if n := utf8.RuneCountInString(got); n != 200 {
				t.Errorf("rune count = %d, want 200", n)
			}
			if !strings.HasSuffix(got, "…") || !strings.HasPrefix(got, strings.Repeat("x", 199)) {
				t.Errorf("want 199 x then an ellipsis, got %q", got)
			}
		}},
		{"300 emoji, a cut that must not split a rune", strings.Repeat("😀", 300), maxDisplayName, func(t *testing.T, got string) {
			if n := utf8.RuneCountInString(got); n != 200 {
				t.Errorf("rune count = %d, want 200", n)
			}
			if !utf8.ValidString(got) {
				t.Errorf("cut inside a rune: %q", got)
			}
		}},
		{"10 KB version string", strings.Repeat("v", 10*1024), maxDisplayVer, func(t *testing.T, got string) {
			if n := utf8.RuneCountInString(got); n != 64 {
				t.Errorf("rune count = %d, want 64", n)
			}
		}},
		{"5 KB multi-line reason", strings.Repeat("line one\nline two\n", 300), maxDisplayReason, func(t *testing.T, got string) {
			if n := utf8.RuneCountInString(got); n != 300 {
				t.Errorf("rune count = %d, want 300", n)
			}
			if strings.Contains(got, "\n") {
				t.Errorf("a newline survived: %q", got)
			}
		}},
	}
	for _, tc := range capped {
		t.Run(tc.name, func(t *testing.T) {
			got := displayText(tc.in, tc.max)
			tc.check(t, got)
			if again := displayText(got, tc.max); again != got {
				t.Errorf("not idempotent: displayText(%q) = %q", got, again)
			}
		})
	}
}

// TestFormatBytesNeverPanics pins the guard for the crash a hostile size used
// to cause: math.Log of a negative is NaN, int(NaN) is MinInt64 on amd64, and
// the clamp only guarded the top, so units[i] panicked on the receive
// goroutine and, in the desktop app, ended the whole process.
func TestFormatBytesNeverPanics(t *testing.T) {
	for _, tc := range []struct {
		in   int64
		want string
	}{
		{-1, "0 Bytes"},
		{math.MinInt64, "0 Bytes"},
		{0, "0 Bytes"},
		{1536, "1.5 KB"},
	} {
		if got := formatBytes(tc.in); got != tc.want {
			t.Errorf("formatBytes(%d) = %q, want %q", tc.in, got, tc.want)
		}
	}
	if got := formatBytes(math.MaxInt64); !strings.Contains(got, "TB") {
		t.Errorf("formatBytes(MaxInt64) = %q, want a TB value", got)
	}
}

// TestFormatBytesChoosesTheUnitAfterRounding: chosen from the raw count, the
// unit left a count just under the next one to round up to 1024 in the unit
// below, so 1048575 bytes (1023.999 KB) read "1024 KB". TB is the last unit,
// so a count just under a petabyte still reads in TB.
// client/lib/utils.test.ts pins the same rows, and
// desktop/frontend/src/incoming.test.ts the same boundaries.
func TestFormatBytesChoosesTheUnitAfterRounding(t *testing.T) {
	for _, tc := range []struct {
		in   int64
		want string
	}{
		// Just under the next unit: the carry.
		{1048571, "1 MB"},
		{1<<20 - 1, "1 MB"},
		{1073736582, "1 GB"},
		{1<<30 - 1, "1 GB"},
		{1099506259067, "1 TB"},
		{1<<40 - 1, "1 TB"},
		// TB is the last unit.
		{1<<50 - 1, "1024 TB"},
		{1 << 50, "1024 TB"},
		// Rounds below 1024, or is a power of 1024: unchanged.
		{1000, "1000 Bytes"},
		{1023, "1023 Bytes"},
		{1048570, "1023.99 KB"},
		{1073736581, "1023.99 MB"},
		{1099506259066, "1023.99 GB"},
		{512 << 10, "512 KB"},
		{1 << 10, "1 KB"},
		{1 << 20, "1 MB"},
		{1 << 30, "1 GB"},
		{1 << 40, "1 TB"},
	} {
		if got := formatBytes(tc.in); got != tc.want {
			t.Errorf("formatBytes(%d) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// TestTruncateNameCountsRunes: the cut is in runes, so a multi-byte name never
// loses half a character to the ellipsis.
func TestTruncateNameCountsRunes(t *testing.T) {
	got := truncateName("ééééé", 3)
	if got != "éé…" {
		t.Errorf("truncateName(ééééé, 3) = %q, want %q", got, "éé…")
	}
	if !utf8.ValidString(got) {
		t.Errorf("cut inside a rune: %q", got)
	}
	if got := truncateName("ab", 3); got != "ab" {
		t.Errorf("short name changed: %q", got)
	}
}

// drawnName draws one file's progress line at 0 percent through
// newProgressBar, which a send and a receive both draw with, and returns the
// line up to its percentage: the "  [i/n] " in front, then the name as the
// line shows it.
func drawnName(t *testing.T, index, total int, name string) string {
	t.Helper()
	// The bar takes os.Stdout as it is made, so the swap comes first.
	restore := captureStdout(t)
	bar := newProgressBar(100, index, total, name, true)
	err := bar.RenderBlank()
	line := restore()
	if err != nil {
		t.Fatalf("RenderBlank: %v", err)
	}
	end := strings.Index(line, "   0% [")
	if !strings.HasPrefix(line, "\r  [") || end < 0 {
		t.Fatalf("the progress line changed its shape: %q", line)
	}
	return line[len("\r"):end]
}

// TestProgressLineKeepsBothEndsOfALongName: the line shows at most 30
// characters of a name, counted in runes. A longer name is cut in the middle:
// its first 15 runes, one ellipsis and its last 14. The folder a file is in
// and the end that tells it from its neighbors (a number, the " (1)" of a
// file saved under a new name, the extension) then both show. The "[i/n]" in
// front is not part of the 30, and a space at the cut is part of the name.
func TestProgressLineKeepsBothEndsOfALongName(t *testing.T) {
	for _, tc := range []struct {
		name         string
		index, total int
		in           string
		want         string
	}{
		{"a file saved under a new name, two folders down", 1, 3, "photos/2026-06-trip/DSC_4000 (1).NEF", "  [1/3] photos/2026-06-…C_4000 (1).NEF"},
		{"31 runes, the shortest name that is cut", 1, 1, "abcdefghijklmnopqrstuvwxyz01234", "  [1/1] abcdefghijklmno…rstuvwxyz01234"},
		{"one long name with no folder", 2, 12, "Quarterly sales report for the northern region, final draft.xlsx", "  [2/12] Quarterly sales…nal draft.xlsx"},
		{"a start that ends with a space", 1, 2, "Wedding photos June 2026/DSC_4000.NEF", "  [1/2] Wedding photos …6/DSC_4000.NEF"},
		{"two extensions", 7, 7, "backups/2026-12-19/database-dump-production (1).sql.gz", "  [7/7] backups/2026-12…ion (1).sql.gz"},
		// A combining mark counts as a rune like any other: 29 characters and
		// two accents written as U+0301 are 31 runes, so this name is cut.
		{"31 runes, two of them combining marks", 1, 1, "re\u0301sume\u0301 de candidature (1).pdf", "  [1/1] re\u0301sume\u0301 de can…dature (1).pdf"},
		{"runes of two bytes", 1, 1, "Présentation trimestrielle des résultats financiers (révisée).pptx", "  [1/1] Présentation tr…(révisée).pptx"},
		{"31 runes of two bytes", 1, 1, strings.Repeat("é", 31), "  [1/1] " + strings.Repeat("é", 15) + "…" + strings.Repeat("é", 14)},
		{"runes of three bytes", 1, 1, "写真/2026年6月の家族旅行/結婚式の写真とビデオの最終版 (2).mp4", "  [1/1] 写真/2026年6月の家族旅行…デオの最終版 (2).mp4"},
		{"runes of four bytes", 1, 1, "🎂🎉🎈 Birthday party photos and videos 🎁🎊 2026-05-14.zip", "  [1/1] 🎂🎉🎈 Birthday pa…2026-05-14.zip"},
		{"a name of dots", 1, 1, strings.Repeat(".", 40), "  [1/1] " + strings.Repeat(".", 15) + "…" + strings.Repeat(".", 14)},
		{"the last of ten thousand files", 10000, 10000, "photos/2026-06-trip/DSC_4000 (1).NEF", "  [10000/10000] photos/2026-06-…C_4000 (1).NEF"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := drawnName(t, tc.index, tc.total, tc.in); got != tc.want {
				t.Errorf("the line starts %q, want %q", got, tc.want)
			}
		})
	}
}

// TestProgressLineTellsTwoFilesOfOneFolderApart: cut at its end, every file
// of a folder with a long name drew the same 30 characters.
func TestProgressLineTellsTwoFilesOfOneFolderApart(t *testing.T) {
	first := drawnName(t, 1, 2, "Wedding photos June 2026/DSC_4000.NEF")
	second := drawnName(t, 1, 2, "Wedding photos June 2026/DSC_4001.NEF")
	if first == second {
		t.Errorf("two files drew the same line: %q", first)
	}
}

// TestProgressLineEndNeverStartsWithACombiningMark: a combining mark belongs
// to the character before it. When the cut parts the two, the mark is left
// out as well: kept, it would be drawn on the ellipsis. So the end is the
// name's last 14 runes less every combining mark it starts with, and the line
// is then shorter than 30. A combining mark is a rune of Unicode category M,
// which unicode.IsMark reports: nonspacing, spacing and enclosing marks.
// Nothing else moves. The start is the first 15 runes whatever follows them,
// and a mark anywhere else stays where it is.
//
// Names from macOS are often written this way, "é" as "e" and U+0301 and "デ"
// as "テ" and U+3099, and the marks below are spelled with escapes so that an
// editor cannot join them up.
func TestProgressLineEndNeverStartsWithACombiningMark(t *testing.T) {
	for _, tc := range []struct {
		name string
		in   string
		want string
	}{
		{"an accent", "Candidatures 2026/re\u0301sume\u0301 final (1).md", "Candidatures 20… final (1).md"},
		{"two marks on one letter", "Ba\u0301o ca\u0301o 2026/Ta\u0300i lie\u0323\u0302u 2 (1).docx", "Ba\u0301o ca\u0301o 2026/…u 2 (1).docx"},
		{"the second of two marks", "Ba\u0301o ca\u0301o 2026/Ta\u0300i lie\u0323\u0302u 20 (1).docx", "Ba\u0301o ca\u0301o 2026/…u 20 (1).docx"},
		{"a Japanese voicing mark", "2026年の夏休みの家族旅行の写真/結婚式のヒ\u3099テ\u3099オ 最終版 (1).mp4", "2026年の夏休みの家族旅行の…オ 最終版 (1).mp4"},
		// U+093E, the vowel sign of the Hindi word for a shop, is a spacing mark.
		{"a spacing mark", "Monthly sales reports/\u0926\u0941\u0915\u093E\u0928 2026 (1).md", "Monthly sales r…\u0928 2026 (1).md"},
		// U+20E3, which draws a key around the digit before it, is an enclosing mark.
		{"an enclosing mark", "Install guide for the lab/Step 1\uFE0F\u20E3 setup (1).md", "Install guide f… setup (1).md"},
		{"a mark further into the end stays", "Photos de vacances/e\u0301te\u0301 26 (1).md", "Photos de vacan…te\u0301 26 (1).md"},
		{"a mark right after the start is cut with the middle", "Compte rendu de\u0301taille\u0301 de la re\u0301union (1).pdf", "Compte rendu de…union (1).pdf"},
		// On a receive the name is the saved one, and a sender chooses it. These
		// three must draw a line too, and none may stop the transfer.
		{"an end of nothing but marks", "abcdefghijklmnopqrstuvwxyz" + strings.Repeat("\u0301", 20), "abcdefghijklmno…"},
		{"marks from the cut to the last 13 runes", "abcdefghijklmnop" + strings.Repeat("\u0301", 71) + "0123456789abc", "abcdefghijklmno…0123456789abc"},
		{"a name of nothing but marks", strings.Repeat("\u0301", 40), strings.Repeat("\u0301", 15) + "…"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, want := drawnName(t, 1, 1, tc.in), "  [1/1] "+tc.want; got != want {
				t.Errorf("the line starts %q, want %q", got, want)
			}
		})
	}
}

// TestProgressLineShowsAShortNameWhole: a name of 30 runes or fewer is drawn
// as it is, combining marks and all. The count is in runes, so 30 characters
// of two, three or four bytes each are still 30.
func TestProgressLineShowsAShortNameWhole(t *testing.T) {
	for _, tc := range []struct {
		name         string
		index, total int
		in           string
		want         string
	}{
		{"a short name", 1, 3, "report.pdf", "  [1/3] report.pdf"},
		{"29 runes", 1, 1, "abcdefghijklmnopqrstuvwxyz012", "  [1/1] abcdefghijklmnopqrstuvwxyz012"},
		{"30 runes", 1, 1, "abcdefghijklmnopqrstuvwxyz0123", "  [1/1] abcdefghijklmnopqrstuvwxyz0123"},
		{"30 runes, two folders down", 2, 12, "photos/2026-6/DSC_4000 (1).NEF", "  [2/12] photos/2026-6/DSC_4000 (1).NEF"},
		{"30 runes of two bytes", 1, 1, strings.Repeat("é", 30), "  [1/1] " + strings.Repeat("é", 30)},
		{"30 runes of three bytes", 1, 1, strings.Repeat("日本語", 10), "  [1/1] " + strings.Repeat("日本語", 10)},
		{"30 runes of four bytes", 1, 1, strings.Repeat("😀", 30), "  [1/1] " + strings.Repeat("😀", 30)},
		{"a short name with combining marks", 1, 1, "re\u0301sume\u0301.pdf", "  [1/1] re\u0301sume\u0301.pdf"},
		{"30 runes, two of them combining marks", 1, 1, "Re\u0301sume\u0301 de candidature (1).md", "  [1/1] Re\u0301sume\u0301 de candidature (1).md"},
		{"30 runes, the last of ten thousand files", 10000, 10000, "abcdefghijklmnopqrstuvwxyz0123", "  [10000/10000] abcdefghijklmnopqrstuvwxyz0123"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := drawnName(t, tc.index, tc.total, tc.in); got != tc.want {
				t.Errorf("the line starts %q, want %q", got, tc.want)
			}
		})
	}
}

// TestProgressLineCutAddsOnlyAnEllipsis: what the line shows of a name is the
// name itself, or a start of it, one ellipsis and an end of it. On a receive
// the name is the saved one, which a sender had a hand in, so the cut may add
// nothing else: no rune the name does not hold, never half a character, and
// never more than 30 runes.
func TestProgressLineCutAddsOnlyAnEllipsis(t *testing.T) {
	for _, name := range []string{
		"photos/2026-06-trip/DSC_4000 (1).NEF",
		"Candidatures 2026/re\u0301sume\u0301 final (1).md",
		"2026年の夏休みの家族旅行の写真/結婚式のヒ\u3099テ\u3099オ 最終版 (1).mp4",
		// A family emoji: seven runes joined by U+200D, five times.
		strings.Repeat("👨\u200d👩\u200d👧\u200d👦", 5) + ".png",
		// Right-to-left letters, and the "_" that the saved name has where a
		// sender put a control or a bidi mark.
		"تقرير المبيعات السنوي للمنطقة الشمالية _gnp.exe",
		"invoice_2026_12_19_final_final_really_final_gpj.exe",
		strings.Repeat("é", 31),
		strings.Repeat("😀", 31),
	} {
		got := strings.TrimPrefix(drawnName(t, 1, 1, name), "  [1/1] ")
		start, end, cut := strings.Cut(got, "…")
		if !cut || start == "" || !strings.HasPrefix(name, start) || !strings.HasSuffix(name, end) {
			t.Errorf("the line shows %q of %q, want a start of the name, one ellipsis and an end of it", got, name)
		}
		if !utf8.ValidString(got) {
			t.Errorf("the line cuts inside a character: %q", got)
		}
		if n := utf8.RuneCountInString(got); n > 30 {
			t.Errorf("the line shows %d runes of %q, want 30 at most", n, name)
		}
	}
	// A name made of ellipses is cut like any other.
	if got := drawnName(t, 1, 1, strings.Repeat("…", 40)); got != "  [1/1] "+strings.Repeat("…", 30) {
		t.Errorf("a name of 40 ellipses draws %q, want 30 of them", got)
	}
}

// TestTruncateNameStillCutsAtTheEnd: the progress line's cut is its own.
// truncateName, which displayText falls back on when a cap leaves no room for
// a name's stem, still keeps the start and ends with the ellipsis.
func TestTruncateNameStillCutsAtTheEnd(t *testing.T) {
	if got, want := truncateName("abcdefghijklmnopqrstuvwxyz0123456789", 30), "abcdefghijklmnopqrstuvwxyz012…"; got != want {
		t.Errorf("truncateName = %q, want %q", got, want)
	}
	// An extension of 14 runes leaves a cap of 10 no room for a stem.
	if got, want := displayText("holiday-photos.tar-gz-backup", 10), "holiday-p…"; got != want {
		t.Errorf("displayText = %q, want %q", got, want)
	}
}

// TestFormatSpeed pins the speed in the Sent and Received boxes ("Time  8s ·
// avg 1.4 MB/s"). The "" rows are why the boxes guard the call: a zero
// elapsed time divides to +Inf or NaN, and the box then shows the time alone.
// The rows that also appear in client/lib/transferUtils.test.ts or
// desktop/frontend/src/progress.test.ts expect the same strings there.
func TestFormatSpeed(t *testing.T) {
	for _, tc := range []struct {
		in   float64
		want string
	}{
		{0, ""},
		{-1, ""},
		{math.NaN(), ""},  // 0 bytes over a zero elapsed time
		{math.Inf(1), ""}, // some bytes over a zero elapsed time
		{math.Inf(-1), ""},
		{1, "0.0 KB/s"}, // positive but under 0.05 KB/s: still printed
		{500, "0.5 KB/s"},
		{512 * 1024, "512.0 KB/s"},
		{468 * 1024, "468.0 KB/s"},  // docs/cli/receive.mdx
		{1000 * 1000, "976.6 KB/s"}, // 1 MB here is 1,048,576 bytes (docs/cli/send.mdx)
		{1048524, "1023.9 KB/s"},
		{1048525, "1.0 MB/s"},       // the KB/s figure would round to 1024.0
		{1024*1024 - 1, "1.0 MB/s"}, // read "1024.0 KB/s" when the switch sat at 1048576
		{1024 * 1024, "1.0 MB/s"},
		{1.4 * 1024 * 1024, "1.4 MB/s"}, // docs/cli/send.mdx
		{5.5 * 1024 * 1024, "5.5 MB/s"},
		{1024 * 1024 * 1024, "1024.0 MB/s"},
		{1024 * 1024 * 1024 * 1024, "1048576.0 MB/s"}, // there is no GB/s
	} {
		if got := formatSpeed(tc.in); got != tc.want {
			t.Errorf("formatSpeed(%v) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// TestFormatDuration pins the time in the Sent and Received boxes and in
// floe send --to's arrived line ("All 12 files arrived (38 GB in 17m 4s,
// direct)."), which calls the exported FormatDuration. Two differences from
// the TypeScript twins are Go behavior to keep: this truncates to whole
// seconds where formatETA and fmtEta round up, and a negative duration prints
// "0s" where they print nothing.
func TestFormatDuration(t *testing.T) {
	for _, tc := range []struct {
		in   time.Duration
		want string
	}{
		{0, "0s"},
		{500 * time.Millisecond, "0s"}, // docs/cli/send.mdx: "48 Bytes in 0s"
		{999 * time.Millisecond, "0s"},
		{time.Second, "1s"},
		{8 * time.Second, "8s"}, // docs/cli/send.mdx
		{59 * time.Second, "59s"},
		{59900 * time.Millisecond, "59s"}, // the TypeScript twins print "1m 0s"
		{60 * time.Second, "1m 0s"},
		{90 * time.Second, "1m 30s"},
		{17*time.Minute + 4*time.Second, "17m 4s"}, // docs/cli/send.mdx
		{3599 * time.Second, "59m 59s"},
		{3599999 * time.Millisecond, "59m 59s"},
		{time.Hour, "1h 0m"},
		{time.Hour + 59*time.Second, "1h 0m"}, // seconds are dropped from an hour on
		{90 * time.Minute, "1h 30m"},
		{10000 * time.Second, "2h 46m"},
		{100*time.Hour + 59*time.Minute + 59*time.Second, "100h 59m"}, // there are no days
		// Clamped to zero. The TypeScript twins print "" for a negative.
		{-time.Second, "0s"},
		{-time.Hour, "0s"},
	} {
		if got := formatDuration(tc.in); got != tc.want {
			t.Errorf("formatDuration(%v) = %q, want %q", tc.in, got, tc.want)
		}
		if got := FormatDuration(tc.in); got != tc.want {
			t.Errorf("FormatDuration(%v) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
