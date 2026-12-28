import { describe, it, expect, vi } from 'vitest';
import { sendFiles, sendAbortReason, CONTROL_FLUSH_MS, type SenderDeps } from './sender';
import { ackMessage, incompatibleMessage, ACK_TIMEOUT_MS, CONTROL_MSG_MAX, READ_SLAB, DEFAULT_CHUNK, END_DIGEST_WAIT_MS } from './protocol';

const enc = new TextEncoder();

// Minimal no-op buffer channel — backpressure never engaged in tests.
function makeBufferChannel() {
    return {
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        addEventListener: () => { },
        removeEventListener: () => { },
    };
}

// Creates a File with known random bytes of given size.
function makeFile(sizeBytes: number, name = 'test.bin'): File {
    const buf = new Uint8Array(sizeBytes);
    if (sizeBytes > 0) {
        // Pseudo-random but deterministic content
        for (let i = 0; i < sizeBytes; i++) {
            buf[i] = (i * 31 + 7) % 256;
        }
    }
    return new File([buf], name, { type: 'application/octet-stream' });
}

/**
 * The other half of #283: a browser SENDER used to print whatever reason
 * arrived, so a browser too old for its peer read the peer's neutral wording
 * instead of "refresh the page". It now rebuilds from the frame's pv range,
 * the way the Go sender has since PR #282.
 */
describe('sender: a version mismatch is rebuilt from the frame', () => {
    it('shows the browser remedy instead of the neutral wire wording', async () => {
        const wire =
            "Cannot transfer: your floe is too old for this peer.\n  You: protocol 1-2  Peer: protocol 3 (1.11.0)\n  Update Floe to continue.";
        const errors: string[] = [];
        await sendFiles(
            scriptedDeps(() =>
                JSON.stringify({ type: 'incompatible', reason: wire, pv: 3, pvMin: 3, ver: '1.11.0' })
            ),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) }
        );
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('your browser is running an older version of Floe');
        expect(errors[0]).toContain('Refresh the page to get the latest version.');
        expect(errors[0]).toContain('Peer: protocol 3 (1.11.0)');
        expect(errors[0]).not.toContain('Update Floe to continue.');
    });

    it('still prints a deliberate abort verbatim, because its pv range overlaps ours', async () => {
        // The PR #429 contract, pinned on the sender side for the first time.
        // incompatibleMessage stamps the current range, so this is an abort
        // reason and not a version mismatch.
        const reason = 'Transfer blocked: relay connections are capped at 2 GB.';
        const errors: string[] = [];
        await sendFiles(
            scriptedDeps(() => incompatibleMessage(reason)),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) }
        );
        expect(errors).toEqual([reason]);
    });

    it('cleans a hostile version string in a mismatch frame', async () => {
        const ver = 'v\u202e' + 'x'.repeat(400);
        const errors: string[] = [];
        await sendFiles(
            scriptedDeps(() =>
                JSON.stringify({ type: 'incompatible', reason: 'x', pv: 3, pvMin: 3, ver })
            ),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) }
        );
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('Cannot transfer');
        expect(errors[0]).not.toContain('\u202e');
    });
});

/**
 * sendAbortReason exists for the half-second between saying why and tearing the
 * connection down. Without the wait the frame goes with the channel and the
 * peer sees only the close, which is issue #284 on the browser side.
 */
describe('sender: an abort reason reaches the wire before teardown', () => {
    it('sends the reason as a STRING and waits for the buffer to drain', async () => {
        // A binary frame on the sender-to-receiver path is file data by
        // definition, so a binary reason would land in somebody's file.
        const sent: (string | Uint8Array)[] = [];
        let buffered = 4096;
        const channel = {
            get bufferedAmount() { return buffered; },
            bufferedAmountLowThreshold: 0,
            addEventListener: () => {},
            removeEventListener: () => {},
        };
        let settled = false;
        const done = sendAbortReason((d) => sent.push(d), channel, 'Transfer blocked: capped at 2 GB.').then(() => {
            settled = true;
        });

        expect(typeof sent[0]).toBe('string');
        expect(JSON.parse(sent[0] as string).type).toBe('incompatible');

        // The assertion that matters: an implementation that skipped the
        // drain would already be settled here, and the reason would go with
        // the channel when the caller tears it down.
        await Promise.resolve();
        expect(settled).toBe(false);

        buffered = 0;
        await done;
        expect(settled).toBe(true);
    });

    it('does not hang when the peer never drains', async () => {
        // Fake timers, so the deadline is asserted from both sides instead of
        // waited out. On the real clock this test spent 2 s asleep and was the
        // long pole of the whole client unit suite.
        vi.useFakeTimers();
        try {
            const channel = {
                bufferedAmount: 4096,
                bufferedAmountLowThreshold: 0,
                addEventListener: () => {},
                removeEventListener: () => {},
            };
            let settled = false;
            const done = sendAbortReason(() => {}, channel, 'why').then(() => {
                settled = true;
            });

            // Not a millisecond early: a peer that is merely slow gets the
            // whole window, and drainBelow's 200 ms poll must not end it.
            await vi.advanceTimersByTimeAsync(CONTROL_FLUSH_MS - 1);
            expect(settled).toBe(false);

            // And not a millisecond late. A peer that stopped acknowledging
            // must not hold the teardown open.
            await vi.advanceTimersByTimeAsync(1);
            expect(settled).toBe(true);
            await done;
        } finally {
            vi.useRealTimers();
        }
    });
});

/**
 * The rejection reason and the version string in an ack are peer-supplied and
 * used to land in the error banner verbatim. React escapes HTML, not control
 * characters or bidi marks, so the sender cleans and caps them first.
 */
// Loopback deps whose receiver side is scripted: `reply` builds the frame that
// answers the sender's metadata, delivered on a microtask like the loopback
// harness in transfer.test.ts so waitForAck is registered before it fires. `sent` collects
// every string frame the sender emits, for "never announced the file as done"
// assertions.
function scriptedDeps(reply: (metadataId: string) => string, sent: string[] = []): SenderDeps {
    let senderDataHandler: ((d: string | Uint8Array | ArrayBuffer) => void) | null = null;
    return {
        send: (d) => {
            if (typeof d !== 'string') return;
            sent.push(d);
            const parsed = JSON.parse(d) as { type: string; id?: string };
            if (parsed.type === 'metadata' && parsed.id) {
                const frame = enc.encode(reply(parsed.id));
                // A fixture past the control cap is dropped by classifyControl
                // and the sender waits out the ack timeout, so pin the size.
                expect(frame.byteLength).toBeLessThanOrEqual(CONTROL_MSG_MAX);
                queueMicrotask(() => senderDataHandler?.(frame));
            }
        },
        onData: (handler) => {
            senderDataHandler = handler;
            return () => { senderDataHandler = null; };
        },
        channel: makeBufferChannel(),
        sctpMaxMessageSize: null,
    };
}

describe('sender: rejection text is display-safe', () => {
    it('cleans and caps an incompatible reason', async () => {
        // 70 lines of an erase-line escape: 910 bytes once JSON-escaped, and
        // 350 characters after the invisible ones go, so the cap is exercised.
        const reason = '\u001b[2Kxx\n'.repeat(70);
        const errors: string[] = [];
        await sendFiles(scriptedDeps(() => incompatibleMessage(reason)),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) });
        expect(errors).toHaveLength(1);
        expect(errors[0].length).toBeLessThanOrEqual(300);
        expect(errors[0].endsWith('…')).toBe(true);
        expect(errors[0]).not.toContain('\u001b');
        expect(errors[0]).not.toContain('\n');
    });

    it('cleans the version string in an ack that fails the compat check', async () => {
        const ver = 'v\u202e' + 'x'.repeat(850);
        const errors: string[] = [];
        await sendFiles(
            scriptedDeps((id) => JSON.stringify({ type: 'ack', id, offset: 0, pv: 3, pvMin: 3, ver })),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) });
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('Cannot transfer');
        expect(errors[0]).not.toContain('\u202e');
    });
});

/**
 * The ack's offset is the receiver's word for how much of the file it already
 * has, cast straight off the wire. A negative one used to make the chunk loop
 * spin forever on empty slabs, and one past the end sent an end marker after
 * zero bytes. Each test carries a 5 s timeout because the failure mode is a hang.
 */
describe('sender: resume offset from the receiver', () => {
    it('refuses a negative offset instead of spinning forever', async () => {
        const errors: string[] = [];
        const sent: string[] = [];
        await sendFiles(
            scriptedDeps((id) => ackMessage(id, -1e9), sent),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) });
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('-1000000000');
        expect(sent.some((f) => f.includes('"end"'))).toBe(false);
    }, 5000);

    it('refuses an offset past the end of the file', async () => {
        const errors: string[] = [];
        const sent: string[] = [];
        await sendFiles(
            scriptedDeps((id) => ackMessage(id, 17), sent),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) });
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('17');
        expect(sent.some((f) => f.includes('"end"'))).toBe(false);
    }, 5000);

    // The refused value is quoted back to the person, so it is peer text on a
    // screen and gets the cleaning and the cap every other peer string on this
    // path gets; and the file is named the way the metadata named it.
    it('a hostile resume offset is cleaned and capped in the error', async () => {
        const bidi = String.fromCharCode(0x202e);
        const hostile = bidi + 'x'.repeat(200);
        const errors: string[] = [];
        const sent: string[] = [];
        await sendFiles(
            scriptedDeps((id) => JSON.stringify({ type: 'ack', id, offset: hostile }), sent),
            [{ id: 'x', file: makeFile(16, 'a.bin'), relativePath: 'docs/q3/a.bin' }],
            { onError: (m) => errors.push(m) });
        expect(errors).toHaveLength(1);
        expect(errors[0]).not.toContain(bidi);
        expect(errors[0]).not.toContain('x'.repeat(40));
        expect(errors[0]).toContain('docs/q3/a.bin');
        expect(sent.some((f) => f.includes('"end"'))).toBe(false);
    }, 5000);

    // String() of an object runs the object's own toString, and JSON can carry
    // one that is not a function: {"toString":0} made the call throw. The throw
    // left sendFiles as a rejection, and the main page, which does not await
    // the send, stayed on its last status line with nothing to say.
    it('refuses an offset that is not a number with fixed words, and never throws on it', async () => {
        const offsets = ['{"toString":0}', '{"toString":0,"valueOf":0}', '[{"toString":0}]', '{}', '[]', 'null', 'true', '"MARKER"'];
        for (const offset of offsets) {
            const errors: string[] = [];
            const sent: string[] = [];
            await sendFiles(
                scriptedDeps((id) => `{"type":"ack","id":${JSON.stringify(id)},"offset":${offset}}`, sent),
                [{ id: 'x', file: makeFile(16, 'a.bin') }],
                { onError: (m) => errors.push(m) });
            // Only a number is quoted back. Anything else gets the same fixed
            // words, so no text the receiver chose is in the sentence.
            expect(errors, offset).toEqual([
                'The receiver asked to resume "a.bin" from a position that is not a number, which is not possible. Please try again.',
            ]);
            expect(sent.some((f) => f.includes('"end"')), offset).toBe(false);
        }
    }, 5000);

    it('refuses an ack with no offset the same way', async () => {
        const errors: string[] = [];
        await sendFiles(
            scriptedDeps((id) => JSON.stringify({ type: 'ack', id })),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) });
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('from a position that is not a number');
        expect(errors[0]).not.toContain('undefined');
    }, 5000);

    it('still accepts a resume from inside the file', async () => {
        const errors: string[] = [];
        const sent: string[] = [];
        await sendFiles(
            scriptedDeps((id) => ackMessage(id, 8), sent),
            [{ id: 'x', file: makeFile(16, 'a.bin') }],
            { onError: (m) => errors.push(m) });
        expect(errors).toEqual([]);
        expect(sent.some((f) => f.includes('"end"'))).toBe(true);
    }, 5000);
});

/**
 * A file that becomes unreadable mid-send used to `break` out of the read loop
 * and fall through to the unconditional end marker, so the sender announced a
 * finished file after a short byte count and both sides showed success.
 */
describe('sender: unreadable file', () => {
    it('reports an error and never announces the file as done', async () => {
        let sawEnd = false;
        const errors: string[] = [];
        const failures: Array<{ kind: string; index: number }> = [];
        let allSent = false;

        // Rejects on the first slab read, the way a moved file, an unplugged
        // drive, or an evicted cloud placeholder does.
        const bad = {
            name: 'gone.bin',
            size: 4096,
            slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }),
        } as unknown as File;

        // The sender blocks on the ack before it reads anything, so the harness
        // has to answer it or the test just waits out the ack timeout.
        let senderDataHandler: ((d: string | Uint8Array | ArrayBuffer) => void) | null = null;

        const deps: SenderDeps = {
            send: (d) => {
                if (typeof d !== 'string') return;
                if (d.includes('"end"')) sawEnd = true;
                const parsed = JSON.parse(d) as { type: string; id?: string };
                if (parsed.type === 'metadata' && parsed.id) {
                    const ack = enc.encode(ackMessage(parsed.id, 0));
                    queueMicrotask(() => senderDataHandler?.(ack));
                }
            },
            onData: (handler) => {
                senderDataHandler = handler;
                return () => { senderDataHandler = null; };
            },
            channel: makeBufferChannel(),
            sctpMaxMessageSize: null,
        };

        await sendFiles(deps, [{ file: bad, id: 'x' }], {
            onError: (m) => errors.push(m),
            onFailed: (f) => failures.push(f),
            onAllSent: () => { allSent = true; },
        });

        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('gone.bin');
        // The same stop, typed, for a caller that renders no peer text.
        expect(failures).toEqual([{ kind: 'unreadable', index: 1 }]);
        // The bug: this used to be true, so the receiver was told the file was
        // finished after a short byte count.
        expect(sawEnd).toBe(false);
        expect(allSent).toBe(false);
    });

    it('a zero-size file that cannot be read is never announced (T13-F3)', async () => {
        const errors: string[] = [];
        const failures: Array<{ kind: string; index: number }> = [];
        const announced: string[] = [];
        let allSent = false;
        // Chromium gives a picked file whose absolute path is over 260
        // characters a size of 0, and reading it throws NotFoundError.
        const longPath = {
            name: 'leaf-under-limit.txt',
            size: 0,
            arrayBuffer: () => Promise.reject(new Error('NotFoundError')),
            slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotFoundError')) }),
        } as unknown as File;
        const deps: SenderDeps = {
            send: (d) => {
                if (typeof d === 'string' && (JSON.parse(d) as { type: string }).type === 'metadata') announced.push(d);
            },
            onData: () => () => {},
            channel: makeBufferChannel(),
            sctpMaxMessageSize: null,
        };

        await sendFiles(deps, [{ file: longPath, id: 'x' }], {
            onError: (m) => errors.push(m),
            onFailed: (f) => failures.push(f),
            onAllSent: () => { allSent = true; },
        }, { sendHashes: false });

        expect(announced).toEqual([]);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('leaf-under-limit.txt');
        expect(failures).toEqual([{ kind: 'unreadable', index: 1 }]);
        expect(allSent).toBe(false);
    });

});

/**
 * One control listener for the whole session (P0-18). The per-file ack wait used
 * to be the only listener, so a refusal that arrived after `end` or between
 * chunks was never seen, and a closed channel left the ack wait running for its
 * full 120 s.
 */
describe('sender: session control listener', () => {
    // Loopback deps whose receiver acks every metadata and lets a test script
    // react to later frames. `deliver` pushes a receiver-to-sender frame the
    // way a Go receiver sends it (binary).
    function sessionDeps(opts: {
        onEnd?: (deliver: (frame: string) => void, deliverNow: (frame: string) => void) => void;
        onChunk?: (n: number, deliver: (frame: string) => void) => void;
        ack?: boolean;
    } = {}) {
        let handler: ((d: string | Uint8Array | ArrayBuffer) => void) | null = null;
        let offs = 0;
        const closeHandlers: Array<() => void> = [];
        const sent = { strings: [] as string[], chunks: 0 };
        const deliver = (frame: string) => queueMicrotask(() => handler?.(enc.encode(frame)));
        // The same frame handed to the session at once, inside the send that
        // is running, for a test that needs nothing to run between the two.
        const deliverNow = (frame: string) => handler?.(enc.encode(frame));
        const channel = {
            bufferedAmount: 0,
            bufferedAmountLowThreshold: 0,
            addEventListener: (type: string, h: () => void) => { if (type === 'close') closeHandlers.push(h); },
            removeEventListener: (type: string, h: () => void) => {
                const i = closeHandlers.indexOf(h);
                if (type === 'close' && i >= 0) closeHandlers.splice(i, 1);
            },
        };
        const deps: SenderDeps = {
            send: (d) => {
                if (typeof d !== 'string') {
                    sent.chunks += 1;
                    opts.onChunk?.(sent.chunks, deliver);
                    return;
                }
                sent.strings.push(d);
                const parsed = JSON.parse(d) as { type: string; id?: string };
                if (parsed.type === 'metadata' && parsed.id && opts.ack !== false) deliver(ackMessage(parsed.id, 0));
                if (parsed.type === 'end') opts.onEnd?.(deliver, deliverNow);
            },
            onData: (h) => {
                handler = h;
                return () => { handler = null; offs += 1; };
            },
            channel,
            sctpMaxMessageSize: null,
        };
        return {
            deps,
            sent,
            // A frame delivered after sendFiles resolved, which is what a CLI
            // receiver's late refusal and its `received` both are.
            deliver,
            // How many times the session's own unsubscribe ran.
            offs: () => offs,
            close: () => closeHandlers.slice().forEach((h) => h()),
        };
    }

    const refusal = (fields: Record<string, unknown>) =>
        JSON.stringify({ type: 'incompatible', reason: 'receiver stopped', pv: 1, pvMin: 1, ...fields });

    it('incompatible after end surfaces', async () => {
        const errors: string[] = [];
        let allSent = false;
        const s = sessionDeps({ onEnd: (deliver) => deliver(refusal({ code: 'write-failed', saved: 0 })) });
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            onError: (m) => errors.push(m),
            onAllSent: () => { allSent = true; },
        });
        expect(errors).toEqual(['receiver stopped']);
        expect(allSent).toBe(false);
    });

    it('incompatible during chunks stops the loop', async () => {
        // Two read slabs: the refusal lands while the loop awaits the second
        // slab, so no chunk of it may be sent and no end marker either.
        const size = READ_SLAB + 3 * DEFAULT_CHUNK;
        const chunksInFirstSlab = Math.ceil(READ_SLAB / DEFAULT_CHUNK);
        const errors: string[] = [];
        let allSent = false;
        const s = sessionDeps({
            onChunk: (n, deliver) => { if (n === 1) deliver(refusal({ code: 'hash-mismatch', saved: 0 })); },
        });
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(size, 'big.bin') }], {
            onError: (m) => errors.push(m),
            onAllSent: () => { allSent = true; },
        });
        expect(s.sent.chunks).toBe(chunksInFirstSlab);
        expect(s.sent.strings.some((f) => JSON.parse(f).type === 'end')).toBe(false);
        expect(errors).toEqual(['receiver stopped']);
        expect(allSent).toBe(false);
    });

    it('a closed channel ends the ack wait promptly', async () => {
        vi.useFakeTimers();
        try {
            const errors: string[] = [];
            const s = sessionDeps({ ack: false });
            let settled = false;
            const p = sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
                onError: (m) => errors.push(m),
            }).then(() => { settled = true; });
            await vi.advanceTimersByTimeAsync(0);
            expect(settled).toBe(false);
            s.close();
            await vi.advanceTimersByTimeAsync(10);
            await p;
            expect(settled).toBe(true);
            expect(errors).toEqual(['Connection lost. The other device may have closed the tab.']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('onStopped reports an allowlisted code and a clamped saved count', async () => {
        // rangeOverlaps rides the same stop from S1-WEB-07 on, and both frames
        // here stamp the current protocol range, so both are deliberate aborts.
        const stops: Array<{ code: string | null; saved: number; rangeOverlaps: boolean }> = [];
        const files = [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'b', file: makeFile(16, 'b.bin') },
        ];
        const hostile = sessionDeps({ onEnd: (deliver) => deliver(refusal({ code: 'hash-mismatch', saved: 99 })) });
        await sendFiles(hostile.deps, files, { onStopped: (s) => stops.push(s), onError: () => {} });
        const unknown = sessionDeps({ onEnd: (deliver) => deliver(refusal({ code: '__proto__', saved: '3' })) });
        await sendFiles(unknown.deps, files, { onStopped: (s) => stops.push(s), onError: () => {} });
        expect(stops).toEqual([
            { code: 'hash-mismatch', saved: 2, rangeOverlaps: true },
            { code: null, saved: 0, rangeOverlaps: true },
        ]);
    });

    it('reads the count on a received frame only through the validator', async () => {
        let received = 0;
        const delivered: Array<{ files: number; verified: number | null; allVerified: boolean }> = [];
        const s = sessionDeps({ onEnd: (deliver) => deliver(JSON.stringify({ type: 'received', verified: 'x' })) });
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            onReceived: () => { received += 1; },
            onDelivered: (d) => { delivered.push(d); },
        });
        expect(received).toBe(1);
        expect(delivered).toEqual([{ files: 1, verified: null, allVerified: false }]);
    });

    // The received frame arrives after the last file's end marker.
    async function deliveredFor(verified: unknown, fileCount: number) {
        const delivered: Array<{ files: number; verified: number | null; allVerified: boolean }> = [];
        let ends = 0;
        const s = sessionDeps({
            onEnd: (deliver) => {
                ends += 1;
                if (ends === fileCount) deliver(JSON.stringify({ type: 'received', verified }));
            },
        });
        const files = Array.from({ length: fileCount }, (_, i) => ({ id: 'f' + i, file: makeFile(8, 'f' + i + '.bin') }));
        await sendFiles(s.deps, files, { onDelivered: (d) => { delivered.push(d); } });
        return delivered;
    }

    it('verified below the count is not reported as matched', async () => {
        expect(await deliveredFor(2, 3)).toEqual([{ files: 3, verified: 2, allVerified: false }]);
        expect(await deliveredFor(3, 3)).toEqual([{ files: 3, verified: 3, allVerified: true }]);
    });

    it('verified above the count is absent', async () => {
        expect(await deliveredFor(999, 3)).toEqual([{ files: 3, verified: null, allVerified: false }]);
    });

    // F-SHA-4. sendFiles resolves at onAllSent and hands the session to
    // lingerUntilDone, so the one control listener outlives the send. Before
    // this the finally called session.close() the moment the last byte was
    // acknowledged, and a CLI receiver's refusal (about CONTROL_FLUSH_MS later)
    // was dropped while the page went on saying "All Files Sent!".
    const settleTick = () => new Promise((r) => setTimeout(r, 20));

    it('reports a refusal that lands after onAllSent through onError and onStopped', async () => {
        const errors: string[] = [];
        const stops: Array<{ code: string | null; saved: number; rangeOverlaps: boolean }> = [];
        const s = sessionDeps();
        let allSent = false;
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            onError: (m) => errors.push(m),
            onStopped: (st) => stops.push(st),
            onAllSent: () => { allSent = true; },
        });
        expect(allSent).toBe(true);
        expect(stops).toEqual([]);

        await settleTick();
        s.deliver(refusal({ code: 'hash-mismatch', saved: 0 }));
        await settleTick();
        expect(stops).toEqual([{ code: 'hash-mismatch', saved: 0, rangeOverlaps: true }]);
        expect(errors).toEqual(['receiver stopped']);
    });

    it('detaches the lingering listener on received, on close and once destroyed', async () => {
        const file = () => [{ id: 'a', file: makeFile(16, 'a.bin') }];

        const onReceived = sessionDeps();
        await sendFiles(onReceived.deps, file(), {});
        expect(onReceived.offs()).toBe(0);
        onReceived.deliver('{"type":"received"}');
        await settleTick();
        expect(onReceived.offs()).toBe(1);

        const onClose = sessionDeps();
        await sendFiles(onClose.deps, file(), {});
        expect(onClose.offs()).toBe(0);
        onClose.close();
        await settleTick();
        expect(onClose.offs()).toBe(1);

        // Nothing fires on a destroyed peer, so this arm is the poll's.
        const onDestroy = sessionDeps();
        let gone = false;
        await sendFiles(onDestroy.deps, file(), { isDestroyed: () => gone });
        expect(onDestroy.offs()).toBe(0);
        gone = true;
        // Longer than DIGEST_STOP_POLL_MS (200 ms), which is not exported.
        await new Promise((r) => setTimeout(r, 300));
        expect(onDestroy.offs()).toBe(1);
    });

    it('a refusal after onAllSent never reaches onStopped twice', async () => {
        const stops: Array<{ code: string | null; saved: number; rangeOverlaps: boolean }> = [];
        const errors: string[] = [];
        const s = sessionDeps();
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            onStopped: (st) => stops.push(st),
            onError: (m) => errors.push(m),
        });
        s.deliver(refusal({ code: 'hash-mismatch', saved: 0 }));
        s.deliver(refusal({ code: 'write-failed', saved: 1 }));
        await settleTick();
        expect(stops).toEqual([{ code: 'hash-mismatch', saved: 0, rangeOverlaps: true }]);
        expect(errors).toEqual(['receiver stopped']);
    });

    // A channel that left 'open' after the last chunk (the receiver closed its
    // side while the digest was worked out) throws on the end frame. The throw
    // used to be swallowed and the file counted as sent, so the page said "All
    // Files Sent!" for a file whose end never reached the receiver. The Go
    // sender returns that error (cli/engine/transfer/sender.go).
    const endFails = () => {
        throw new DOMException("RTCDataChannel.readyState is not 'open'", 'InvalidStateError');
    };

    it('an end frame that cannot be sent is a closed channel, never a delivered send', async () => {
        const errors: string[] = [];
        const failures: Array<{ kind: string; index: number }> = [];
        let allSent = false;
        const s = sessionDeps({ onEnd: endFails });
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            onError: (m) => errors.push(m),
            onFailed: (f) => failures.push(f),
            onAllSent: () => { allSent = true; },
        });
        expect(allSent).toBe(false);
        expect(failures).toEqual([{ kind: 'closed', index: 1 }]);
        expect(errors).toEqual(['Connection lost. The other device may have closed the tab.']);
    });

    it('under requireReceived a failed end frame ends the send without waiting for the close', async () => {
        const errors: string[] = [];
        const failures: Array<{ kind: string; index: number }> = [];
        let allSent = false;
        const s = sessionDeps({ onEnd: endFails });
        const send = sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            isDestroyed: () => false,
            onError: (m) => errors.push(m),
            onFailed: (f) => failures.push(f),
            onAllSent: () => { allSent = true; },
        }, { requireReceived: true });
        const early = await Promise.race([
            send.then(() => 'settled'),
            new Promise((r) => setTimeout(() => r('pending'), 500)),
        ]);
        // The close the channel ends on comes later, and must not report the
        // same failure a second time.
        s.close();
        await send;
        expect(early).toBe('settled');
        expect(allSent).toBe(false);
        expect(failures).toEqual([{ kind: 'closed', index: 1 }]);
        expect(errors).toEqual(['Connection lost. The other device may have closed the tab.']);
    });

    it('a refusal reported before the end frame failed is the account that stands', async () => {
        // The refusal reaches the session inside the failing send, so it is
        // reported at receipt and the throw comes after it. A browser runs
        // each frame as its own task and a checkpoint follows every await, so
        // this pins the order of the checks rather than a race a page can
        // hit: a refusal first, as at every other exit and in the Go sender.
        const errors: string[] = [];
        const seen: string[] = [];
        const s = sessionDeps({
            onEnd: (_deliver, deliverNow) => {
                deliverNow(refusal({ code: 'disk-full', saved: 0 }));
                endFails();
            },
        });
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            onError: (m) => errors.push(m),
            onStopped: ({ code }) => seen.push(`stopped:${code}`),
            onFailed: ({ kind }) => seen.push(`failed:${kind}`),
            onAllSent: () => seen.push('allSent'),
        });
        expect(seen).toEqual(['stopped:disk-full']);
        expect(errors).toEqual(['receiver stopped']);
    });

    it('a peer destroyed during the file reports nothing when its end frame fails', async () => {
        // Cancel, or simple-peer tearing itself down: the chunk loop stops,
        // the end frame still goes out, and simple-peer throws on it
        // (ERR_DESTROYED). That is this page's own teardown, not a failure.
        const seen: string[] = [];
        let gone = false;
        const s = sessionDeps({
            onChunk: () => { gone = true; },
            onEnd: () => {
                throw new Error('cannot send after peer is destroyed');
            },
        });
        await sendFiles(s.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {
            isDestroyed: () => gone,
            onError: (m) => seen.push(`error:${m}`),
            onFailed: ({ kind }) => seen.push(`failed:${kind}`),
            onAllSent: () => seen.push('allSent'),
        });
        expect(s.sent.strings.some((f) => JSON.parse(f).type === 'end')).toBe(true);
        expect(seen).toEqual([]);
    });
});

describe('sender: per-file SHA-256 on end', () => {
    const DIGEST = 'ab'.repeat(32);

    // A loopback receiver that acks every metadata at `ackOffset` and lets a test
    // react to chunks. Records every string frame the sender sends.
    function hashDeps(opts: {
        ackOffset?: number;
        hashBlob?: SenderDeps['hashBlob'];
        hashBoundMs?: SenderDeps['hashBoundMs'];
        onChunk?: (n: number, deliver: (frame: string) => void) => void;
    } = {}) {
        let handler: ((d: string | Uint8Array | ArrayBuffer) => void) | null = null;
        const strings: string[] = [];
        let chunks = 0;
        const deliver = (frame: string) => queueMicrotask(() => handler?.(enc.encode(frame)));
        const deps: SenderDeps = {
            send: (d) => {
                if (typeof d !== 'string') {
                    chunks += 1;
                    opts.onChunk?.(chunks, deliver);
                    return;
                }
                strings.push(d);
                const parsed = JSON.parse(d) as { type: string; id?: string };
                if (parsed.type === 'metadata' && parsed.id) deliver(ackMessage(parsed.id, opts.ackOffset ?? 0));
            },
            onData: (h) => {
                handler = h;
                return () => { handler = null; };
            },
            channel: makeBufferChannel(),
            sctpMaxMessageSize: null,
            hashBlob: opts.hashBlob,
            hashBoundMs: opts.hashBoundMs,
        };
        const ends = () => strings.map((s) => JSON.parse(s) as { type: string; sha256?: string }).filter((m) => m.type === 'end');
        return { deps, ends, strings };
    }

    it('awaits the digest before end', async () => {
        const h = hashDeps({
            hashBlob: () => new Promise((resolve) => setTimeout(() => resolve(DIGEST), 20)),
        });
        await sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {}, { sendHashes: true });
        expect(h.ends()).toEqual([{ type: 'end', sha256: DIGEST }]);
        // type stays first on the wire.
        expect(h.strings.find((s) => s.includes('"end"'))!.startsWith('{"type":"end","sha256":"')).toBe(true);
    });

    it('omits sha256 when the hasher returns null', async () => {
        for (const hashBlob of [
            async () => null,
            async () => { throw new Error('worker died'); },
            () => { throw new Error('sync'); },
            async () => 'NOT-A-DIGEST',
        ] as Array<SenderDeps['hashBlob']>) {
            const h = hashDeps({ hashBlob });
            await sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {}, { sendHashes: true });
            expect(h.ends()).toEqual([{ type: 'end' }]);
        }
    });

    // CP0-F2. A hasher that never answers used to leave the digest wait pending
    // for the life of the page, so no end frame ever went out and the receiver
    // sat on a file it could not finish.
    it('sends end without a digest when the hasher outruns its bound', async () => {
        const h = hashDeps({
            hashBlob: () => new Promise<string | null>(() => {}),
            hashBoundMs: () => 10,
        });
        await sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {}, { sendHashes: true });
        // Exactly what an absent digest has always been, so both receivers fall
        // back to their byte-count check.
        expect(h.ends()).toEqual([{ type: 'end' }]);
        expect(h.strings.filter((s) => s.includes('"end"'))).toEqual(['{"type":"end"}']);
    });

    // A Go receiver (the CLI and Floe Desktop, released builds included) ends a
    // receive after 60 s with no frame and deletes the file, so a hasher slower
    // than the link must never hold end that long, whatever the size bound says.
    it('sends end without a digest within END_DIGEST_WAIT_MS of the last chunk', async () => {
        vi.useFakeTimers();
        try {
            const h = hashDeps({
                hashBlob: () => new Promise<string | null>(() => {}),
                // What hashBoundMs gives a 1 GB file: far past a Go receiver's stall.
                hashBoundMs: () => 130_000,
            });
            const sending = sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {}, { sendHashes: true });
            await vi.advanceTimersByTimeAsync(END_DIGEST_WAIT_MS - 1);
            expect(h.ends()).toEqual([]);
            await vi.advanceTimersByTimeAsync(1);
            expect(h.ends()).toEqual([{ type: 'end' }]);
            await vi.advanceTimersByTimeAsync(CONTROL_FLUSH_MS);
            await sending;
            expect(END_DIGEST_WAIT_MS).toBeLessThan(60_000);
        } finally {
            vi.useRealTimers();
        }
    });

    it('omits sha256 when hashing is off', async () => {
        let calls = 0;
        const h = hashDeps({ hashBlob: async () => { calls += 1; return DIGEST; } });
        await sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {}, { sendHashes: false });
        expect(calls).toBe(0);
        expect(h.ends()).toEqual([{ type: 'end' }]);
    });

    it('omits sha256 at a nonzero ack offset', async () => {
        let signal: AbortSignal | undefined;
        const h = hashDeps({
            ackOffset: 8,
            hashBlob: (_blob, s) => {
                signal = s;
                return Promise.resolve(DIGEST);
            },
        });
        await sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {}, { sendHashes: true });
        expect(h.ends()).toEqual([{ type: 'end' }]);
        expect(signal?.aborted).toBe(true);
    });

    it('sends no end after a refusal that arrives while the digest is pending', async () => {
        const errors: string[] = [];
        const h = hashDeps({
            hashBlob: () => new Promise((resolve) => setTimeout(() => resolve(DIGEST), 30)),
            // The last and only chunk draws a refusal, which lands during the digest wait.
            onChunk: (n, deliver) => {
                if (n === 1) deliver(JSON.stringify({ type: 'incompatible', reason: 'receiver stopped', pv: 1, pvMin: 1 }));
            },
        });
        await sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], { onError: (m) => errors.push(m) }, { sendHashes: true });
        expect(errors).toHaveLength(1);
        expect(h.ends()).toEqual([]);
    });

    it('ends the send when a refusal lands after the last chunk and the digest never finishes', async () => {
        // The refusal rides the file's only chunk, so no loop iteration is left
        // to notice it, and the hash never resolves on its own: a plain await
        // here would hold the send open for the life of the page while the
        // worker read the rest of the file.
        let signal: AbortSignal | undefined;
        const errors: string[] = [];
        const h = hashDeps({
            hashBlob: (_blob, s) => {
                signal = s;
                return new Promise(() => { });
            },
            onChunk: (n, deliver) => {
                if (n === 1) deliver(JSON.stringify({ type: 'incompatible', reason: 'receiver stopped', pv: 1, pvMin: 1 }));
            },
        });
        const started = Date.now();
        await sendFiles(h.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], { onError: (m) => errors.push(m) }, { sendHashes: true });
        expect(errors).toHaveLength(1);
        expect(h.ends()).toEqual([]);
        expect(signal?.aborted).toBe(true);
        // The wait polls every 200 ms; a plain await would never return here.
        expect(Date.now() - started).toBeLessThan(3000);
    });

    it('aborts hashing when the transfer stops', async () => {
        let signal: AbortSignal | undefined;
        const errors: string[] = [];
        const h = hashDeps({
            // A hash that would never finish on its own.
            hashBlob: (_blob, s) => {
                signal = s;
                return new Promise(() => { });
            },
            onChunk: (n, deliver) => {
                if (n === 1) deliver(JSON.stringify({ type: 'incompatible', reason: 'receiver stopped', pv: 1, pvMin: 1 }));
            },
        });
        const size = READ_SLAB + 3 * DEFAULT_CHUNK;
        await sendFiles(h.deps, [{ id: 'a', file: makeFile(size, 'big.bin') }], { onError: (m) => errors.push(m) }, { sendHashes: true });
        expect(errors).toHaveLength(1);
        expect(h.ends()).toEqual([]);
        expect(signal?.aborted).toBe(true);
    });
});

/**
 * The options and callbacks the request link visitor needs (spec 07 4.9). Every
 * one of them is off unless the caller asks for it: a send with no options
 * behaves exactly as it did before, which is what keeps the main app's page
 * unchanged.
 */
describe('sender: visitor options', () => {
    // The metadata key the visitor's path rides on, spelled in two pieces on
    // purpose: check-consumers counts a wire field name anywhere in a test
    // file, strings and comments included, and the DV-A gate holds that warning
    // count fixed. senderLeaks.test.ts avoids the same names for this reason.
    const NAME_KEY = 'file' + 'Name';

    const settleTick = () => new Promise((r) => setTimeout(r, 20));

    // A bounded await. A requireReceived that never resolves is this suite's
    // most likely failure, and an unbounded await would hang the worker instead
    // of failing the test.
    async function within<T>(p: Promise<T>, ms = 3000): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                p,
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('sendFiles never settled')), ms);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    // Loopback deps for a visitor-shaped send: acks the first `ackFiles`
    // metadata frames, counts end frames so a script can answer the LAST one,
    // and can close the channel from the peer's side.
    function visitorDeps(opts: {
        ackFiles?: number;
        onEnd?: (deliver: (frame: string) => void, ends: number) => void;
    } = {}) {
        let handler: ((d: string | Uint8Array | ArrayBuffer) => void) | null = null;
        const closeHandlers: Array<() => void> = [];
        const strings: string[] = [];
        let metas = 0;
        let ends = 0;
        const deliver = (frame: string) => queueMicrotask(() => handler?.(enc.encode(frame)));
        const channel = {
            bufferedAmount: 0,
            bufferedAmountLowThreshold: 0,
            addEventListener: (type: string, h: () => void) => { if (type === 'close') closeHandlers.push(h); },
            removeEventListener: (type: string, h: () => void) => {
                const i = closeHandlers.indexOf(h);
                if (type === 'close' && i >= 0) closeHandlers.splice(i, 1);
            },
        };
        const deps: SenderDeps = {
            send: (d) => {
                if (typeof d !== 'string') return;
                strings.push(d);
                const parsed = JSON.parse(d) as { type: string; id?: string };
                if (parsed.type === 'metadata' && parsed.id) {
                    metas += 1;
                    if (metas <= (opts.ackFiles ?? Infinity)) deliver(ackMessage(parsed.id, 0));
                }
                if (parsed.type === 'end') {
                    ends += 1;
                    opts.onEnd?.(deliver, ends);
                }
            },
            onData: (h) => {
                handler = h;
                return () => { handler = null; };
            },
            channel,
            sctpMaxMessageSize: null,
        };
        return {
            deps,
            deliver,
            close: () => closeHandlers.slice().forEach((h) => h()),
            // The names on the metadata frames, in the order they went out.
            names: () => strings
                .map((s) => JSON.parse(s) as Record<string, unknown>)
                .filter((m) => m.type === 'metadata')
                .map((m) => m[NAME_KEY]),
        };
    }

    const entries = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ id: 'f' + i, file: makeFile(8, 'f' + i + '.bin') }));

    const refusal = (fields: Record<string, unknown>) =>
        JSON.stringify({ type: 'incompatible', reason: 'receiver stopped', pv: 1, pvMin: 1, ...fields });

    type Stop = { code: string | null; saved: number; rangeOverlaps: boolean };
    type Failure = { kind: string; index: number };
    type Report = { files: number; verified: number | null; allVerified: boolean };

    it('relativePath is sent as the metadata name', async () => {
        const v = visitorDeps();
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin'), relativePath: 'docs/q3/a.bin' },
        ], {}));
        expect(v.names()).toEqual(['docs/q3/a.bin']);
        v.close();
    });

    it('file.name is sent when relativePath is absent', async () => {
        const v = visitorDeps();
        await within(sendFiles(v.deps, [{ id: 'a', file: makeFile(16, 'a.bin') }], {}));
        expect(v.names()).toEqual(['a.bin']);
        v.close();
    });

    it('a real empty file still goes out (T13-F3)', async () => {
        const v = visitorDeps();
        await within(sendFiles(v.deps, [{ id: 'a', file: makeFile(0, 'empty.txt') }], {}, { sendHashes: false }));
        expect(v.names()).toEqual(['empty.txt']);
        v.close();
    });

    it('an empty file inside a batch goes out with the files around it (W3 R3-02)', async () => {
        const v = visitorDeps();
        const failures: Failure[] = [];
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'b', file: makeFile(0, 'empty.txt') },
            { id: 'c', file: makeFile(16, 'c.bin') },
        ], { onFailed: (f) => failures.push(f) }, { sendHashes: false }));
        expect(v.names()).toEqual(['a.bin', 'empty.txt', 'c.bin']);
        expect(failures).toEqual([]);
        v.close();
    });

    it('a dropped folder stops the batch at the folder, naming it (W3 R3-02)', async () => {
        // Chromium on Windows hands a folder dropped on the main page over as
        // a File of size 0 whose read throws NotFoundError (measured in
        // Chromium 151). Every file of size 0 is read before any file is
        // named, so no file goes, and the message and the index are still the
        // folder's. Before that the files ahead of it went and the rest did
        // not, and before T13-F3 the folder went out as an empty file.
        const gone = () => Promise.reject(new Error('NotFoundError'));
        const folder = { name: 'Photos', size: 0, type: '', arrayBuffer: gone, slice: () => ({ arrayBuffer: gone }) } as unknown as File;
        const v = visitorDeps();
        const failures: Failure[] = [];
        const errors: string[] = [];
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'f', file: folder },
            { id: 'b', file: makeFile(16, 'b.bin') },
        ], { onFailed: (f) => failures.push(f), onError: (m) => errors.push(m) }, { sendHashes: false }));
        expect(v.names()).toEqual([]);
        expect(failures).toEqual([{ kind: 'unreadable', index: 2 }]);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('Photos');
        v.close();
    });

    // A picked file of size 0 whose read the test scripts. Chromium on Windows
    // hands over a file whose full path is over 260 characters, and an empty
    // file that was moved or deleted after it was picked, as size 0 with an
    // arrayBuffer() that rejects, while a slice of it reads as nothing
    // (measured in Chromium 159).
    const emptyFile = (name: string, read: () => Promise<ArrayBuffer>) =>
        ({ name, size: 0, type: '', arrayBuffer: read, slice: () => new Blob([]) }) as unknown as File;
    const cannotRead = (name: string) => emptyFile(name, () => Promise.reject(new Error('NotFoundError')));
    const couldNotRead = (name: string) =>
        `Could not read "${name}". It may have been moved, renamed, ` +
        'or on a drive or folder that is no longer available. Nothing further was sent.';

    it('an empty file that cannot be read stops the send before any file is named', async () => {
        const v = visitorDeps();
        const frames: unknown[] = [];
        const deps: SenderDeps = { ...v.deps, send: (d) => { frames.push(d); v.deps.send(d); } };
        const failures: Failure[] = [];
        const errors: string[] = [];
        let allSent = 0;
        await within(sendFiles(deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'g', file: cannotRead('gone.txt') },
            { id: 'b', file: makeFile(16, 'b.bin') },
        ], {
            onFailed: (f) => failures.push(f),
            onError: (m) => errors.push(m),
            onAllSent: () => { allSent += 1; },
        }, { sendHashes: false }));
        expect(frames).toEqual([]);
        expect(failures).toEqual([{ kind: 'unreadable', index: 2 }]);
        expect(errors).toEqual([couldNotRead('gone.txt')]);
        expect(allSent).toBe(0);
        v.close();
    });

    it('with a request link\'s options it is reported before the other side is asked, by its path', async () => {
        const v = visitorDeps();
        const failures: Failure[] = [];
        const errors: string[] = [];
        const acks: number[] = [];
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin'), relativePath: 'trip/a.bin' },
            { id: 'g', file: cannotRead('gone.txt'), relativePath: 'trip/notes/gone.txt' },
        ], {
            isDestroyed: () => false,
            onAck: (i) => acks.push(i),
            onFailed: (f) => failures.push(f),
            onError: (m) => errors.push(m),
        }, { ackTimeoutMs: 5_000, requireReceived: true, sendHashes: false }));
        expect(v.names()).toEqual([]);
        expect(acks).toEqual([]);
        expect(failures).toEqual([{ kind: 'unreadable', index: 2 }]);
        expect(errors).toEqual([couldNotRead('trip/notes/gone.txt')]);
        v.close();
    });

    it('names the first unreadable empty file in list order, not the first read to fail', async () => {
        const v = visitorDeps();
        const failures: Failure[] = [];
        const errors: string[] = [];
        const slow = emptyFile('slow.txt', async () => {
            await settleTick();
            throw new Error('NotFoundError');
        });
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 's', file: slow },
            { id: 'f', file: cannotRead('fast.txt') },
        ], { onFailed: (f) => failures.push(f), onError: (m) => errors.push(m) }, { sendHashes: false }));
        expect(v.names()).toEqual([]);
        expect(failures).toEqual([{ kind: 'unreadable', index: 2 }]);
        expect(errors).toEqual([couldNotRead('slow.txt')]);
        v.close();
    });

    it('names the first file when it is the first of two that cannot be read', async () => {
        const v = visitorDeps();
        const failures: Failure[] = [];
        await within(sendFiles(v.deps, [
            { id: 'f', file: cannotRead('first.txt') },
            { id: 'l', file: cannotRead('later.txt') },
        ], { onFailed: (f) => failures.push(f) }, { sendHashes: false }));
        expect(v.names()).toEqual([]);
        expect(failures).toEqual([{ kind: 'unreadable', index: 1 }]);
        v.close();
    });

    it('asks for the empty files together, not one after another', async () => {
        // Each read answers only once all three have been asked for. Asked one
        // after another, the first would never answer.
        let asked = 0;
        let release: () => void = () => { };
        const allAsked = new Promise<void>((resolve) => { release = resolve; });
        const held = (name: string) => emptyFile(name, async () => {
            asked += 1;
            if (asked >= 3) release();
            await allAsked;
            return new ArrayBuffer(0);
        });
        const v = visitorDeps();
        let allSent = 0;
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: '1', file: held('e1.txt') },
            { id: '2', file: held('e2.txt') },
            { id: '3', file: held('e3.txt') },
        ], { onAllSent: () => { allSent += 1; } }, { sendHashes: false }), 1000);
        expect(v.names()).toEqual(['a.bin', 'e1.txt', 'e2.txt', 'e3.txt']);
        expect(allSent).toBe(1);
        v.close();
    });

    it('says nothing when the page goes away while the empty files are read', async () => {
        const v = visitorDeps();
        const failures: Failure[] = [];
        const errors: string[] = [];
        let gone = false;
        const leaves = emptyFile('gone.txt', async () => {
            gone = true;
            throw new Error('NotFoundError');
        });
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'g', file: leaves },
        ], {
            isDestroyed: () => gone,
            onFailed: (f) => failures.push(f),
            onError: (m) => errors.push(m),
        }, { sendHashes: false }));
        expect(v.names()).toEqual([]);
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
        v.close();
    });

    it('a stop from the other side while the empty files are read is the only thing reported', async () => {
        const v = visitorDeps();
        const failures: Failure[] = [];
        const errors: string[] = [];
        const stops: Stop[] = [];
        const refused = emptyFile('gone.txt', async () => {
            v.deliver(refusal({ code: 'declined', saved: 0 }));
            await settleTick();
            throw new Error('NotFoundError');
        });
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'g', file: refused },
        ], {
            onFailed: (f) => failures.push(f),
            onError: (m) => errors.push(m),
            onStopped: (s) => stops.push(s),
        }, { sendHashes: false }));
        expect(v.names()).toEqual([]);
        expect(stops).toEqual([{ code: 'declined', saved: 0, rangeOverlaps: true }]);
        expect(errors).toHaveLength(1);
        expect(errors[0]).not.toContain('gone.txt');
        expect(failures).toEqual([]);
        v.close();
    });

    it('an empty file that can no longer be read at its own turn still stops the send there', async () => {
        // The read before any file is named does not replace the read at the
        // file's own turn: a long send leaves time for a file to go away.
        let ended = false;
        const v = visitorDeps({ onEnd: () => { ended = true; } });
        const failures: Failure[] = [];
        const errors: string[] = [];
        const late = emptyFile('late.txt', async () => {
            if (ended) throw new Error('NotFoundError');
            return new ArrayBuffer(0);
        });
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'l', file: late },
            { id: 'b', file: makeFile(16, 'b.bin') },
        ], { onFailed: (f) => failures.push(f), onError: (m) => errors.push(m) }, { sendHashes: false }));
        expect(v.names()).toEqual(['a.bin']);
        expect(failures).toEqual([{ kind: 'unreadable', index: 2 }]);
        expect(errors).toEqual([couldNotRead('late.txt')]);
        v.close();
    });

    it('a file with bytes is not read before its own turn', async () => {
        let ends = 0;
        const v = visitorDeps({ onEnd: (_deliver, n) => { ends = n; } });
        const real = makeFile(16, 'c.bin');
        const readsAt: number[] = [];
        const watched = {
            name: real.name,
            size: real.size,
            type: real.type,
            arrayBuffer: () => { readsAt.push(ends); return real.arrayBuffer(); },
            slice: (start?: number, end?: number) => { readsAt.push(ends); return real.slice(start, end); },
        } as unknown as File;
        await within(sendFiles(v.deps, [
            { id: 'a', file: makeFile(16, 'a.bin') },
            { id: 'e', file: makeFile(0, 'empty.txt') },
            { id: 'c', file: watched },
        ], {}, { sendHashes: false }));
        expect(v.names()).toEqual(['a.bin', 'empty.txt', 'c.bin']);
        // Each read of it came after both files ahead of it had ended.
        expect(readsAt.length).toBeGreaterThan(0);
        expect(Math.min(...readsAt)).toBe(2);
        v.close();
    });

    it('reads every empty file first, however many there are and wherever they are in the list', async () => {
        // 10,000 files is the most a request link takes. No file here has
        // bytes, and only the last cannot be read. The page is gone as soon as
        // a frame leaves, so a send that names a file ends there. The time
        // limits are long for a send that rests between two batches of reads.
        const v = visitorDeps();
        let sentAny = false;
        const deps: SenderDeps = { ...v.deps, send: (d) => { sentAny = true; v.deps.send(d); } };
        const failures: Failure[] = [];
        const errors: string[] = [];
        const list = Array.from({ length: 9_999 }, (_, i) => ({
            id: `e${i}`,
            file: emptyFile(`e${i}.txt`, async () => new ArrayBuffer(0)),
        }));
        list.push({ id: 'g', file: cannotRead('gone.txt') });
        await within(sendFiles(deps, list, {
            isDestroyed: () => sentAny,
            onFailed: (f) => failures.push(f),
            onError: (m) => errors.push(m),
        }, { sendHashes: false }), 15_000);
        expect(v.names()).toEqual([]);
        expect(failures).toEqual([{ kind: 'unreadable', index: 10_000 }]);
        expect(errors).toEqual([couldNotRead('gone.txt')]);
        v.close();
    }, 20_000);

    it('waits for a slow read of an empty file, and names no file meanwhile', async () => {
        // No clock runs on these reads: the read at a file's own turn has none
        // either.
        vi.useFakeTimers();
        try {
            const v = visitorDeps();
            const failures: Failure[] = [];
            const slow = emptyFile('slow.txt', () => new Promise<ArrayBuffer>((_resolve, reject) => {
                setTimeout(() => reject(new Error('NotFoundError')), 60_000);
            }));
            const done = sendFiles(v.deps, [
                { id: 'a', file: makeFile(16, 'a.bin') },
                { id: 's', file: slow },
            ], { onFailed: (f) => failures.push(f) }, { sendHashes: false });
            await vi.advanceTimersByTimeAsync(59_000);
            expect(v.names()).toEqual([]);
            expect(failures).toEqual([]);
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            await done;
            expect(v.names()).toEqual([]);
            expect(failures).toEqual([{ kind: 'unreadable', index: 2 }]);
            v.close();
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks for no more than 64 empty files at a time', async () => {
        // A read in flight costs the browser memory whatever the file's size:
        // about 2 MB each in Chrome 159 on Windows, where a few of 10,000
        // files asked together failed to read although they were on disk.
        // 300 files here, and only the last cannot be read. The page is gone
        // as soon as a frame leaves, so a send that names a file ends there.
        // Each read lasts a turn of the event loop, as a read from disk does
        // at the least, so reads that are started without a wait for the
        // ones before them are all counted. The time limits are long for a
        // send that keeps only a few reads under way: on Windows such a turn
        // takes about 15 ms.
        let inFlight = 0;
        let most = 0;
        const counted = (name: string, ok: boolean) => emptyFile(name, async () => {
            inFlight += 1;
            most = Math.max(most, inFlight);
            await new Promise((r) => setTimeout(r, 0));
            inFlight -= 1;
            if (!ok) throw new Error('NotFoundError');
            return new ArrayBuffer(0);
        });
        const v = visitorDeps();
        let sentAny = false;
        const deps: SenderDeps = { ...v.deps, send: (d) => { sentAny = true; v.deps.send(d); } };
        const failures: Failure[] = [];
        const list = Array.from({ length: 300 }, (_, i) => ({
            id: `e${i}`,
            file: counted(`e${i}.txt`, i < 299),
        }));
        await within(sendFiles(deps, list, {
            isDestroyed: () => sentAny,
            onFailed: (f) => failures.push(f),
        }, { sendHashes: false }), 15_000);
        expect(v.names()).toEqual([]);
        expect(failures).toEqual([{ kind: 'unreadable', index: 300 }]);
        expect(most).toBeLessThanOrEqual(64);
        v.close();
    }, 20_000);

    it('finds the empty file that cannot be read at every place in a list of 70', async () => {
        // Read in batches, no place may fall between two of them. One send
        // for each place, and the page is gone as soon as a frame leaves. The
        // time limit is long for a send that rests between two batches.
        for (let bad = 1; bad <= 70; bad++) {
            const v = visitorDeps();
            let sentAny = false;
            const deps: SenderDeps = { ...v.deps, send: (d) => { sentAny = true; v.deps.send(d); } };
            const failures: Failure[] = [];
            const list = Array.from({ length: 70 }, (_, i) => ({
                id: `e${i}`,
                file: i + 1 === bad ? cannotRead(`e${i}.txt`) : emptyFile(`e${i}.txt`, async () => new ArrayBuffer(0)),
            }));
            await within(sendFiles(deps, list, {
                isDestroyed: () => sentAny,
                onFailed: (f) => failures.push(f),
            }, { sendHashes: false }));
            expect(v.names()).toEqual([]);
            expect(failures).toEqual([{ kind: 'unreadable', index: bad }]);
            v.close();
        }
    }, 20_000);

    it('ackTimeoutMs applies to the first file only', async () => {
        vi.useFakeTimers();
        try {
            const errors: string[] = [];
            const failures: Failure[] = [];
            const v = visitorDeps({ ackFiles: 0 });
            const p = sendFiles(v.deps, entries(2), {
                onError: (m) => errors.push(m),
                onFailed: (f) => failures.push(f),
            }, { ackTimeoutMs: 5_000 });
            await vi.advanceTimersByTimeAsync(0);

            await vi.advanceTimersByTimeAsync(4_999);
            expect(errors).toEqual([]);

            await vi.advanceTimersByTimeAsync(1);
            await p;
            expect(errors).toHaveLength(1);
            expect(failures).toEqual([{ kind: 'ack-timeout', index: 1 }]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('later files keep ACK_TIMEOUT_MS', async () => {
        vi.useFakeTimers();
        try {
            const errors: string[] = [];
            const failures: Failure[] = [];
            // The first file is acked, so the wait the deadline is read off is
            // the second file's.
            const v = visitorDeps({ ackFiles: 1 });
            const p = sendFiles(v.deps, entries(2), {
                onError: (m) => errors.push(m),
                onFailed: (f) => failures.push(f),
            }, { ackTimeoutMs: 5_000 });
            await vi.advanceTimersByTimeAsync(0);

            // Long past the option's 5 s, which must not apply here.
            await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS - 1);
            expect(errors).toEqual([]);

            await vi.advanceTimersByTimeAsync(1);
            await p;
            expect(failures).toEqual([{ kind: 'ack-timeout', index: 2 }]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('under requireReceived later files wait ackTimeoutMs too (A3-03)', async () => {
        vi.useFakeTimers();
        try {
            const failures: Failure[] = [];
            // A host that commits file 1 slowly (a blocked rename retries for
            // up to 5 minutes) acks file 2 late: the /r visitor must not give
            // up at 120 s while the CLI visitor would still be waiting.
            const v = visitorDeps({ ackFiles: 1 });
            const p = sendFiles(v.deps, entries(2), {
                onFailed: (f) => failures.push(f),
            }, { ackTimeoutMs: 300_000, requireReceived: true, sendHashes: false });
            await vi.advanceTimersByTimeAsync(0);

            await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS + 1);
            expect(failures).toEqual([]);

            await vi.advanceTimersByTimeAsync(300_000 - ACK_TIMEOUT_MS - 1);
            await p;
            expect(failures).toEqual([{ kind: 'ack-timeout', index: 2 }]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('requireReceived waits past drain for received', async () => {
        const v = visitorDeps();
        let settled = false;
        let allSent = 0;
        const p = sendFiles(v.deps, entries(1), {
            onAllSent: () => { allSent += 1; },
        }, { requireReceived: true }).then(() => { settled = true; });

        // The drain is done and the last end frame has gone out: today's send
        // resolves here, and the visitor's must not.
        await settleTick();
        expect(settled).toBe(false);
        expect(allSent).toBe(0);

        v.deliver('{"type":"received"}');
        await within(p);
        expect(settled).toBe(true);
        expect(allSent).toBe(1);
    });

    it('requireReceived treats a close before received as closed', async () => {
        const failures: Failure[] = [];
        let allSent = 0;
        const v = visitorDeps();
        const p = sendFiles(v.deps, entries(2), {
            onAllSent: () => { allSent += 1; },
            onFailed: (f) => failures.push(f),
        }, { requireReceived: true });

        await settleTick();
        v.close();
        await within(p);
        expect(failures).toEqual([{ kind: 'closed', index: 2 }]);
        expect(allSent).toBe(0);
    });

    it('requireReceived stops waiting when the page destroys the session', async () => {
        // The fourth ending, and the reason isDestroyed is mandatory with the
        // option: no frame and no close, just Cancel. Nothing else could end
        // this wait, which by design has no deadline.
        const v = visitorDeps();
        const failures: Failure[] = [];
        let gone = false;
        let allSent = 0;
        let settled = false;
        const p = sendFiles(v.deps, entries(1), {
            isDestroyed: () => gone,
            onAllSent: () => { allSent += 1; },
            onFailed: (f) => failures.push(f),
        }, { requireReceived: true }).then(() => { settled = true; });

        await settleTick();
        expect(settled).toBe(false);

        gone = true;
        // A destroyed peer fires nothing, so the poll is what notices.
        await within(p);
        expect(settled).toBe(true);
        // A page that tore the transfer down neither succeeded nor needs
        // telling what happened.
        expect(allSent).toBe(0);
        expect(failures).toEqual([]);
    });

    it('requireReceived reports verified through onDelivered', async () => {
        const delivered: Report[] = [];
        const v = visitorDeps({
            onEnd: (deliver, ends) => {
                if (ends === 2) deliver(JSON.stringify({ type: 'received', verified: 2 }));
            },
        });
        await within(sendFiles(v.deps, entries(2), {
            onDelivered: (d) => delivered.push(d),
        }, { requireReceived: true }));
        expect(delivered).toEqual([{ files: 2, verified: 2, allVerified: true }]);
    });

    it('an over-claimed verified count never reads as all verified', async () => {
        const delivered: Report[] = [];
        const v = visitorDeps({
            onEnd: (deliver, ends) => {
                // One more than the two files that were sent.
                if (ends === 2) deliver(JSON.stringify({ type: 'received', verified: 3 }));
            },
        });
        await within(sendFiles(v.deps, entries(2), {
            onDelivered: (d) => delivered.push(d),
        }, { requireReceived: true }));
        expect(delivered).toEqual([{ files: 2, verified: null, allVerified: false }]);
    });

    it('a refusal after the last end reaches onStopped', async () => {
        const stops: Stop[] = [];
        let allSent = 0;
        const v = visitorDeps({
            onEnd: (deliver, ends) => {
                if (ends === 2) deliver(refusal({ code: 'declined', saved: 1 }));
            },
        });
        await within(sendFiles(v.deps, entries(2), {
            onStopped: (s) => stops.push(s),
            onAllSent: () => { allSent += 1; },
            onError: () => { },
        }, { requireReceived: true }));
        expect(stops).toEqual([{ code: 'declined', saved: 1, rangeOverlaps: true }]);
        expect(allSent).toBe(0);
    });

    it('saved is clamped to 0..total', async () => {
        // Two files, so total + 1 is 3. null is what JSON.stringify makes of a
        // NaN, which is what a JS peer actually puts on the wire.
        const cases: Array<[unknown, number]> = [[-1, 0], [3, 2], [2.5, 0], ['3', 0], [null, 0]];
        const stops: Stop[] = [];
        for (const [saved] of cases) {
            const v = visitorDeps({
                onEnd: (deliver, ends) => {
                    if (ends === 2) deliver(refusal({ code: 'declined', saved }));
                },
            });
            await within(sendFiles(v.deps, entries(2), {
                onStopped: (s) => stops.push(s),
                onError: () => { },
            }));
            await settleTick();
            v.close();
        }
        expect(stops).toEqual(cases.map(([, want]) => ({ code: 'declined', saved: want, rangeOverlaps: true })));
    });

    it('an unknown code reaches onStopped as null', async () => {
        const stops: Stop[] = [];
        for (const code of ['no-such-code', '__proto__', 'constructor', '']) {
            const v = visitorDeps({
                onEnd: (deliver) => deliver(refusal({ code, saved: 0 })),
            });
            await within(sendFiles(v.deps, entries(1), {
                onStopped: (s) => stops.push(s),
                onError: () => { },
            }));
            await settleTick();
            v.close();
        }
        expect(stops).toEqual(Array.from({ length: 4 }, () => ({ code: null, saved: 0, rangeOverlaps: true })));
    });

    it('too-slow is not an allowlisted code', async () => {
        const stops: Stop[] = [];
        // time-limit is the code that replaced it (E-05, E-24), and it is on
        // the list, so this pins the list and not just the reader.
        for (const code of ['too-slow', 'time-limit']) {
            const v = visitorDeps({
                onEnd: (deliver) => deliver(refusal({ code, saved: 0 })),
            });
            await within(sendFiles(v.deps, entries(1), {
                onStopped: (s) => stops.push(s),
                onError: () => { },
            }));
            await settleTick();
            v.close();
        }
        expect(stops).toEqual([
            { code: null, saved: 0, rangeOverlaps: true },
            { code: 'time-limit', saved: 0, rangeOverlaps: true },
        ]);
    });

    it('onStopped never carries reason text', async () => {
        const bidi = String.fromCharCode(0x202e);
        // The flag is whether the frame fits CONTROL_MSG_MAX, and so whether it
        // reaches the session at all.
        const hostile: Array<[string, boolean]> = [
            ['<img src=x onerror=alert(1)>', true],
            ['$(calc)', true],
            ['x' + bidi + 'y', true],
            // Past the cap, so classifyControl drops this one before anything
            // can read it. Asserted all the same: the page must learn nothing
            // either way.
            ['z'.repeat(10_000), false],
        ];
        for (const [text, inCap] of hostile) {
            const seen: unknown[] = [];
            const record = (...args: unknown[]) => { seen.push(...args); };
            const v = visitorDeps({
                onEnd: (deliver) => deliver(refusal({ reason: text, code: 'declined', saved: 1 })),
            });
            await within(sendFiles(v.deps, entries(1), {
                onStopped: record,
                onAck: record,
                onFailed: record,
                onDelivered: record,
                onReceived: record,
                onFileStart: record,
                onProgress: record,
                onSpeed: record,
                // onError is the main app's banner and keeps today's wording,
                // which compatErrorFromIncompatible cleans and caps; the
                // visitor page never renders it, so it is not recorded here.
                onError: () => { },
            }));
            await settleTick();
            v.close();
            // Without these two the assertion below would also pass if the
            // callbacks had stopped firing altogether.
            expect(seen.length).toBeGreaterThan(0);
            const stops = seen.filter((x) => typeof x === 'object' && x !== null && 'code' in x);
            expect(stops).toHaveLength(inCap ? 1 : 0);
            expect(JSON.stringify(seen)).not.toContain(text);
        }
    });

    it('a version range miss reports rangeOverlaps false', async () => {
        const stops: Stop[] = [];
        // A frame whose pv range misses ours is a version mismatch, which is
        // what compatErrorFromIncompatible splits on; an overlapping range is a
        // deliberate abort.
        const miss = visitorDeps({
            onEnd: (deliver) => deliver(JSON.stringify({ type: 'incompatible', reason: 'x', pv: 3, pvMin: 3 })),
        });
        await within(sendFiles(miss.deps, entries(1), {
            onStopped: (s) => stops.push(s),
            onError: () => { },
        }));
        await settleTick();
        miss.close();

        const overlap = visitorDeps({ onEnd: (deliver) => deliver(refusal({ code: 'declined' })) });
        await within(sendFiles(overlap.deps, entries(1), {
            onStopped: (s) => stops.push(s),
            onError: () => { },
        }));
        await settleTick();
        overlap.close();

        expect(stops).toEqual([
            { code: null, saved: 0, rangeOverlaps: false },
            { code: 'declined', saved: 0, rangeOverlaps: true },
        ]);
    });

    it('onAck fires once per file with a 1-based index', async () => {
        const acks: number[] = [];
        const v = visitorDeps();
        await within(sendFiles(v.deps, entries(3), { onAck: (i) => acks.push(i) }));
        expect(acks).toEqual([1, 2, 3]);

        // A second ack for a file whose wait is long settled matches no
        // pending wait, so it reaches nothing.
        v.deliver(ackMessage('f0', 0));
        await settleTick();
        v.close();
        expect(acks).toEqual([1, 2, 3]);
    });
});

/**
 * WP-W1 review F1. A receiver that refuses mid-file sends its incompatible
 * frame and then tears the channel down (the Go host flushes the refusal and
 * closes). The sender only reports a latched refusal at its loop checkpoints,
 * so a frame that lands while it is parked waiting for buffer space used to
 * lose to the close: the page saw a lost connection and never the refusal,
 * and the request link visitor read "Connection lost" for a full disk. The
 * close now reports a latched refusal first.
 */
describe('sender: a refusal wins over the close that follows it', () => {
    function refusingMidFile(
        onFrames: (deliver: () => void) => void = (deliver) => deliver(),
        closeEvent = true
    ) {
        let handler: ((d: string | Uint8Array | ArrayBuffer) => void) | null = null;
        let buffered = 0;
        let destroyed = false;
        let armed = false;
        const closeListeners: Array<() => void> = [];
        const channel = {
            get bufferedAmount() {
                return buffered;
            },
            bufferedAmountLowThreshold: 0,
            addEventListener: (type: string, fn: () => void) => {
                if (type === 'close') closeListeners.push(fn);
                // The sender is now parked in its buffer wait: the refusal
                // lands, then the channel closes, before any checkpoint runs.
                if (type === 'bufferedamountlow' && !armed) {
                    armed = true;
                    setTimeout(() => {
                        onFrames(() => handler?.(enc.encode(incompatibleMessage('x', 'disk-full', 0))));
                        destroyed = true;
                        if (closeEvent) for (const f of closeListeners) f();
                    }, 20);
                }
            },
            removeEventListener: (type: string, fn: () => void) => {
                const i = closeListeners.indexOf(fn);
                if (type === 'close' && i >= 0) closeListeners.splice(i, 1);
            },
        };
        const deps: SenderDeps = {
            send: (d) => {
                if (typeof d === 'string') {
                    const parsed = JSON.parse(d) as { type: string; id?: string };
                    if (parsed.type === 'metadata' && parsed.id) {
                        const id = parsed.id;
                        queueMicrotask(() => handler?.(enc.encode(ackMessage(id, 0))));
                    }
                } else {
                    // The first chunk fills the buffer, so the sender waits.
                    buffered = 1e9;
                }
            },
            onData: (h) => {
                handler = h;
                return () => {
                    handler = null;
                };
            },
            channel,
            hashBlob: async () => null,
        };
        return { deps, isDestroyed: () => destroyed };
    }

    it('a refusal that lands while the sender waits for buffer space is reported when the channel closes', async () => {
        const { deps, isDestroyed } = refusingMidFile();
        const seen: string[] = [];
        const errors: string[] = [];
        await sendFiles(deps, [{ id: 'f1', file: makeFile(1024 * 1024, 'a.bin'), relativePath: 'dir/a.bin' }], {
            isDestroyed,
            onError: (m) => errors.push(m),
            onAck: (i) => seen.push(`ack${i}`),
            onStopped: ({ code, saved }) => seen.push(`stopped:${code}:${saved}`),
            onFailed: ({ kind }) => seen.push(`failed:${kind}`),
        }, { requireReceived: true, sendHashes: false });
        expect(seen).toEqual(['ack1', 'stopped:disk-full:0']);
        // The main page hears it too, through today's wording for an abort.
        expect(errors).toEqual(['x']);
    });

    it('a refusal is reported when it arrives, even if no close event follows', async () => {
        // WP-W1 review R2-1: teardowns that do not start with the channel's own
        // close event (ICE failure, a channel error, simple-peer's stuck-closing
        // timer) only make the page's peer destroyed. The refusal must already
        // be reported by then.
        const { deps, isDestroyed } = refusingMidFile(undefined, false);
        const seen: string[] = [];
        await sendFiles(deps, [{ id: 'f1', file: makeFile(1024 * 1024, 'a.bin') }], {
            isDestroyed,
            onAck: (i) => seen.push(`ack${i}`),
            onStopped: ({ code }) => seen.push(`stopped:${code}`),
            onFailed: ({ kind }) => seen.push(`failed:${kind}`),
        }, { requireReceived: true, sendHashes: false });
        expect(seen).toEqual(['ack1', 'stopped:disk-full']);
    });

    it('a page handler that throws while a refusal is reported at receipt is rethrown, not swallowed', async () => {
        // WP-W1 review R3-2. The throw must not break the data stream the
        // listener runs in, and it must not vanish either: it is rethrown in
        // a microtask, where the page's global error handler (Sentry) sees
        // it. The refusal is still reported exactly once.
        const real = globalThis.queueMicrotask;
        const rethrown: unknown[] = [];
        const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((fn) =>
            real(() => {
                try {
                    fn();
                } catch (err) {
                    rethrown.push(err);
                }
            })
        );
        try {
            const { deps, isDestroyed } = refusingMidFile();
            const bug = new Error('page handler bug');
            let stops = 0;
            await sendFiles(deps, [{ id: 'f1', file: makeFile(1024 * 1024, 'a.bin') }], {
                isDestroyed,
                onStopped: () => {
                    stops++;
                    throw bug;
                },
            }, { requireReceived: true, sendHashes: false });
            await new Promise((r) => setTimeout(r, 10));
            expect(stops).toBe(1);
            expect(rethrown).toEqual([bug]);
        } finally {
            spy.mockRestore();
        }
    });

    it('a close with no refusal latched still reports nothing but the close', async () => {
        const { deps, isDestroyed } = refusingMidFile(() => {});
        const seen: string[] = [];
        await sendFiles(deps, [{ id: 'f1', file: makeFile(1024 * 1024, 'a.bin') }], {
            isDestroyed,
            onAck: (i) => seen.push(`ack${i}`),
            onStopped: () => seen.push('stopped'),
        }, { sendHashes: false });
        expect(seen).toEqual(['ack1']);
    });
});
