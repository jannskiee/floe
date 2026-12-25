package transfer

// Control-frame classification and the metadata parser: everything that decides
// what an inbound frame IS, before the receive loop acts on it.

import (
	"encoding/json"
	"fmt"
	"math"
	"time"

	"github.com/pion/webrtc/v4"
)

// controlFlushTimeout bounds flushControl. Long enough for a SACK to come back
// over a relay, short enough that nobody notices it on the way out.
const controlFlushTimeout = 2 * time.Second

// abortReason tells the peer why this side is stopping on purpose, in the one
// frame every peer already knows how to display: an "incompatible" whose pv
// range OVERLAPS ours.
//
// That overlap is load-bearing, and it is why this needs no new message type
// and no ProtocolVersion bump. compatErrorFromIncompatible rebuilds the message
// from pv/pvMin only when the ranges genuinely miss; because ours overlap it
// falls through to Reason and prints it verbatim, instead of telling the reader
// to run "floe update". The browser sender does the same through
// sanitizeDisplayText. So the person at the other end reads the actual reason
// rather than the "connection closed while waiting for the receiver" a bare
// close produces.
//
// toReceiver picks the framing, and that is not a style choice. Receiver to
// sender carries no file data, so binary is safe and is what every shipped
// receiver already sends. Sender to receiver MUST be text: on that path a
// binary frame is file data by definition (see the ReceiveFilesWithOptions
// message loop), and shipped Go receivers from v1.1.0 to v1.5.5 would write a
// binary one straight into somebody's file.
//
// Best effort. A failed send changes nothing, because the caller's deferred
// Close reaches the peer either way.
func abortReason(dc *webrtc.DataChannel, localVer, reason string, toReceiver bool) {
	sendIncompatible(dc, incompatibleFrame(localVer, "", reason, -1), toReceiver)
}

// VisitorCancelReason is the one reason a Floe sender gives when the person
// sending stops on purpose: VISITOR_CANCEL_REASON in
// client/lib/request/constants.ts, which the /r page sends on Cancel (and for
// a file it can no longer read), and what Ctrl+C in floe send sends, on a
// request link and on a plain send. A request-link host maps any abort to
// fixed copy of its own and never shows it.
// TestVisitorCancelReasonMatchesTheWebPage pins the two together.
const VisitorCancelReason = "The sender stopped."

// UnreadableFileReason is what a Go sender tells its receiver when one of its
// files can no longer be read: the walk, the open, the Stat or the read of it
// failed. It is the Go twin of SELF_STOP_REASONS.unreadable in
// client/lib/senderSelfStop.ts, the sentence the browser sender already sends
// for this stop, and every receiver shows it as the sender's stop. Fixed copy
// like VisitorCancelReason: it names no surface the receiver might not be on
// and carries no file name or anything the peer sent.
const UnreadableFileReason = "The sender stopped: a file could not be read on their device. Ask them to check it and send again."

// AbortSend is abortReason for a sender that stops on purpose from outside
// SendFilesWithOptions (Ctrl+C in floe send, TL-29 and CLI-02): one text
// incompatible frame with an overlapping range and reason, then the bounded
// flush. Safe while that send is still running on dc, because pion serializes
// writes to the channel's stream, and best effort like abortReason.
func AbortSend(dc *webrtc.DataChannel, localVer, reason string) {
	abortReason(dc, localVer, reason, true)
}

// rejectDescription is abortReason for the case that had it first: a file
// description this receiver will not accept.
func rejectDescription(dc *webrtc.DataChannel, localVer, detail string) {
	abortReason(dc, localVer, "receiver rejected the file description: "+detail, false)
}

// flushControl waits for the SCTP send buffer to drain before the caller's
// teardown runs.
//
// Without it the message is routinely lost (#284: lost in 6 of 6 rounds on one
// machine state and delivered on another, so it is load-dependent). pion's
// Close stops the SCTP transport and aborts the association, and
// gatherOutboundPriorityPackets then suppresses whatever DATA was still queued.
// The peer sees the drop and reports a closed connection rather than the
// reason, which is the wrong cause dressed up as a network fault.
//
// Bounded and best effort: a peer that never acknowledges must not hold the
// teardown open, and a reason lost at the deadline is no worse than today.
//
// A closed channel ends the wait at once. pion releases buffered bytes only on
// the peer's acknowledgment, and a peer that has gone sends none, so the count
// never falls. A peer that closed only its end still acknowledges, but it
// discards what arrives (pion drops frames once its side is closing, and a
// browser delivers a message only while the channel is open), so nothing still
// buffered would be read. A request-link host's channel still counts its
// 16-byte DCEP OPEN until the visitor's delayed SACK, about 200 ms after the
// channel opens, so a visitor who left inside that window held the host's
// refusal here for the whole controlFlushTimeout
// (TestFlushControlReturnsOnceTheChannelHasClosed).
func flushControl(dc *webrtc.DataChannel) {
	if dc == nil {
		return
	}
	deadline := time.After(controlFlushTimeout)
	for dc.BufferedAmount() > 0 && dc.ReadyState() != webrtc.DataChannelStateClosed {
		select {
		case <-deadline:
			return
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// controlMsgMax is the largest message probed as a control message, string or
// binary, matching the browser's CONTROL_MSG_MAX. A real control message is a
// few hundred bytes at most, so anything past this is either file data or a
// peer sending prose where a control message belongs.
const controlMsgMax = 1000

// classifyControl reports whether a frame's BYTES are a Floe control message
// and, if so, its type. It answers a question about content only; whether a
// frame is eligible to be control at all is the caller's to answer, and on the
// receive path the answer is framing: see the ReceiveFilesWithOptions message
// loop, which calls this for string frames only.
//
// Control messages are JSON objects and are capped at controlMsgMax. The cap
// applies here regardless of framing, because without it a peer could hand
// parseMetadata a file name bounded by nothing but pion's 1 GB default. The
// receive loop rejects an over-cap string with an error before this runs.
//
// A message is treated as control ONLY when it parses as a JSON object whose
// "type" is a known control type, so a JSON file whose "type" is something
// else was already safe. What was not safe, and is what the framing gate on
// the receive path fixes, is a JSON file whose "type" IS one of these.
//
// The receive loop acts on "metadata", "end", "incompatible" (a sender's abort)
// and "kc", the link key's proof (keycheck.go), which a receiver without the key
// skips: exactly what a released receiver does with it, an unknown type being a
// string it skips. "ack" and "received" flow the other way and never come through
// the loop's arms: the sender decodes the receiver's frames on its own (the ack
// wait in sendFile, abortFromPeer and parseReceived) under the same controlMsgMax
// bound, and asks here only for a keyed send's kc (wireReplies). A stray "ack" or
// "received" that does reach the receive loop matches no arm of its switch and is
// dropped.
//
// "type" is read by its exact key from a map of RAW values, so no other key's
// value is ever converted here: decoding into interface{} turned a number out
// of float64 range in an unrelated key into a failed decode, which dropped an
// end frame the browser accepted and left the sender waiting. Each arm's own
// parser still validates the fields it reads.
func classifyControl(data []byte) (msgType string, isControl bool) {
	if len(data) > controlMsgMax {
		return "", false
	}
	if !looksLikeJSONObject(data) {
		return "", false
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return "", false
	}
	var t string
	if json.Unmarshal(fields["type"], &t) != nil {
		return "", false
	}
	switch t {
	case "metadata", "end", "ack", "received", "incompatible", "kc":
		return t, true
	}
	return "", false
}

// looksLikeJSONObject reports whether data's first non-whitespace byte is '{',
// a cheap pre-check (mirroring the browser's `text.startsWith('{')`) that avoids
// a full JSON parse attempt on raw binary chunks.
func looksLikeJSONObject(data []byte) bool {
	for _, b := range data {
		switch b {
		case ' ', '\t', '\r', '\n':
			continue
		case '{':
			return true
		default:
			return false
		}
	}
	return false
}

// maxAnnouncedSize bounds fileSize and totalBytes at 2^53-1, the browser's
// Number.MAX_SAFE_INTEGER guard in normalizeFileSize: above it the JSON number
// was not exact where it was written, and above 2^63 the float64 to int64
// conversion yields MinInt64 on amd64, so 1e300 used to arrive as a negative
// size and crash formatBytes.
const maxAnnouncedSize = 1<<53 - 1

// byteCount validates one peer-supplied size. Zero is a real size and passes.
func byteCount(field string, v float64) (int64, error) {
	if v < 0 || v > maxAnnouncedSize || v != math.Trunc(v) {
		return 0, fmt.Errorf("%s %v is not a byte count", field, v)
	}
	return int64(v), nil
}

// parseMetadata extracts FileInfo from a raw metadata JSON string. The numbers
// are validated here, at the one place they enter, so no later caller has to
// wonder whether a size is negative or a position is zero.
func parseMetadata(text string) (FileInfo, error) {
	var m struct {
		Type       string  `json:"type"`
		ID         string  `json:"id"`
		FileName   string  `json:"fileName"`
		FileSize   float64 `json:"fileSize"` // JSON numbers decode as float64
		Index      int     `json:"index"`
		Total      int     `json:"total"`
		TotalBytes float64 `json:"totalBytes"` // absent from older senders → 0
		Pv         int     `json:"pv"`         // absent from older senders → 0 (treated as 1)
		PvMin      int     `json:"pvMin"`      // absent from older senders → 0 (treated as 1)
		Ver        string  `json:"ver"`        // absent from older senders → ""
	}
	if err := json.Unmarshal([]byte(text), &m); err != nil {
		return FileInfo{}, err
	}
	if m.Type != "metadata" {
		return FileInfo{}, fmt.Errorf("not a metadata message")
	}
	fileSize, err := byteCount("file size", m.FileSize)
	if err != nil {
		return FileInfo{}, err
	}
	totalBytes, err := byteCount("batch size", m.TotalBytes)
	if err != nil {
		return FileInfo{}, err
	}
	if m.Index < 1 || m.Total < 1 {
		return FileInfo{}, fmt.Errorf("file index %d of %d is not a position in a batch", m.Index, m.Total)
	}
	if m.Index > m.Total {
		return FileInfo{}, fmt.Errorf("the file index is past the end of its batch")
	}
	// Zero means "not announced" (pre-1.5.0 senders) and is fine; a batch that
	// is smaller than one of its own files is not, and the desktop preview
	// would show it as the batch size ("1 B" for a 5 GB file).
	if totalBytes > 0 && totalBytes < fileSize {
		return FileInfo{}, fmt.Errorf("batch size %d is smaller than the file size %d", totalBytes, fileSize)
	}
	return FileInfo{
		ID:         m.ID,
		FileName:   m.FileName,
		FileSize:   fileSize,
		Index:      m.Index,
		Total:      m.Total,
		TotalBytes: totalBytes,
		Pv:         m.Pv,
		PvMin:      m.PvMin,
		Ver:        m.Ver,
	}, nil
}

// validSHA256Hex is the single definition of the wire digest: exactly 64
// characters, each 0-9 or a-f. Lowercase only, so the check needs no case
// folding and the TS twin (normalizeSha256) is one regular expression.
func validSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// parseEnd reads the optional sha256 of an end frame classifyControl already
// accepted. Absent gives "" and nil: the sender does not hash, and the file is
// committed unverified. Present but not a JSON string (null, a number, an
// object) or a string that fails validSHA256Hex is an error, and the receiver
// refuses the file rather than treat an unreadable digest as absent.
//
// The field is read by its exact key as raw JSON, as the browser reads it: a
// struct tag would also match "SHA256", and a string decode would turn null
// into "" and absent. JSON escapes are undone before validation, and a
// duplicate key keeps its last value, on both sides. The error never embeds
// the value.
func parseEnd(data []byte) (string, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return "", errSHA256Unreadable
	}
	lit, present := fields["sha256"]
	if !present {
		return "", nil
	}
	if len(lit) == 0 || lit[0] != '"' {
		return "", errSHA256Unreadable
	}
	var s string
	if err := json.Unmarshal(lit, &s); err != nil || !validSHA256Hex(s) {
		return "", errSHA256Unreadable
	}
	return s, nil
}
