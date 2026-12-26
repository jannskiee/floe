// Tests for lib/desktop.mjs with no Floe and no window: the pure pieces
// (identity mapping, editDesktopJson, launch plans per mode, status and pill
// classification, tasklist parsing), the desktop.json guard with temp files
// (byte-identical restore, the mismatch SafetyError, the foreign-process
// refusal with an injected lister, never creating the file), the save-dir
// restore logic and the sender/receiver flows against a scripted driver.
//
// Run: node --test .claude/skills/<skill>/scripts/lib/desktop.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFence } from './fence.mjs';
import { started } from './proc.mjs';
import { headDesktopCommands } from './release.mjs';
import { PhaseError, SafetyError, sleep } from './surfaces.mjs';
import {
    AUMID,
    COMPLETION_PILL_READY,
    DesktopConfigGuard,
    DesktopLeg,
    EXE_NAME,
    holdsProbeSentinel,
    PROBE_SENTINEL_URL,
    FAST_SAMPLE_MS,
    FAST_SAMPLE_WINDOW_MS,
    LAUNCH_MODES,
    PROBE_NAMES,
    PlaywrightDriver,
    PreconditionError,
    RE,
    READY_AFTER_DECISIVE_MS,
    SAMPLE_MS,
    SHELL_MENU_KEY,
    SHELL_MENU_PS,
    STRINGS,
    ShellMenuGuard,
    USER_AWAY_IDLE_S,
    UiaDriver,
    WAILSDEV_URL,
    WINDOWS_APPS,
    activeGuards,
    activeLegs,
    aggregateProbes,
    buildHead,
    classifyStatus,
    createLeg,
    defaultConfigPath,
    editDesktopJson,
    identityVersion,
    isRoomLink,
    listDesktopProcesses,
    openReceiveCode,
    parseTag,
    parseTasklist,
    pillVerdict,
    planLaunch,
    probe,
    readShellMenu,
    receiverTarget,
    redirectedAppData,
    resolveMode,
    restoreConfig,
    sameText,
    seedRedirectedConfig,
    sendButtonName,
    sha256,
    shutdown,
    statsProofFor,
    tagForIdentity,
    versionForIdentity,
    withDesktopConfig,
    writeShellMenu,
    xpathLiteral,
} from './desktop.mjs';
import { ownerStateFor } from './ownerstate.mjs';
import { WINDOWS_ONLY } from './tests/windows-only.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'desktop-test-'));
const INTERRUPT_CHILD = fileURLToPath(
    new URL('./tests/fake-desktop-interrupt.mjs', import.meta.url)
);

test('identity mapping round-trips pack.ps1 (tag <-> identity)', () => {
    assert.equal(identityVersion('desktop-v0.2.8'), '1.2.8.0');
    assert.equal(identityVersion('desktop-v1.0.0'), '2.0.0.0');
    assert.equal(identityVersion('v0.2.8'), null);
    assert.equal(tagForIdentity('1.2.8.0'), 'desktop-v0.2.8');
    assert.equal(tagForIdentity('1.2.5.0'), 'desktop-v0.2.5');
    assert.equal(tagForIdentity('0.2.8.0'), null);
    assert.equal(tagForIdentity('1.2.8.1'), null);
    assert.equal(tagForIdentity('junk'), null);
    assert.equal(versionForIdentity('1.2.8.0'), '0.2.8');
    assert.deepEqual(parseTag('desktop-v0.10.3'), {
        tag: 'desktop-v0.10.3',
        version: '0.10.3',
        major: 0,
        minor: 10,
        patch: 3,
    });
    for (const t of ['desktop-v0.2.8', 'desktop-v3.4.5'])
        assert.equal(tagForIdentity(identityVersion(t)), t);
});

test('editDesktopJson keeps the record and forces the six keys', () => {
    const original = Buffer.from(
        '{"server":"","web":"","hideIP":false,"reportStats":true,"noUpdateCheck":false,"migrated":true}\n'
    );
    const out = editDesktopJson(original, {
        server: 'http://localhost:3001',
        web: 'http://localhost:3000',
        hideIP: true,
    });
    assert.ok(out.endsWith('\n'));
    assert.deepEqual(JSON.parse(out), {
        server: 'http://localhost:3001',
        web: 'http://localhost:3000',
        hideIP: true,
        reportStats: false,
        noUpdateCheck: true,
        noToasts: true,
        migrated: true,
    });
    const extra = editDesktopJson('{"future":1,"reportStats":true}', {});
    assert.deepEqual(JSON.parse(extra), {
        future: 1,
        server: '',
        web: '',
        hideIP: false,
        reportStats: false,
        noUpdateCheck: true,
        noToasts: true,
        migrated: true,
    });
    assert.deepEqual(
        JSON.parse(editDesktopJson('', { hideIP: 1 })).hideIP,
        true
    );
    assert.deepEqual(JSON.parse(editDesktopJson(null, {})).migrated, true);
    assert.throws(() => editDesktopJson('{not json', {}));
});

// G6: the app toasts on a finished or failed transfer and on a request drop
// (App.notify in desktop/app.go, off when desktop.json holds noToasts:true).
// An audit cell is nobody's news, and a toast on the owner's screen during a
// run is the one visible thing the audit would otherwise add.
test('editDesktopJson turns toasts off whatever the record says, keeps the sound choice, and statsProofFor reports it', () => {
    const owner = editDesktopJson('{"noToasts":false,"silentToasts":true}', {});
    assert.equal(
        JSON.parse(owner).noToasts,
        true,
        "the owner's own choice is overridden for the run"
    );
    assert.equal(
        JSON.parse(owner).silentToasts,
        true,
        'and the sound choice is left as it was'
    );
    assert.equal(JSON.parse(editDesktopJson('', {})).noToasts, true);
    // The key is the one desktop/config.go reads.
    const configGo = readFileSync(
        new URL('../../../../../desktop/config.go', import.meta.url),
        'utf8'
    );
    assert.ok(
        configGo.includes('`json:"noToasts"`'),
        'config.go no longer reads noToasts'
    );
    const dir = tmp();
    try {
        const file = seedRedirectedConfig(path.join(dir, 'appdata'), {});
        const proof = statsProofFor(file);
        assert.equal(
            proof.noToasts,
            true,
            'the launch proof says the toasts were off'
        );
        assert.equal(proof.ok, true);
        // Evidence only: the stats proof is still reportStats and migrated.
        writeFileSync(file, '{"reportStats":false,"migrated":true}');
        const bare = statsProofFor(file);
        assert.equal(
            bare.noToasts,
            null,
            'a record without the key reads null, never true'
        );
        assert.equal(bare.ok, true);
        assert.equal(
            statsProofFor(path.join(dir, 'missing.json')).noToasts,
            null
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('editDesktopJson never writes a requestLinks key (D-160: the app has no such setting), and a legacy one in the record is left exactly as it was', () => {
    assert.equal('requestLinks' in JSON.parse(editDesktopJson('', { requestLinks: true })), false);
    assert.equal(JSON.parse(editDesktopJson('{"requestLinks":false}', { requestLinks: true })).requestLinks, false);
    assert.equal(JSON.parse(editDesktopJson('{"server":"x"}', {})).requestLinks, undefined);
});

test('sendButtonName, receiverTarget, pillVerdict, classifyStatus, sameText', () => {
    assert.equal(sendButtonName(0), 'Send');
    assert.equal(sendButtonName(1), 'Send 1 item');
    assert.equal(sendButtonName(3), 'Send 3 items');
    assert.equal(
        receiverTarget({ input: 'code', code: 'a-b-c', link: 'L' }),
        'a-b-c'
    );
    assert.equal(
        receiverTarget({ input: 'link', code: 'a-b-c', link: 'L' }),
        'L'
    );
    assert.equal(receiverTarget({ input: 'link', code: 'a-b-c' }), 'a-b-c');
    assert.equal(receiverTarget({ target: 'T', code: 'x' }), 'T');
    assert.equal(receiverTarget({}), null);
    assert.equal(pillVerdict('DIRECT'), 'direct');
    assert.equal(pillVerdict('Relay'), 'relay');
    assert.equal(pillVerdict('ACTIVE'), 'unknown');
    assert.equal(pillVerdict('READY'), 'unknown');
    assert.equal(pillVerdict(null), 'unknown');
    assert.equal(classifyStatus(STRINGS.connecting).kind, 'connecting');
    assert.equal(
        classifyStatus('CONNECTING... KEEP THIS WINDOW OPEN.').kind,
        'connecting'
    );
    assert.equal(classifyStatus(STRINGS.enterCode).kind, 'enter-code');
    assert.equal(classifyStatus(STRINGS.canceled).kind, 'canceled');
    assert.equal(
        classifyStatus(
            'Error: transfer blocked: relay connections are capped at 2 GB (selected 3.0 GB)'
        ).kind,
        'refusal'
    );
    assert.equal(
        classifyStatus(
            'Error: That code was not recognized. Check it for typos, or ask the sender for a new one.'
        ).kind,
        'error'
    );
    assert.equal(classifyStatus('Waiting for the receiver...').kind, 'other');
    assert.ok(sameText('RECEIVE', 'Receive'));
    assert.ok(!sameText('Receive', 'Received'));
});

test('RE table matches the rendered-case names UIA reports', () => {
    for (const t of ['READY', 'Ready', 'ACTIVE', 'DIRECT', 'Relay'])
        assert.ok(RE.pill.test(t), t);
    assert.ok(!RE.pill.test('Ready for a transfer'));
    assert.ok(RE.sendButton.test('Send 3 items'));
    assert.ok(RE.sendButton.test('SEND 1 ITEM'));
    assert.ok(!RE.sendButton.test('Send'));
    assert.ok(!RE.sendButton.test('Send text'));
    assert.ok(RE.sent.test('Sent 1 item'));
    assert.equal(
        RE.savedTo.exec('Saved to C:\\Users\\alice\\Downloads')[1],
        'C:\\Users\\alice\\Downloads'
    );
    assert.ok(RE.incoming.test('Incoming: report.pdf · 30.0 MB'));
    assert.ok(RE.code.test('olive-tiger-castle'));
    assert.ok(RE.code.test('one-two-three-four'));
    assert.ok(!RE.code.test('CODE OR LINK'));
    assert.ok(!RE.code.test('SEND'));
    assert.ok(RE.link.test('https://floe.one/#room=0b1c'));
    assert.ok(RE.link.test('https://floe.one/?s=a#k=AbC_dEf-GhIjKlMnOpQrSw&room=0b1c'), 'B11: a keyed share link');
    assert.ok(!RE.link.test('https://floe.one/#k=AbC_dEf-GhIjKlMnOpQrSw'), 'a link cut after its key has no room');
    assert.ok(
        RE.busyFooter.test(
            'KEEP THIS WINDOW OPEN. CLOSING IT CANCELS THE TRANSFER.'
        )
    );
    assert.ok(RE.status.test('Error: anything'));
    assert.ok(
        RE.progress.test(
            '[1/3] a.bin - 42%  (4.2 MB / 10.0 MB), 5.0 MB/s, ETA 1s'
        )
    );
    assert.ok(RE.progress.test('a.bin - 100%  (10.0 MB / 10.0 MB)'));
    // A build later than desktop-v1.1.9 (#1207): the numbers have a line of
    // their own, and the name and the percent are other nodes.
    for (const numbers of [
        '0 B / 10.0 MB',
        '4.2 MB / 10.0 MB, 5.0 MB/s, ETA 1s',
        '1023.9 KB / 1.5 GB, 512.0 KB/s, ETA 2h 46m',
        '10.0 MB / 10.0 MB',
        '10.0 MB / 10.0 MB, 5.0 MB/s',
        '512 B / 1.0 TB',
    ])
        assert.ok(RE.progress.test(numbers), numbers);
    for (const other of [
        '42%',
        '[1/3] a.bin',
        '[1/3] a.bin 42 %',
        'a.bin42%',
        'Incoming: report.pdf · 30.0 MB',
        '30.0 MB',
        '1.2 GB of 2.5 GB',
        'RECEIVED 12 FILES, 38.0 GB',
        '4.2 MB / 10.0 MB.zip',
        '5.0 MB/s',
    ])
        assert.ok(!RE.progress.test(other), other);
});

test('parseTasklist and listDesktopProcesses with an injected lister', async () => {
    const csv =
        '"floe-desktop.exe","1234","Console","1","120,000 K"\r\n"floe.exe","99","Console","1","1 K"\r\n';
    assert.deepEqual(parseTasklist(csv), [
        { image: 'floe-desktop.exe', pid: 1234 },
        { image: 'floe.exe', pid: 99 },
    ]);
    assert.deepEqual(
        parseTasklist(
            'INFO: No tasks are running which match the specified criteria.'
        ),
        []
    );
    const rows = await listDesktopProcesses(async () => parseTasklist(csv));
    assert.deepEqual(rows, [{ image: EXE_NAME, pid: 1234 }]);
});

test('resolveMode and planLaunch per mode', WINDOWS_ONLY, () => {
    assert.deepEqual(LAUNCH_MODES, ['store', 'portable', 'head', 'wailsdev']);
    assert.equal(
        resolveMode({ build: { kind: 'shipped', launch: 'store' } }),
        'store'
    );
    assert.equal(resolveMode({ build: { kind: 'head' } }), 'head');
    assert.equal(resolveMode({ build: { kind: 'shipped' } }), 'portable');
    assert.equal(resolveMode({}), 'portable');
    const env = {
        APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
        PATH: 'p',
        PION_LOG_TRACE: 'all',
        pion_log_debug: 'x',
    };

    const store = planLaunch({ mode: 'store', env });
    assert.equal(store.command, 'explorer.exe');
    assert.deepEqual(store.args, [`shell:AppsFolder\\${AUMID}`]);
    assert.equal(store.env, null);
    assert.equal(
        store.configPath,
        'C:\\Users\\u\\AppData\\Roaming\\floe\\desktop.json'
    );
    assert.equal(store.filesStaged, false);

    const storeExe = `${WINDOWS_APPS}JanCarloParedes.FloeDesktop_1.2.8.0_x64__r1y5w9chaxnzc\\floe-desktop.exe`;
    const storeFiles = planLaunch({
        mode: 'store',
        env,
        storeExe,
        files: ['C:\\fx\\a.bin', "C:\\fx\\it's.bin"],
    });
    assert.equal(storeFiles.command, storeExe);
    assert.deepEqual(storeFiles.args, ['C:\\fx\\a.bin', "C:\\fx\\it's.bin"]);
    assert.equal(storeFiles.env, null);
    assert.equal(storeFiles.cwd, path.dirname(storeExe));
    assert.equal(storeFiles.filesStaged, true);
    assert.equal(storeFiles.identity, 'inferred-packaged');
    assert.equal(store.identity, 'aumid');
    assert.throws(
        () => planLaunch({ mode: 'store', env, files: ['C:\\fx\\a.bin'] }),
        PhaseError
    );
    assert.throws(
        () =>
            planLaunch({
                mode: 'store',
                env,
                files: ['C:\\fx\\a.bin'],
                storeExe: 'C:\\elsewhere\\floe-desktop.exe',
            }),
        PhaseError
    );

    for (const mode of ['portable', 'head']) {
        const plan = planLaunch({
            mode,
            exe: 'C:\\bin\\floe-desktop.exe',
            files: ['C:\\fx\\a.bin'],
            scratch: 'C:\\scratch',
            env,
        });
        assert.equal(plan.command, 'C:\\bin\\floe-desktop.exe');
        assert.deepEqual(plan.args, ['C:\\fx\\a.bin']);
        assert.equal(plan.cwd, 'C:\\bin');
        assert.equal(plan.appData, redirectedAppData('C:\\scratch'));
        assert.equal(plan.env.APPDATA, 'C:\\scratch\\appdata');
        assert.equal(plan.env.FLOE_NO_UPDATE_CHECK, '1');
        assert.equal(plan.env.PATH, 'p');
        assert.equal(plan.env.PION_LOG_TRACE, undefined);
        assert.equal(plan.env.pion_log_debug, undefined);
        assert.equal(
            plan.configPath,
            'C:\\scratch\\appdata\\floe\\desktop.json'
        );
        assert.equal(plan.filesStaged, true);
    }
    const traced = planLaunch({
        mode: 'portable',
        exe: 'C:\\bin\\floe-desktop.exe',
        scratch: 'C:\\scratch',
        env,
        pionTrace: true,
    });
    assert.equal(traced.env.PION_LOG_TRACE, 'ice');
    const dev = planLaunch({ mode: 'wailsdev', env });
    assert.equal(dev.url, 'http://localhost:34115');
    assert.equal(dev.command, null);
    assert.throws(
        () => planLaunch({ mode: 'portable', scratch: 'C:\\s', env }),
        PhaseError
    );
    assert.throws(
        () => planLaunch({ mode: 'portable', exe: 'C:\\x.exe', env }),
        PhaseError
    );
    assert.throws(() => planLaunch({ mode: 'nope', env }), PhaseError);
});

test('seedRedirectedConfig writes the opted-out record and statsProofFor reads it back', () => {
    const dir = tmp();
    try {
        const file = seedRedirectedConfig(path.join(dir, 'appdata'), {
            server: 'http://localhost:3001',
        });
        assert.equal(file, path.join(dir, 'appdata', 'floe', 'desktop.json'));
        const proof = statsProofFor(file);
        assert.equal(proof.kind, 'desktop.json-preflight');
        assert.equal(proof.reportStats, false);
        assert.equal(proof.migrated, true);
        assert.equal(proof.ok, true);
        assert.equal(proof.sha256, sha256(readFileSync(file)));
        assert.equal(statsProofFor(path.join(dir, 'missing.json')).ok, false);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

const NO_PROCS = async () => [];

test('withDesktopConfig restores byte-identical and keeps a backup in the evidence dir', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const original = Buffer.from(
            '{\n  "server": "",\n  "web": "",\n  "hideIP": false,\n  "reportStats": true,\n  "noUpdateCheck": false,\n  "migrated": true\n}\n'
        );
        writeFileSync(cfg, original);
        const evidenceDir = path.join(dir, 'ev');
        let seen = null;
        const r = await withDesktopConfig(
            cfg,
            {
                server: 'http://localhost:3001',
                web: 'http://localhost:3000',
                hideIP: true,
            },
            async (guard) => {
                seen = JSON.parse(readFileSync(cfg, 'utf8'));
                assert.equal(guard.applied, true);
                return 'body-result';
            },
            { evidenceDir, processes: NO_PROCS }
        );
        assert.equal(r.result, 'body-result');
        assert.equal(r.sha256, sha256(original));
        assert.equal(r.state.match, true);
        assert.deepEqual(seen, {
            server: 'http://localhost:3001',
            web: 'http://localhost:3000',
            hideIP: true,
            reportStats: false,
            noUpdateCheck: true,
            noToasts: true,
            migrated: true,
        });
        assert.ok(readFileSync(cfg).equals(original));
        assert.ok(
            readFileSync(path.join(evidenceDir, 'desktop.json.bak')).equals(
                original
            )
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('withDesktopConfig restores even when the body throws, and reports a restore mismatch', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const original = Buffer.from('{"migrated":true}\n');
        writeFileSync(cfg, original);
        await assert.rejects(
            withDesktopConfig(
                cfg,
                {},
                async () => {
                    throw new Error('boom');
                },
                { processes: NO_PROCS }
            ),
            /boom/
        );
        assert.ok(readFileSync(cfg).equals(original));

        // A writer that silently drops the trailing newline on restore.
        const lying = {
            existsSync,
            mkdirSync: () => {},
            readFileSync: (p) => readFileSync(p),
            writeFileSync: (p, data) =>
                writeFileSync(
                    p,
                    Buffer.isBuffer(data)
                        ? data.subarray(0, data.length - 1)
                        : data
                ),
        };
        await assert.rejects(
            withDesktopConfig(cfg, {}, async () => 1, {
                processes: NO_PROCS,
                fsImpl: lying,
            }),
            (err) => {
                assert.ok(err instanceof SafetyError);
                assert.match(err.message, /restore mismatch/);
                assert.equal(err.want, sha256(original));
                assert.notEqual(err.got, err.want);
                return true;
            }
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('the guard refuses a foreign floe-desktop.exe and a missing file, and never creates one', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        writeFileSync(cfg, '{}');
        const busy = async () => [{ image: EXE_NAME, pid: 4321 }];
        await assert.rejects(
            withDesktopConfig(cfg, {}, async () => 1, { processes: busy }),
            (err) => {
                assert.ok(err instanceof PreconditionError);
                assert.equal(err.exitCode, 3);
                assert.deepEqual(err.pids, [4321]);
                return true;
            }
        );
        assert.equal(readFileSync(cfg, 'utf8'), '{}');
        const missing = path.join(dir, 'nope', 'desktop.json');
        await assert.rejects(
            withDesktopConfig(missing, {}, async () => 1, {
                processes: NO_PROCS,
            }),
            (err) =>
                err instanceof PreconditionError &&
                /never creates/.test(err.message)
        );
        assert.equal(existsSync(missing), false);
        await assert.rejects(
            new DesktopConfigGuard({ configPath: null }).apply(),
            PreconditionError
        );
        const g = new DesktopConfigGuard({
            configPath: cfg,
            processes: NO_PROCS,
        });
        assert.equal(g.restore().applied, false);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// S1-REL-03a harness fix 14: the byte restore used to leave the owner's
// desktop.json with the mtime of the restore write, and the Safety line
// still said a bare "yes".
test('withDesktopConfig puts the original mtime back after the byte restore and says so (fix 14)', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const original = Buffer.from('{\n  "migrated": true\n}\n');
        writeFileSync(cfg, original);
        const then = new Date('2026-01-02T03:04:05.000Z');
        utimesSync(cfg, then, then);
        const r = await withDesktopConfig(
            cfg,
            { hideIP: true },
            async () => {
                // The edit is a write, so it moves the mtime like any write.
                assert.notEqual(statSync(cfg).mtimeMs, then.getTime());
                return 1;
            },
            { processes: NO_PROCS }
        );
        assert.ok(readFileSync(cfg).equals(original));
        assert.equal(r.state.match, true);
        assert.equal(r.state.mtimeBefore, then.toISOString());
        assert.equal(r.state.mtimeRestored, true, r.state.mtimeNote);
        assert.ok(
            Math.abs(statSync(cfg).mtimeMs - then.getTime()) < 1,
            `mtime reads ${statSync(cfg).mtime.toISOString()}`
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('an mtime that cannot be put back reads as changed, never as a mismatch, and the bytes still match (fix 14)', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const original = Buffer.from('{"migrated":true}\n');
        const then = new Date('2026-01-02T03:04:05.000Z');
        // A refused utime (EPERM), and a utime that returns without taking
        // (a volume whose mtime granularity drops it): both read changed.
        const refusing = {
            existsSync,
            mkdirSync,
            readFileSync,
            writeFileSync,
            statSync,
            utimesSync: () => {
                const err = new Error('EPERM: operation not permitted, utime');
                err.code = 'EPERM';
                throw err;
            },
        };
        const ignoring = { ...refusing, utimesSync: () => {} };
        for (const fsImpl of [refusing, ignoring]) {
            writeFileSync(cfg, original);
            utimesSync(cfg, then, then);
            const r = await withDesktopConfig(cfg, {}, async () => 1, {
                processes: NO_PROCS,
                fsImpl,
            });
            assert.ok(readFileSync(cfg).equals(original));
            assert.equal(r.state.match, true);
            assert.equal(r.state.mtimeRestored, false);
            assert.match(r.state.mtimeNote, /mtime/);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

/**
 * A scripted driver: a mutable text list plus a log of every call. An entry
 * of state.texts may be an array of leaves (Chromium exposes each DOM text
 * node on its own); those match singly, and joined only when the read asks
 * for join and state.joinSupported is not false. state.pillScript, when
 * set, answers the pill read with the next entry (the last one repeats).
 * Reads are logged in driver.reads, not calls, so call indexes hold.
 */
function scriptedDriver(state) {
    const calls = [];
    const reads = [];
    return {
        calls,
        reads,
        async click(name, opts = {}) {
            calls.push(['click', name, opts]);
            if (state.onClick) state.onClick(name, opts);
            return { via: 'invoke' };
        },
        async toCodeView() {
            calls.push(['to-code-view']);
            return false;
        },
        async setValue(placeholder, value, opts = {}) {
            calls.push(['set-value', placeholder, value, opts]);
            const before = state.values[placeholder] ?? '';
            if (state.rejectSet && state.rejectSet(placeholder))
                return { before, after: before, matchedBy: 'name' };
            state.values[placeholder] = value;
            if (state.onSet) state.onSet(placeholder, value);
            return { before, after: value, matchedBy: 'name' };
        },
        async getValue(placeholder, opts = {}) {
            calls.push(['get-value', placeholder, opts]);
            return {
                value: state.values[placeholder] ?? '',
                matchedBy: 'name',
            };
        },
        async readText(re, opts = {}) {
            reads.push({ re, opts });
            if (state.pillScript && re === RE.pill) {
                const next =
                    state.pillScript.length > 1
                        ? state.pillScript.shift()
                        : state.pillScript[0];
                return [next];
            }
            const type = opts.controlType ?? 'Text';
            const pool =
                type === 'Button'
                    ? state.buttons
                    : type === 'any'
                      ? [...state.texts, ...state.buttons]
                      : state.texts;
            const out = [];
            for (const entry of pool) {
                if (!Array.isArray(entry)) {
                    if (re.test(entry)) out.push(entry);
                    continue;
                }
                // The helper's rule: a run whose joined text matches answers
                // as that one line, else its leaves answer singly.
                const t = entry.join('').replace(/\s+/g, ' ').trim();
                if (opts.join && state.joinSupported !== false && re.test(t))
                    out.push(t);
                else
                    for (const leaf of entry) if (re.test(leaf)) out.push(leaf);
            }
            return out;
        },
        async capture(file) {
            calls.push(['capture', path.basename(file)]);
            return { path: file, w: 1, h: 1 };
        },
        async closeWindow() {
            calls.push(['close']);
            state.closed = true;
            return { posted: true };
        },
        async alive() {
            return !state.closed;
        },
        async show() {
            return { wasIconic: false, iconic: false };
        },
        async waitTree() {
            return { ready: true };
        },
        async foregroundCheck() {
            calls.push(['foreground-check']);
            return {
                foreground: false,
                foregroundHwnd: 0,
                idleSeconds: state.idleSeconds ?? 0,
            };
        },
        async stage(paths, cwd) {
            calls.push(['stage', paths, cwd]);
            if (state.onStage) state.onStage(paths);
            return { target: 1, chars: 1, cbData: 1, activates: true };
        },
        // The wailsdev pieces: GetSettings over the dev bridge and one
        // Settings switch. state.settings is the app's persisted record, so
        // a toggle that claims to have landed has to show up in it.
        async settings() {
            calls.push(['settings']);
            return state.settings ?? null;
        },
        async setToggle(name, value) {
            calls.push(['set-toggle', String(name), value]);
            const before = Boolean(state.settings && state.settings.hideIP);
            if (state.toggleStuck)
                return { before, after: before, changed: false };
            if (state.settings) state.settings.hideIP = value;
            return { before, after: value, changed: before !== value };
        },
    };
}

function legWith(opts, state) {
    const leg = new DesktopLeg({ evidenceDir: null, allowForeground: true, ...opts });
    const driver = scriptedDriver(state);
    leg.launch = async () => {
        leg.driver = driver;
        leg.plan = { mode: leg.mode, configPath: null, appData: null };
        return driver;
    };
    leg.lister = async () => [];
    return { leg, driver };
}

test('receiver flow: tab, remember save dir, set code and dir, click the action button, status oracle', async () => {
    const state = {
        values: { [STRINGS.saveDirPlaceholder]: 'C:\\old\\dir' },
        texts: ['READY', 'Enter a code or link, then click Receive.'],
        buttons: ['SEND', 'RECEIVE', 'Browse', 'Receive'],
    };
    state.onClick = (name, opts) => {
        if (sameText(name, 'Receive') && opts.after === STRINGS.codePlaceholder)
            state.texts = [
                'ACTIVE',
                STRINGS.connecting,
                'KEEP THIS WINDOW OPEN. CLOSING IT CANCELS THE TRANSFER.',
            ];
    };
    const { leg, driver } = legWith(
        {
            role: 'receiver',
            input: 'code',
            code: 'olive-tiger-castle',
            outDir: 'C:\\out\\a1',
            build: { launch: 'portable', path: 'x' },
        },
        state
    );
    await leg.start();
    assert.deepEqual(driver.calls[0], ['click', 'Receive', { index: 0 }]);
    // The Code sub-view before any field is read (openReceiveCode).
    assert.deepEqual(driver.calls[1], ['to-code-view']);
    assert.equal(leg.saveDir.original, 'C:\\old\\dir');
    assert.deepEqual(
        driver.calls
            .find(
                (c) => c[0] === 'set-value' && c[1] === STRINGS.codePlaceholder
            )
            .slice(1, 3),
        [STRINGS.codePlaceholder, 'olive-tiger-castle']
    );
    assert.deepEqual(
        driver.calls.find(
            (c) => c[0] === 'set-value' && c[1] === STRINGS.saveDirPlaceholder
        )[3],
        { scope: 'receive' }
    );
    const action = driver.calls.find((c) => c[0] === 'click' && c[2].after);
    assert.deepEqual(action, [
        'click',
        'Receive',
        { after: STRINGS.codePlaceholder },
    ]);
    assert.ok(leg.marks.joined);
    assert.equal(await leg.link(), 'olive-tiger-castle');

    // Connected once Incoming shows; route from the pill; done on Saved to.
    state.texts = [
        'DIRECT',
        'Incoming: a.bin · 1.0 MB',
        'a.bin - 40%  (0.4 MB / 1.0 MB)',
    ];
    const conn = await leg.awaitConnected(2000);
    assert.match(conn.line, /^Incoming/);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(leg.route().verdict, 'direct');
    state.texts = ['READY', 'Saved to C:\\out\\a1'];
    const done = await leg.awaitDone(3000);
    assert.deepEqual(done.kind, 'transfer');
    assert.equal(done.detail.dir, 'C:\\out\\a1');

    // stop restores the save dir before WM_CLOSE and never clicks Close anyway.
    await leg.stop('test');
    const restore = driver.calls
        .filter(
            (c) => c[0] === 'set-value' && c[1] === STRINGS.saveDirPlaceholder
        )
        .pop();
    assert.equal(restore[2], 'C:\\old\\dir');
    assert.equal(state.values[STRINGS.saveDirPlaceholder], 'C:\\old\\dir');
    assert.equal(leg.saveDir.restored, true);
    assert.ok(
        driver.calls.findIndex((c) => c[0] === 'close') >
            driver.calls.indexOf(restore)
    );
    assert.ok(
        !driver.calls.some(
            (c) => c[0] === 'click' && sameText(c[1], STRINGS.closeAnyway)
        )
    );
    const ev = leg.evidence();
    assert.equal(ev.surface, 'desktop');
    assert.equal(ev.saveDir.original, 'C:\\old\\dir');
    assert.equal(ev.statsProof.kind, 'desktop.json-preflight');
});

test('receiver flow: "Please enter a code or link." is SKIP uia-setvalue, a DOM-only SetValue too', async () => {
    const state = {
        values: {},
        texts: ['READY'],
        buttons: ['RECEIVE', 'Receive'],
    };
    state.onClick = (name, opts) => {
        if (opts.after) state.texts = ['READY', STRINGS.enterCode];
    };
    const { leg } = legWith(
        {
            role: 'receiver',
            input: 'link',
            link: 'https://floe.one/#room=x',
            outDir: 'C:\\out',
        },
        state
    );
    await assert.rejects(
        leg.start(),
        (err) =>
            err instanceof PhaseError &&
            err.verdict === 'SKIP' &&
            err.reason === 'uia-setvalue'
    );
    const dom = {
        values: {},
        texts: ['READY'],
        buttons: ['RECEIVE', 'Receive'],
        rejectSet: (p) => p === STRINGS.codePlaceholder,
    };
    const second = legWith(
        { role: 'receiver', input: 'code', code: 'a-b-c', outDir: 'C:\\out' },
        dom
    );
    await assert.rejects(
        second.leg.start(),
        (err) =>
            err.reason === 'uia-setvalue' && /SetValue left/.test(err.message)
    );
    const { leg: bare } = legWith(
        { role: 'receiver', input: 'code', outDir: 'C:\\out' },
        dom
    );
    await assert.rejects(
        bare.start(),
        (err) =>
            err instanceof PhaseError && /no code or link/.test(err.message)
    );
});

test('sender flow: waits for the staged button, clicks it, reads code and link, refuses to stage while present', async () => {
    const state = {
        values: {},
        texts: ['READY', 'Select or drag files, then click Send.'],
        buttons: ['SEND', 'RECEIVE', 'Send 2 items'],
    };
    const spent = [];
    state.onClick = (name) => {
        if (sameText(name, 'Send 2 items'))
            state.texts = [
                'ACTIVE',
                'CODE OR LINK',
                'olive-tiger-castle',
                'https://floe.one/#room=abc',
                'Waiting for the receiver...',
            ];
    };
    const { leg, driver } = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin', 'C:\\fx\\b.bin'],
            build: { launch: 'portable', path: 'x' },
            ledger: { spend: (k) => spent.push(k) },
        },
        state
    );
    await leg.start();
    assert.deepEqual(
        driver.calls.filter((c) => c[0] === 'click').map((c) => c[1]),
        ['Send 2 items']
    );
    assert.deepEqual(spent, ['turn', 'conn', 'code']);
    assert.equal(await leg.code(), 'olive-tiger-castle');
    assert.equal(await leg.link(), 'https://floe.one/#room=abc');
    state.texts = ['RELAY', STRINGS.peerConnected];
    await leg.awaitConnected(1000);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(leg.route().verdict, 'relay');
    state.texts = ['READY', 'Sent 2 items'];
    assert.equal((await leg.awaitDone(2000)).ok, true);
    await leg.stop('test');
    assert.equal(leg.evidence().statsProof, null);

    // Store mode with argv dropped and the user present: SKIP present, no stage call.
    const store = {
        values: {},
        texts: ['READY'],
        buttons: ['SEND', 'RECEIVE', 'Send'],
    };
    const s = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            build: { launch: 'store' },
            userAway: false,
        },
        store
    );
    s.driver.stage = async () => {
        throw new Error('stage must not be called while present');
    };
    const t0 = Date.now();
    s.leg.budget = () => 300;
    await assert.rejects(
        s.leg.start(),
        (err) => err.verdict === 'SKIP' && err.reason === 'present'
    );
    assert.ok(Date.now() - t0 < 5000);
});

test('--user-away stages only after 120 s of input idle; otherwise SKIP present without a stage call', WINDOWS_ONLY, async () => {
    const mk = (idleSeconds) => {
        const state = {
            values: {},
            texts: ['READY'],
            buttons: ['SEND', 'RECEIVE', 'Send'],
            idleSeconds,
        };
        state.onStage = () => {
            state.buttons = ['SEND', 'RECEIVE', 'Send 1 item'];
        };
        state.onClick = (name) => {
            if (sameText(name, 'Send 1 item'))
                state.texts = [
                    'ACTIVE',
                    'olive-tiger-castle',
                    'https://floe.one/#room=abc',
                    'Waiting for the receiver...',
                ];
        };
        const s = legWith(
            {
                role: 'sender',
                files: ['C:\\fx\\a.bin'],
                build: { launch: 'store' },
                userAway: true,
            },
            state
        );
        s.leg.budget = () => 300;
        return s;
    };
    assert.equal(USER_AWAY_IDLE_S, 120);
    const present = mk(5);
    await assert.rejects(
        present.leg.start(),
        (err) =>
            err instanceof PhaseError &&
            err.verdict === 'SKIP' &&
            err.reason === 'present' &&
            /idle only 5 s/.test(err.message)
    );
    assert.ok(present.driver.calls.some((c) => c[0] === 'foreground-check'));
    assert.ok(
        !present.driver.calls.some((c) => c[0] === 'stage'),
        'no WM_COPYDATA while the user is at the keyboard'
    );
    const away = mk(USER_AWAY_IDLE_S);
    await away.leg.start();
    const stage = away.driver.calls.find((c) => c[0] === 'stage');
    assert.deepEqual(stage, ['stage', ['C:\\fx\\a.bin'], 'C:\\fx']);
    assert.equal(await away.leg.link(), 'https://floe.one/#room=abc');
    assert.ok(away.leg.notes.some((n) => /idle 120 s/.test(n)));
    await away.leg.stop('test');
});

test('wailsdev: a receiver is driven only when GetSettings already shows the audit values', async () => {
    const mk = (settings, role = 'receiver') =>
        new DesktopLeg({
            allowForeground: true,
            role,
            input: 'code',
            code: 'a-b-c',
            outDir: 'C:\\out',
            files: ['a'],
            build: { launch: 'wailsdev' },
            infra: {
                server: 'http://localhost:3001',
                web: 'http://localhost:3000',
            },
            openDriver: async () => ({
                async waitTree() {
                    return { ready: true };
                },
                async settings() {
                    return settings;
                },
            }),
        });
    const refused = async (leg) => {
        await assert.rejects(leg.launch(), (err) => {
            assert.ok(err instanceof PreconditionError);
            assert.equal(err.reason, 'wailsdev-config');
            assert.equal(err.exitCode, 3);
            assert.match(err.message, /refusing to drive/);
            return true;
        });
        activeLegs.delete(leg);
    };
    const server = 'http://localhost:3001';
    await refused(mk({ reportStats: true, migrated: true, server }));
    await refused(mk({ reportStats: false, migrated: false, server }));
    await refused(
        mk({
            reportStats: false,
            migrated: true,
            server: 'https://api.floe.one',
        })
    );
    await refused(mk(null));
    const ok = mk({ reportStats: false, migrated: true, server });
    assert.ok(await ok.launch());
    assert.equal(ok.settingsRead.reportStats, false);
    assert.ok(activeLegs.has(ok), 'a launched leg is shutdown()-managed');
    activeLegs.delete(ok);
    // A sender never reports; only the server under test matters.
    const snd = mk({ reportStats: true, migrated: true, server }, 'sender');
    assert.ok(await snd.launch());
    activeLegs.delete(snd);
    await refused(
        mk(
            {
                reportStats: false,
                migrated: true,
                server: 'https://api.floe.one',
            },
            'sender'
        )
    );
});

test('launch registers the app pid with lib/proc.mjs (spawned and window-found alike)', async () => {
    const dir = tmp();
    const pid = 4242;
    try {
        const client = {
            log() {},
            async findWindow() {
                return {
                    hwnd: 7,
                    pid,
                    exe: 'C:\\x\\floe-desktop.exe',
                    minimized: false,
                };
            },
            async waitTree() {
                return { ready: true };
            },
        };
        const leg = new DesktopLeg({
            allowForeground: true,
            role: 'receiver',
            cellId: 'T-PID',
            input: 'code',
            code: 'a-b-c',
            outDir: path.join(dir, 'out'),
            build: { launch: 'portable', path: 'C:\\bogus\\floe-desktop.exe' },
            scratch: dir,
            uia: client,
            launcher: async () => ({ child: null, pid }),
            lister: NO_PROCS,
            // Keeps this pid test off the real registry.
            shellMenu: new ShellMenuGuard({ platform: 'linux' }),
            infra: { server: 'http://127.0.0.1:9', web: 'http://127.0.0.1:9' },
        });
        started.delete(pid);
        await leg.launch([]);
        const entry = started.get(pid);
        assert.ok(entry, 'the pid is in the registry');
        assert.equal(entry.image, EXE_NAME);
        assert.equal(entry.label, 'T-PID:receiver');
        assert.deepEqual(entry.argv, ['C:\\bogus\\floe-desktop.exe']);
        assert.equal(entry.exited, null);
        assert.ok(activeLegs.has(leg));
        assert.ok(
            existsSync(path.join(dir, 'appdata', 'floe', 'desktop.json')),
            'the redirected config was seeded'
        );
        assert.equal(leg.launchProof.ok, true);
    } finally {
        started.delete(pid);
        for (const l of activeLegs)
            if (l.opts.cellId === 'T-PID') activeLegs.delete(l);
        rmSync(dir, { recursive: true, force: true });
    }
});

// G6: a sender has no stats proof to carry the launch's settings, so the
// toasts line rides on the launch block, which both roles report.
test('a sender leg reports that it launched with toasts off, with no stats proof to hold it', async () => {
    const dir = tmp();
    const pid = 4343;
    try {
        const client = {
            log() {},
            async findWindow() {
                return {
                    hwnd: 8,
                    pid,
                    exe: 'C:\\x\\floe-desktop.exe',
                    minimized: false,
                };
            },
            async waitTree() {
                return { ready: true };
            },
        };
        const leg = new DesktopLeg({
            allowForeground: true,
            role: 'sender',
            cellId: 'T-TOAST',
            files: ['C:\\x\\a.bin'],
            build: { launch: 'portable', path: 'C:\\bogus\\floe-desktop.exe' },
            scratch: dir,
            uia: client,
            launcher: async () => ({ child: null, pid }),
            lister: NO_PROCS,
            shellMenu: new ShellMenuGuard({ platform: 'linux' }),
            infra: { server: 'http://127.0.0.1:9', web: 'http://127.0.0.1:9' },
        });
        assert.equal(leg.evidence().launch, null, 'nothing before the launch');
        started.delete(pid);
        await leg.launch(['C:\\x\\a.bin']);
        const ev = leg.evidence();
        assert.equal(ev.statsProof, null, 'a sender never reports');
        assert.equal(ev.launch.noToasts, true);
        assert.equal(
            JSON.parse(readFileSync(ev.launch.configPath, 'utf8')).noToasts,
            true,
            'the file it launched with says so'
        );
    } finally {
        started.delete(pid);
        for (const l of activeLegs)
            if (l.opts.cellId === 'T-TOAST') activeLegs.delete(l);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('shutdown() stops every active leg and restores every applied guard; the exit hook is armed', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const original = Buffer.from('{"reportStats":true,"migrated":true}\n');
        writeFileSync(cfg, original);
        const g = new DesktopConfigGuard({
            configPath: cfg,
            edit: { server: 'http://127.0.0.1:9' },
            processes: NO_PROCS,
        });
        await g.apply();
        assert.ok(activeGuards.has(g), 'apply() registers the guard');
        assert.notEqual(readFileSync(cfg, 'utf8'), original.toString());
        const state = { values: {}, texts: ['READY'], buttons: [] };
        const { leg, driver } = legWith(
            {
                role: 'receiver',
                input: 'code',
                code: 'a-b-c',
                outDir: 'C:\\out',
                build: { launch: 'store' },
            },
            state
        );
        await leg.launch();
        activeLegs.add(leg);
        const manifest = {
            desktop: {
                backup: null,
                configPath: cfg,
                sha256: sha256(original),
                restored: null,
            },
        };
        const r = await shutdown({ manifest, log: () => {} });
        assert.deepEqual(r, { stopped: 1, restored: 1 });
        assert.ok(readFileSync(cfg).equals(original), 'byte-identical restore');
        assert.ok(!activeGuards.has(g), 'restore() unregisters the guard');
        assert.ok(!activeLegs.has(leg));
        assert.ok(
            driver.calls.some((c) => c[0] === 'close'),
            'WM_CLOSE posted'
        );
        assert.equal(manifest.desktop.restored, true);
        assert.ok(
            process.listeners('exit').length > 0,
            'the process exit hook is installed'
        );
        assert.deepEqual(await shutdown(), { stopped: 0, restored: 0 });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('stop() restores the guard in finally even when the close path throws, writes the manifest, and runs once', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const original = Buffer.from('{"a":1}\n');
        writeFileSync(cfg, original);
        const manifest = { desktop: { backup: null, restored: null } };
        let writes = 0;
        const state = { values: {}, texts: ['READY'], buttons: [] };
        const { leg, driver } = legWith(
            {
                role: 'receiver',
                input: 'code',
                code: 'x',
                outDir: 'C:\\out',
                build: { launch: 'store' },
                shared: { manifest, writeManifest: () => (writes += 1) },
            },
            state
        );
        await leg.launch();
        const mtimeMs = statSync(cfg).mtimeMs;
        leg.guard = new DesktopConfigGuard({
            configPath: cfg,
            evidenceDir: path.join(dir, 'ev'),
            processes: NO_PROCS,
        });
        await leg.guard.apply();
        leg.recordGuard();
        // mtimeMs (fix 14) lets `cleanup` put the owner's mtime back as well.
        assert.deepEqual(manifest.desktop, {
            backup: path.join(dir, 'ev', 'desktop.json.bak'),
            configPath: cfg,
            sha256: sha256(original),
            mtimeMs,
            restored: null,
        });
        assert.equal(
            writes,
            1,
            'the manifest is written the moment the guard applies'
        );
        driver.alive = async () => {
            throw new Error('helper died');
        };
        const p1 = leg.stop('test');
        const p2 = leg.stop('again');
        assert.equal(p1, p2, 'one stop per leg, however many callers');
        await assert.rejects(p1, /helper died/);
        assert.ok(readFileSync(cfg).equals(original));
        assert.equal(manifest.desktop.restored, true);
        assert.equal(writes, 2);
        assert.ok(!activeGuards.has(leg.guard));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('an interrupted or crashed run puts desktop.json back (child process: sigint, exit, crash)', async () => {
    const original = Buffer.from(
        '{\n  "server": "",\n  "web": "",\n  "hideIP": false,\n  "reportStats": true,\n  "noUpdateCheck": false,\n  "migrated": true\n}\n'
    );
    for (const [mode, code] of [
        ['sigint', 130],
        ['exit', 130],
        ['crash', 1],
    ]) {
        const scratch = tmp();
        try {
            const r = spawnSync(
                process.execPath,
                [INTERRUPT_CHILD, mode, scratch, original.toString('base64')],
                {
                    encoding: 'utf8',
                    windowsHide: true,
                    timeout: 60_000,
                    env: { ...process.env, APPDATA: scratch },
                }
            );
            const cfg = path.join(scratch, 'floe', 'desktop.json');
            const first = r.stdout
                .split(/\r?\n/)
                .find((l) => l.startsWith('{'));
            assert.ok(
                first,
                `${mode}: no launch line\n${r.stdout}\n${r.stderr}`
            );
            const launched = JSON.parse(first);
            assert.equal(launched.launched, true, mode);
            assert.equal(launched.activeLeg, true, mode);
            assert.equal(launched.activeGuards, 1, mode);
            assert.equal(
                JSON.parse(launched.edited).reportStats,
                false,
                `${mode}: the guard edited the real file first`
            );
            assert.equal(
                r.status,
                code,
                `${mode}: exit ${r.status}\n${r.stderr}`
            );
            assert.ok(
                readFileSync(cfg).equals(original),
                `${mode}: desktop.json restored byte-identical`
            );
            const manifest = JSON.parse(
                readFileSync(path.join(scratch, 'manifest.json'), 'utf8')
            );
            assert.equal(manifest.desktop.configPath, cfg, mode);
            assert.equal(manifest.desktop.sha256, sha256(original), mode);
            assert.ok(
                existsSync(manifest.desktop.backup),
                `${mode}: the backup path in the manifest exists on disk`
            );
            assert.ok(readFileSync(manifest.desktop.backup).equals(original));
            assert.equal(
                manifest.desktop.restored,
                mode === 'sigint' ? true : null,
                `${mode}: only the shutdown path can record the restore`
            );
        } finally {
            rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
        }
    }
});

// ------------------------------------------- Explorer right-click entry

const SELF_HEAL = (exe) => ({
    name: { kind: 'String', value: 'Send with Floe' },
    icon: { kind: 'String', value: exe },
    command: { kind: 'String', value: `"${exe}" "%1"` },
});
const ORIGINAL_MENU = SELF_HEAL('C:\\Program Files\\Floe\\floe-desktop.exe');
const INFRA_NOWHERE = { server: 'http://127.0.0.1:9', web: 'http://127.0.0.1:9' };

/**
 * An in-memory HKCU behind the injected exec. It decodes the request out of
 * the -EncodedCommand script the way PowerShell does and answers in the same
 * base64 JSON, under the script's rules: a write never creates a key, present
 * means a string Default on the command subkey, exists means the base key is
 * there at all, and a delete removes the key only when its command is one of
 * the commands the request names (ignoring case) and the key holds nothing
 * but what the app writes (Default, Icon, MultiSelectModel Player after
 * desktop-v0.3.1, the command subkey's Default).
 * brokenWrites and brokenDeletes answer ok and change nothing; failReads and
 * failDeletes make that call exit non-zero.
 */
function fakeRegistry(menu = null) {
    const keys = new Map();
    const reg = {
        keys,
        calls: [],
        requests: [],
        reads: 0,
        writes: 0,
        deletes: 0,
        brokenWrites: false,
        brokenDeletes: false,
        failReads: false,
        failDeletes: false,
    };
    const put = (m, name, e) => (e ? m.set(name, { ...e }) : m.delete(name));
    reg.set = (values, key = SHELL_MENU_KEY) => {
        for (const k of [key, `${key}\\command`])
            if (!keys.has(k)) keys.set(k, new Map());
        put(keys.get(key), '', values.name);
        put(keys.get(key), 'Icon', values.icon);
        put(keys.get(`${key}\\command`), '', values.command);
    };
    const get = (m, name) => (m && m.has(name) ? { ...m.get(name) } : null);
    reg.menu = (key = SHELL_MENU_KEY) => ({
        name: get(keys.get(key), ''),
        icon: get(keys.get(key), 'Icon'),
        command: get(keys.get(`${key}\\command`), ''),
    });
    if (menu) reg.set(menu);
    const answer = (a) =>
        Buffer.from(JSON.stringify(a), 'utf8').toString('base64');
    reg.exec = (cmd, args) => {
        reg.calls.push([cmd, args]);
        assert.equal(cmd, 'powershell.exe');
        const i = args.indexOf('-EncodedCommand');
        assert.ok(i > 0, 'the script travels as -EncodedCommand');
        const script = Buffer.from(args[i + 1], 'base64').toString('utf16le');
        const m = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script);
        const req = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
        reg.requests.push(req);
        if (req.op === 'write') {
            reg.writes += 1;
            if (!keys.has(req.key) || !keys.has(`${req.key}\\command`))
                return answer({
                    ok: false,
                    error: 'the key or its command subkey is absent; never created',
                });
            if (!reg.brokenWrites) reg.set(req.values, req.key);
            return answer({ ok: true });
        }
        if (req.op === 'delete') {
            reg.deletes += 1;
            if (reg.failDeletes) throw new Error('powershell.exe exited 1');
            // The script opens the parent and deletes the leaf by name.
            assert.equal(`${req.parent}\\${req.leaf}`, req.key);
            assert.ok(Array.isArray(req.commands) && req.commands.length > 0);
            const base = keys.get(req.key);
            const sub = keys.get(`${req.key}\\command`);
            if (!base)
                return answer({
                    ok: true,
                    deleted: false,
                    reason: 'absent',
                    command: null,
                });
            const command = sub && sub.has('') ? sub.get('').value : null;
            const mine =
                command !== null &&
                req.commands.some(
                    (c) => c.toLowerCase() === command.toLowerCase()
                );
            if (!mine)
                return answer({
                    ok: true,
                    deleted: false,
                    reason: 'foreign',
                    command,
                });
            const extra =
                [...base.keys()].some(
                    (n) =>
                        n !== '' &&
                        n !== 'Icon' &&
                        !(
                            n === 'MultiSelectModel' &&
                            base.get(n).value.toLowerCase() === 'player'
                        )
                ) ||
                [...sub.keys()].some((n) => n !== '') ||
                [...keys.keys()].some(
                    (k) =>
                        k.startsWith(`${req.key}\\`) &&
                        k !== `${req.key}\\command`
                );
            if (extra)
                return answer({
                    ok: true,
                    deleted: false,
                    reason: 'extra',
                    command,
                });
            if (!reg.brokenDeletes) {
                keys.delete(`${req.key}\\command`);
                keys.delete(req.key);
            }
            return answer({ ok: true, deleted: true, reason: null, command });
        }
        reg.reads += 1;
        if (reg.failReads) throw new Error('powershell.exe exited 1');
        // Hashtable order, not the reader's: the reader normalizes it.
        const now = reg.menu(req.key);
        return answer({
            ok: true,
            exists: keys.has(req.key),
            present: now.command !== null,
            values: { command: now.command, icon: now.icon, name: now.name },
        });
    };
    return reg;
}

/** The fake UIA client from tests/fake-desktop-interrupt.mjs, plus the helper close. */
function fakeUiaClient(exe) {
    const client = { windowClosed: false, helperClosed: false };
    const notAWindow = () =>
        Object.assign(new Error('not-a-window'), { reason: 'not-a-window' });
    return Object.assign(client, {
        log() {},
        async findWindow() {
            return { hwnd: 4242, pid: 0, exe, minimized: false, visible: true };
        },
        async waitTree() {
            return { ready: true };
        },
        async readText() {
            return { texts: [], count: 0 };
        },
        async request(cmd) {
            if (client.windowClosed) throw notAWindow();
            if (cmd === 'foreground-check')
                return { foreground: false, idleSeconds: 999 };
            return {};
        },
        async closeWindow() {
            client.windowClosed = true;
            return { posted: true };
        },
        async show() {
            return { wasIconic: false, iconic: false };
        },
        async close() {
            client.helperClosed = true;
            return null;
        },
    });
}

/**
 * An unpackaged leg whose launcher plays what the app does to the verb on a
 * launch: the desktop/app.go startup self-heal (a command that names another
 * exe is rewritten to this one) and the frontend's first-run default (App.tsx:
 * with no floe:ctx-menu marker, which a redirected APPDATA never has, and no
 * entry for this exe, EnableContextMenu registers it, creating the key).
 * `registeredAs` is the path os.Executable() gave the app when it is not
 * spelled the way the window search reports it.
 */
function unpackagedLeg(
    dir,
    reg,
    guard,
    { id, exe, mode = 'portable', registeredAs = exe }
) {
    return new DesktopLeg({
        allowForeground: true,
        role: 'receiver',
        cellId: id,
        input: 'code',
        code: 'a-b-c',
        outDir: path.join(dir, 'out'),
        build: { launch: mode, path: exe },
        scratch: path.join(dir, id),
        uia: fakeUiaClient(exe),
        lister: NO_PROCS,
        shellMenu: guard,
        launcher: async () => {
            const now = reg.menu();
            const mine = SELF_HEAL(registeredAs);
            if (!now.command || now.command.value !== mine.command.value)
                reg.set(mine);
            return { child: null, pid: null };
        },
        infra: INFRA_NOWHERE,
    });
}

const dropLegs = (re) => {
    for (const l of activeLegs) if (re.test(l.opts.cellId ?? '')) activeLegs.delete(l);
};

test('readShellMenu and writeShellMenu: base64 JSON through -EncodedCommand, byte-exact, and a write never creates the key', () => {
    const reg = fakeRegistry();
    const opts = { exec: reg.exec };
    assert.deepEqual(readShellMenu(opts), {
        exists: false,
        present: false,
        values: { name: null, icon: null, command: null },
    });
    assert.throws(
        () => writeShellMenu(ORIGINAL_MENU, opts),
        /absent; never created/
    );
    assert.equal(reg.keys.size, 0, 'the refused write created nothing');
    const exe = 'C:\\Users\\Zo\u00eb\\Floe Test\\floe-desktop.exe';
    reg.set({ name: null, icon: null, command: null });
    assert.equal(readShellMenu(opts).present, false, 'empty keys are not present');
    assert.equal(readShellMenu(opts).exists, true, 'but the base key is there');
    writeShellMenu(SELF_HEAL(exe), opts);
    const back = readShellMenu(opts);
    assert.equal(back.present, true);
    assert.deepEqual(back.values, SELF_HEAL(exe));
    assert.equal(back.values.command.value, `"${exe}" "%1"`);
    for (const [, args] of reg.calls)
        assert.ok(
            !args.some((a) => a.includes('"') || a.includes('%1')),
            'no quote and no %1 ever reaches the command line'
        );
    writeShellMenu({ ...SELF_HEAL(exe), icon: null }, opts);
    assert.equal(readShellMenu(opts).values.icon, null, 'a null value is removed');
    assert.throws(
        () => readShellMenu({ exec: () => 'not an answer' }),
        /unreadable answer/
    );
    const refused = Buffer.from(
        JSON.stringify({ ok: false, error: 'access denied' })
    ).toString('base64');
    assert.throws(() => readShellMenu({ exec: () => refused }), /access denied/);
});

test('ShellMenuGuard: another platform, a failed read, or a key that vanishes mid-run never writes, for the rest of the process', () => {
    const other = fakeRegistry(ORIGINAL_MENU);
    const linux = new ShellMenuGuard({ exec: other.exec, platform: 'linux' });
    assert.equal(linux.take(), 'off');
    linux.own('C:\\scratch\\floe-desktop.exe');
    assert.deepEqual(linux.restore(), { wrote: false, match: null });
    assert.equal(other.calls.length, 0, 'not Windows: no PowerShell at all');

    const flaky = fakeRegistry(ORIGINAL_MENU);
    flaky.failReads = true;
    const unreadable = new ShellMenuGuard({ exec: flaky.exec, platform: 'win32' });
    const n2 = [];
    assert.equal(unreadable.take((l) => n2.push(l)), 'unreadable');
    assert.match(n2[0], /snapshot read failed/);
    flaky.failReads = false;
    unreadable.own('C:\\Program Files\\Floe\\floe-desktop.exe');
    assert.deepEqual(unreadable.restore(), { wrote: false, match: null });
    assert.equal(flaky.writes + flaky.deletes, 0);

    const late = fakeRegistry(ORIGINAL_MENU);
    const armed = new ShellMenuGuard({ exec: late.exec, platform: 'win32' });
    assert.equal(armed.take(), 'armed');
    late.set(SELF_HEAL('C:\\scratch\\floe-desktop.exe'));
    late.failReads = true;
    const n3 = [];
    assert.deepEqual(armed.restore((l) => n3.push(l)), {
        wrote: false,
        match: null,
    });
    assert.match(n3[0], /restore read failed/);
    assert.equal(late.writes, 0, 'a failed read is a note, never a write');
    late.failReads = false;
    late.keys.clear();
    assert.deepEqual(armed.restore(), { wrote: false, match: null });
    assert.equal(late.keys.size, 0, 'a key deleted mid-run is not recreated');
    assert.equal(late.deletes, 0, 'an armed guard never deletes');
});

// B1. The comment here used to say the app never creates the key. It does: on
// a profile with no floe:ctx-menu marker the frontend turns the entry on
// (desktop/frontend/src/App.tsx, "First run defaults it ON"), and a portable
// or head launch always runs on such a profile, because its APPDATA is
// redirected. A key that was absent when the run began is therefore the run's
// own to remove, provided it still is what the app wrote for an exe this
// process launched.
test('ShellMenuGuard, key absent before the run: still absent is left alone; a key for an exe this process launched is removed, and only that one', () => {
    const exe = 'C:\\scratch\\a\\floe-desktop.exe';

    // Nothing appeared: one more read, no delete.
    const quiet = fakeRegistry();
    const g0 = new ShellMenuGuard({ exec: quiet.exec, platform: 'win32' });
    const n0 = [];
    assert.equal(
        g0.take((l) => n0.push(l)),
        'absent'
    );
    assert.match(n0[0], /absent before the run/);
    g0.own(exe);
    assert.deepEqual(
        g0.restore((l) => n0.push(l)),
        { wrote: false, match: true }
    );
    assert.match(n0[1], /still absent/);
    assert.deepEqual([quiet.reads, quiet.writes, quiet.deletes], [2, 0, 0]);

    // The launch created it: removed, in one call that names the exe.
    const made = fakeRegistry();
    const g1 = new ShellMenuGuard({ exec: made.exec, platform: 'win32' });
    assert.equal(g1.take(), 'absent');
    made.set(SELF_HEAL(exe));
    assert.equal(g1.take(), 'absent', 'one snapshot per process');
    g1.own(exe);
    const n1 = [];
    assert.deepEqual(
        g1.restore((l) => n1.push(l)),
        { wrote: true, match: true }
    );
    assert.equal(made.keys.size, 0, 'the key and its command subkey are gone');
    assert.match(
        n1[0],
        /explorer verb: removed HKCU\\Software\\Classes\\\*\\shell\\Floe, which a launch of this run had created \(command "C:\\scratch\\a\\floe-desktop\.exe" "%1"\)/
    );
    const del = made.requests.find((r) => r.op === 'delete');
    assert.deepEqual(del, {
        op: 'delete',
        key: SHELL_MENU_KEY,
        parent: 'Software\\Classes\\*\\shell',
        leaf: 'Floe',
        commands: [`"${exe}" "%1"`],
    });
    assert.equal(made.writes, 0, 'a delete, never a write');
    // And again is nothing: the guard keeps the absence for the next leg.
    assert.deepEqual(g1.restore(), { wrote: false, match: true });
    assert.equal(made.deletes, 1);

    // os.Executable() and the window search may spell the path differently:
    // every exe the process launched is owned, compared without case.
    const cased = fakeRegistry();
    const g2 = new ShellMenuGuard({ exec: cased.exec, platform: 'win32' });
    g2.take();
    cased.set(SELF_HEAL('C:\\SCRATCH\\A\\Floe-Desktop.exe'));
    g2.own('C:\\other\\floe-desktop.exe');
    g2.own(exe);
    g2.own(exe);
    g2.own(null);
    assert.deepEqual(g2.restore(), { wrote: true, match: true });
    assert.equal(cased.keys.size, 0);
    assert.equal(
        cased.requests.find((r) => r.op === 'delete').commands.length,
        2,
        'each exe once'
    );
});

test('ShellMenuGuard, key absent before the run: an entry a head build created, with MultiSelectModel Player, is removed; another MultiSelectModel is not the app\'s', () => {
    const exe = 'C:\\scratch\\a\\floe-desktop.exe';
    // After desktop-v0.3.1 the app also writes MultiSelectModel = Player on
    // the verb (desktop/contextmenu_windows.go, A3-B9).
    for (const [value, deleted] of [
        ['Player', true],
        ['player', true],
        ['Document', false],
    ]) {
        const made = fakeRegistry();
        const g = new ShellMenuGuard({ exec: made.exec, platform: 'win32' });
        assert.equal(g.take(), 'absent');
        made.set(SELF_HEAL(exe));
        made.keys
            .get(SHELL_MENU_KEY)
            .set('MultiSelectModel', { kind: 'String', value });
        g.own(exe);
        const n = [];
        assert.deepEqual(
            g.restore((l) => n.push(l)),
            deleted
                ? { wrote: true, match: true }
                : { wrote: false, match: null },
            value
        );
        if (deleted) {
            assert.equal(made.keys.size, 0, value);
        } else {
            assert.match(n[0], /holds more than the app writes; left alone/);
            assert.ok(made.keys.size >= 2, value);
        }
    }
});

test("ShellMenuGuard, key absent before the run: a key that is not this run's is left exactly as it is, and a delete that leaves the key behind is a SafetyError", () => {
    const exe = 'C:\\scratch\\a\\floe-desktop.exe';

    // The owner installed Floe while the run was going: another exe's key.
    const foreign = fakeRegistry();
    const g0 = new ShellMenuGuard({ exec: foreign.exec, platform: 'win32' });
    g0.take();
    foreign.set(ORIGINAL_MENU);
    g0.own(exe);
    const n0 = [];
    assert.deepEqual(
        g0.restore((l) => n0.push(l)),
        { wrote: false, match: null }
    );
    assert.deepEqual(foreign.menu(), ORIGINAL_MENU);
    assert.match(
        n0[0],
        /appeared during the run but its command .* is not for an exe this run launched; left alone/
    );

    // No exe of this process ever got as far as a launch: nothing is asked.
    const unowned = fakeRegistry();
    const g1 = new ShellMenuGuard({ exec: unowned.exec, platform: 'win32' });
    g1.take();
    unowned.set(SELF_HEAL(exe));
    assert.deepEqual(g1.restore(), { wrote: false, match: null });
    assert.equal(unowned.deletes, 0);
    assert.deepEqual(unowned.menu(), SELF_HEAL(exe));

    // The owner's own additions (a value, a subkey): not what the app wrote.
    for (const add of [
        (r) =>
            r.keys
                .get(SHELL_MENU_KEY)
                .set('Position', { kind: 'String', value: 'Top' }),
        (r) =>
            r.keys
                .get(`${SHELL_MENU_KEY}\\command`)
                .set('DelegateExecute', { kind: 'String', value: '{x}' }),
        (r) => r.keys.set(`${SHELL_MENU_KEY}\\DropTarget`, new Map()),
    ]) {
        const extra = fakeRegistry();
        const g = new ShellMenuGuard({ exec: extra.exec, platform: 'win32' });
        g.take();
        extra.set(SELF_HEAL(exe));
        add(extra);
        g.own(exe);
        const n = [];
        assert.deepEqual(
            g.restore((l) => n.push(l)),
            { wrote: false, match: null }
        );
        assert.match(n[0], /holds more than the app writes; left alone/);
        assert.deepEqual(extra.menu(), SELF_HEAL(exe));
        assert.ok(extra.keys.size >= 2);
    }

    // A base key with no command is not absent: nothing of it is ever removed.
    const bare = fakeRegistry();
    bare.set({
        name: { kind: 'String', value: 'Send with Floe' },
        icon: null,
        command: null,
    });
    const g3 = new ShellMenuGuard({ exec: bare.exec, platform: 'win32' });
    const n3 = [];
    assert.equal(
        g3.take((l) => n3.push(l)),
        'incomplete'
    );
    assert.match(n3[0], /exists without a command; left alone/);
    bare.set(SELF_HEAL(exe));
    g3.own(exe);
    assert.deepEqual(g3.restore(), { wrote: false, match: null });
    assert.deepEqual([bare.reads, bare.deletes], [1, 0]);

    // The delete answered ok and the key is still there, or the call failed.
    for (const flag of ['brokenDeletes', 'failDeletes']) {
        const stuck = fakeRegistry();
        const g = new ShellMenuGuard({ exec: stuck.exec, platform: 'win32' });
        g.take();
        stuck.set(SELF_HEAL(exe));
        stuck[flag] = true;
        g.own(exe);
        const n = [];
        assert.throws(
            () => g.restore((l) => n.push(l)),
            (err) => {
                assert.ok(err instanceof SafetyError, err.stack);
                if (flag === 'failDeletes') {
                    // The call failed before the script could say whose key
                    // it is: still an alarm, but it claims no ownership and
                    // hands over no forced delete.
                    assert.match(
                        err.message,
                        /was absent before the run and is there now/
                    );
                    assert.match(
                        err.message,
                        /the delete call failed before it could tell whether the key is this run's/
                    );
                    assert.match(
                        err.message,
                        /reg query "HKCU\\Software\\Classes\\\*\\shell\\Floe\\command" \/ve/
                    );
                    assert.doesNotMatch(err.message, /reg delete/);
                    return true;
                }
                assert.match(
                    err.message,
                    /was absent before the run and is still there after the delete/
                );
                assert.match(
                    err.message,
                    /reg delete "HKCU\\Software\\Classes\\\*\\shell\\Floe" \/f/
                );
                return true;
            },
            flag
        );
        if (flag === 'failDeletes')
            assert.match(n[0], /explorer verb: delete failed: /);
        assert.deepEqual(stuck.menu(), SELF_HEAL(exe));
    }

    // The re-read failing after a delete is a note; the next restore reads again.
    const blind = fakeRegistry();
    const g4 = new ShellMenuGuard({ exec: blind.exec, platform: 'win32' });
    g4.take();
    blind.set(SELF_HEAL(exe));
    g4.own(exe);
    const realExec = blind.exec;
    let calls = 0;
    g4.exec = (cmd, args) => {
        calls += 1;
        // take was call 0 on the real exec; here: read, delete, then the re-read.
        if (calls === 3) throw new Error('powershell.exe exited 1');
        return realExec(cmd, args);
    };
    const n4 = [];
    assert.deepEqual(
        g4.restore((l) => n4.push(l)),
        { wrote: true, match: null }
    );
    assert.match(n4[0], /re-read after the delete failed/);
    assert.equal(blind.keys.size, 0);
});

// The script itself is never run by a test (it would touch the real HKCU), so
// what the fake cannot prove is checked on the text: the delete is two
// non-recursive DeleteSubKey calls on a key opened by name, the ownership
// compare is ordinal and ignores case, and PowerShell parses the whole script.
test(
    'the registry script: delete is non-recursive and compares the command itself, and PowerShell parses it without running it',
    { skip: process.platform !== 'win32' && 'PowerShell only' },
    () => {
        assert.ok(
            !SHELL_MENU_PS.includes('DeleteSubKeyTree'),
            'never a recursive delete'
        );
        assert.equal(
            (SHELL_MENU_PS.match(/\.DeleteSubKey\(/g) || []).length,
            2,
            'the command subkey, then the key'
        );
        assert.match(SHELL_MENU_PS, /OrdinalIgnoreCase/);
        assert.ok(
            !SHELL_MENU_PS.includes('`'),
            'no backtick, which the template literal would end on'
        );
        assert.equal(
            SHELL_MENU_PS.split('@REQUEST@').length,
            2,
            'one request slot'
        );
        const dir = tmp();
        try {
            const file = path.join(dir, 'shell-menu.ps1');
            writeFileSync(
                file,
                SHELL_MENU_PS.replace('@REQUEST@', 'e30='),
                'utf8'
            );
            const r = spawnSync(
                'powershell.exe',
                [
                    '-NoProfile',
                    '-NonInteractive',
                    '-Command',
                    `$t = $null; $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$t, [ref]$e); 'errors=' + @($e).Count; @($e) | ForEach-Object { $_.Message }`,
                ],
                // Hidden: from a parent with no console this would open one.
                { encoding: 'utf8', timeout: 60_000, windowsHide: true }
            );
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /^errors=0\s*$/, r.stdout);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
);

test('the first unpackaged launch snapshots the Explorer verb and stop() puts a self-heal rewrite back byte-exact, across two overlapping legs', async () => {
    const dir = tmp();
    try {
        const reg = fakeRegistry(ORIGINAL_MENU);
        const guard = new ShellMenuGuard({ exec: reg.exec, platform: 'win32' });
        const exeA = 'C:\\scratch\\a\\floe-desktop.exe';
        const exeB = 'C:\\scratch\\b\\floe-desktop.exe';
        const a = unpackagedLeg(dir, reg, guard, { id: 'T-MENU-A', exe: exeA });
        const b = unpackagedLeg(dir, reg, guard, {
            id: 'T-MENU-B',
            exe: exeB,
            mode: 'head',
        });
        await a.launch([]);
        assert.equal(guard.state, 'armed');
        assert.deepEqual(reg.menu(), SELF_HEAL(exeA), 'the launch rewrote it');
        await b.launch([]);
        assert.deepEqual(reg.menu(), SELF_HEAL(exeB));
        assert.deepEqual(
            guard.snapshot,
            ORIGINAL_MENU,
            "the second launch never snapshots the first one's rewrite"
        );
        assert.equal(reg.reads, 1, 'one snapshot per process');
        assert.ok(a.shellMenuArmed && b.shellMenuArmed);
        await a.stop('test');
        assert.deepEqual(reg.menu(), ORIGINAL_MENU, 'put back byte-exact');
        assert.ok(
            a.notes.some((n) =>
                n.includes(
                    `put back command ${ORIGINAL_MENU.command.value} (the launch had rewritten it to ${SELF_HEAL(exeB).command.value})`
                )
            ),
            a.notes.join('\n')
        );
        await b.stop('test');
        assert.deepEqual(reg.menu(), ORIGINAL_MENU);
        assert.equal(reg.writes, 1, 'the second stop found it already back');
        assert.ok(b.notes.includes('explorer verb: unchanged'));
        assert.ok(!activeLegs.has(a) && !activeLegs.has(b));
    } finally {
        dropLegs(/^T-MENU-/);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a restore the re-read contradicts is a SafetyError thrown after the helper closes, and never masks a config restore error', async () => {
    const dir = tmp();
    try {
        const reg = fakeRegistry(ORIGINAL_MENU);
        const guard = new ShellMenuGuard({ exec: reg.exec, platform: 'win32' });
        const leg = unpackagedLeg(dir, reg, guard, {
            id: 'T-MENU-BAD',
            exe: 'C:\\scratch\\bad\\floe-desktop.exe',
        });
        await leg.launch([]);
        const client = leg.client;
        leg.ownClient = true;
        reg.brokenWrites = true;
        await assert.rejects(leg.stop('test'), (err) => {
            assert.ok(err instanceof SafetyError, err.stack);
            assert.match(err.message, /explorer verb restore mismatch/);
            assert.deepEqual(err.want, ORIGINAL_MENU);
            assert.ok(client.helperClosed, 'thrown after the helper is closed');
            return true;
        });
        assert.equal(reg.writes, 1);
        assert.ok(!activeLegs.has(leg));

        const reg2 = fakeRegistry(ORIGINAL_MENU);
        reg2.brokenWrites = true;
        const both = unpackagedLeg(
            dir,
            reg2,
            new ShellMenuGuard({ exec: reg2.exec, platform: 'win32' }),
            { id: 'T-MENU-BOTH', exe: 'C:\\scratch\\both\\floe-desktop.exe' }
        );
        await both.launch([]);
        both.guard = {
            restore() {
                throw new SafetyError('desktop.json restore mismatch: first');
            },
        };
        await assert.rejects(
            both.stop('test'),
            /desktop\.json restore mismatch: first/
        );
        assert.ok(
            both.notes.some((n) =>
                n.startsWith('explorer verb restore: explorer verb restore mismatch')
            ),
            'the second error is a note'
        );
    } finally {
        dropLegs(/^T-MENU-/);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('B1: with no Explorer verb before the run, the one a portable or head launch registers is removed at stop, whichever spelling of the exe the app wrote, and the next leg starts from absent again', async () => {
    const dir = tmp();
    try {
        const reg = fakeRegistry();
        const guard = new ShellMenuGuard({ exec: reg.exec, platform: 'win32' });
        const exeA = 'C:\\scratch\\a\\floe-desktop.exe';
        const exeB = 'C:\\scratch\\b\\floe-desktop.exe';
        const a = unpackagedLeg(dir, reg, guard, {
            id: 'T-MENU-NEW-A',
            exe: exeA,
        });
        await a.launch([]);
        assert.equal(guard.state, 'absent');
        assert.ok(a.shellMenuArmed, 'an absent key is guarded too');
        assert.deepEqual(
            reg.menu(),
            SELF_HEAL(exeA),
            'the first-run default registered it'
        );
        assert.ok(
            a.notes.some((n) =>
                /explorer verb: HKCU\\.* absent before the run/.test(n)
            ),
            a.notes.join('\n')
        );
        await a.stop('test');
        assert.equal(reg.keys.size, 0, 'the key the launch created is gone');
        assert.ok(
            a.notes.some((n) =>
                n.includes('which a launch of this run had created')
            ),
            a.notes.join('\n')
        );
        assert.equal(reg.writes, 0);

        // A head exe whose own path (os.Executable) is spelled another way
        // than the build path: the leg owns the planned command and the exe
        // the window search reports, and the compare ignores case.
        const b = unpackagedLeg(dir, reg, guard, {
            id: 'T-MENU-NEW-B',
            exe: exeB,
            mode: 'head',
            registeredAs: 'C:\\SCRATCH\\B\\floe-desktop.exe',
        });
        await b.launch([]);
        assert.equal(
            guard.state,
            'absent',
            'the absence is kept for every later leg'
        );
        assert.ok(reg.menu().command, 'registered again');
        await b.stop('test');
        assert.equal(reg.keys.size, 0);
        assert.equal(reg.deletes, 2);
        assert.ok(!activeLegs.has(a) && !activeLegs.has(b));
    } finally {
        dropLegs(/^T-MENU-/);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('B1: a key the run created and could not remove is a SafetyError thrown after the helper closes; an exe the run never launched is not removed', async () => {
    const dir = tmp();
    try {
        const reg = fakeRegistry();
        const guard = new ShellMenuGuard({ exec: reg.exec, platform: 'win32' });
        const leg = unpackagedLeg(dir, reg, guard, {
            id: 'T-MENU-STUCK',
            exe: 'C:\\scratch\\stuck\\floe-desktop.exe',
        });
        await leg.launch([]);
        const client = leg.client;
        leg.ownClient = true;
        reg.brokenDeletes = true;
        await assert.rejects(leg.stop('test'), (err) => {
            assert.ok(err instanceof SafetyError, err.stack);
            assert.match(
                err.message,
                /was absent before the run and is still there after the delete/
            );
            assert.ok(client.helperClosed, 'thrown after the helper is closed');
            return true;
        });
        assert.ok(!activeLegs.has(leg));

        // The app registered a path this process knows nothing about.
        const reg2 = fakeRegistry();
        const guard2 = new ShellMenuGuard({
            exec: reg2.exec,
            platform: 'win32',
        });
        const other = unpackagedLeg(dir, reg2, guard2, {
            id: 'T-MENU-OTHER',
            exe: 'C:\\scratch\\other\\floe-desktop.exe',
            registeredAs: 'D:\\elsewhere\\floe-desktop.exe',
        });
        await other.launch([]);
        await other.stop('test');
        assert.deepEqual(
            reg2.menu(),
            SELF_HEAL('D:\\elsewhere\\floe-desktop.exe'),
            'left exactly as it is'
        );
        assert.ok(
            other.notes.some((n) =>
                n.includes('is not for an exe this run launched; left alone')
            ),
            other.notes.join('\n')
        );
    } finally {
        dropLegs(/^T-MENU-/);
        rmSync(dir, { recursive: true, force: true });
    }
});

// Up to the second review of #542 a Store leg never read the key at all. A
// packaged launch does not touch it, but the Store exe started directly is
// the one launch whose package identity no run has shown, and a Floe without
// identity registers the verb for itself (finding H). So the Store lane reads
// it once, writes nothing when the launch left it alone, and puts it back
// when the launch rewrote it. A wailsdev leg starts nothing and reads nothing.
test('a Store leg guards the Explorer verb and writes only when its launch changed it; a wailsdev leg never touches it', async () => {
    const dir = tmp();
    const savedAppData = process.env.APPDATA;
    const reg = fakeRegistry(ORIGINAL_MENU);
    const guard = new ShellMenuGuard({ exec: reg.exec, platform: 'win32' });
    try {
        // The Store lane edits %APPDATA%\floe\desktop.json: APPDATA points at
        // the temp dir first, and the test stops if the path says otherwise.
        process.env.APPDATA = dir;
        const cfg = path.join(dir, 'floe', 'desktop.json');
        assert.equal(defaultConfigPath(), cfg);
        mkdirSync(path.dirname(cfg), { recursive: true });
        const original = Buffer.from('{"reportStats":true,"migrated":true}\n');
        writeFileSync(cfg, original);
        const OWNER_RECORD = ownerStateFor(path.join(dir, 'owner-out'));
        const store = new DesktopLeg({
            allowForeground: true,
            role: 'receiver',
            cellId: 'T-MENU-STORE',
            input: 'code',
            code: 'a-b-c',
            outDir: path.join(dir, 'out'),
            build: { launch: 'store' },
            uia: fakeUiaClient(`${WINDOWS_APPS}x\\floe-desktop.exe`),
            lister: NO_PROCS,
            shellMenu: guard,
            launcher: async () => ({ child: null, pid: null }),
            infra: INFRA_NOWHERE,
            shared: { ownerState: OWNER_RECORD },
        });
        await store.launch([]);
        assert.equal(store.guard.state().applied, true);
        assert.equal(store.shellMenuArmed, true);
        assert.equal(guard.state, 'armed');
        // The Store build runs on the owner's profile, so its driver is the
        // one that gets the record of the owner's own folders.
        assert.equal(store.driver.ownerState, OWNER_RECORD);
        await store.stop('test');
        assert.ok(readFileSync(cfg).equals(original));
        assert.equal(reg.writes + reg.deletes, 0, 'a launch that left the key alone costs reads only');
        assert.deepEqual(reg.menu(), ORIGINAL_MENU);
        assert.ok(store.notes.some((n) => n === 'explorer verb: unchanged'), store.notes.join(' | '));

        // The launch ran without identity and pointed the verb at itself.
        const direct = new DesktopLeg({
            allowForeground: true,
            role: 'receiver',
            cellId: 'T-MENU-STORE-DIRECT',
            input: 'code',
            code: 'a-b-c',
            outDir: path.join(dir, 'out2'),
            build: { launch: 'store' },
            uia: fakeUiaClient(`${WINDOWS_APPS}x\\floe-desktop.exe`),
            lister: NO_PROCS,
            shellMenu: guard,
            launcher: async () => {
                reg.set(SELF_HEAL(`${WINDOWS_APPS}x\\floe-desktop.exe`));
                return { child: null, pid: null };
            },
            infra: INFRA_NOWHERE,
        });
        await direct.launch([]);
        assert.notDeepEqual(reg.menu(), ORIGINAL_MENU);
        await direct.stop('test');
        assert.deepEqual(reg.menu(), ORIGINAL_MENU, "the owner's entry is back");
        assert.equal(reg.writes, 1);
        assert.ok(readFileSync(cfg).equals(original));

        const before = reg.calls.length;
        const wailsdev = new DesktopLeg({
            allowForeground: true,
            role: 'sender',
            cellId: 'T-MENU-WAILSDEV',
            files: ['a'],
            build: { launch: 'wailsdev' },
            infra: {
                server: 'http://localhost:3001',
                web: 'http://localhost:3000',
            },
            shellMenu: guard,
            openDriver: async () => ({
                async waitTree() {
                    return { ready: true };
                },
                async settings() {
                    return {
                        reportStats: true,
                        migrated: true,
                        server: 'http://localhost:3001',
                    };
                },
            }),
        });
        await wailsdev.launch();
        assert.equal(wailsdev.shellMenuArmed, false);
        assert.equal(reg.calls.length, before, 'a wailsdev leg makes no registry call at all');
    } finally {
        if (savedAppData === undefined) delete process.env.APPDATA;
        else process.env.APPDATA = savedAppData;
        dropLegs(/^T-MENU-/);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('restoreConfig writes only through the fence desktop.json exception', async () => {
    const dir = tmp();
    try {
        const appData = path.join(dir, 'appdata');
        const cfg = path.join(appData, 'floe', 'desktop.json');
        mkdirSync(path.dirname(cfg), { recursive: true });
        const bak = path.join(dir, 'desktop.json.bak');
        writeFileSync(bak, '{"reportStats":true}\n');
        writeFileSync(cfg, '{"reportStats":false}\n');
        const sha = sha256(readFileSync(bak));
        const fence = createFence({
            allow: [path.join(dir, 'out')],
            repoRoots: [],
            appData,
        });
        const victim = path.join(dir, 'victim.json');
        writeFileSync(victim, 'precious');
        await assert.rejects(
            restoreConfig(
                { backup: bak, configPath: victim, sha256: sha },
                { lister: async () => [], fence }
            ),
            SafetyError
        );
        assert.equal(readFileSync(victim, 'utf8'), 'precious');
        const r = await restoreConfig(
            { backup: bak, configPath: cfg, sha256: sha },
            { lister: async () => [], fence }
        );
        assert.equal(r.ok, true);
        assert.equal(r.written, true);
        assert.equal(readFileSync(cfg, 'utf8'), '{"reportStats":true}\n');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('awaitDone classifies the relay-cap refusal, errors and cancels; timeout is a PhaseError', async () => {
    const state = {
        values: {},
        texts: [
            'READY',
            'Error: transfer blocked: relay connections are capped at 2 GB (selected 3.0 GB). Turn off Hide my IP to send larger files',
        ],
        buttons: [],
    };
    const { leg } = legWith({ role: 'sender', files: ['a'] }, state);
    leg.driver = scriptedDriver(state);
    const refusal = await leg.awaitDone(1000);
    assert.deepEqual(
        [refusal.ok, refusal.kind, refusal.detail.class],
        [true, 'refusal', 'relay-cap-refusal']
    );
    state.texts = [
        'READY',
        'Error: The transfer stalled and gave up. Start it again.',
    ];
    assert.deepEqual((await leg.awaitDone(1000)).ok, false);
    state.texts = ['READY', STRINGS.canceled];
    assert.equal((await leg.awaitDone(1000)).kind, 'canceled');
    state.texts = ['ACTIVE'];
    await assert.rejects(
        leg.awaitDone(1200),
        (err) => err instanceof PhaseError && err.phase === 'done'
    );
});

test('sender awaitDone: the joined Sent line is primary; the pill READY fallback needs a decisive sample, a READY dwell, no busy footer and no error', async () => {
    // 2026-08-28 second shipped run: the receiver's Saved to line joined,
    // the sender's Sent line never did, and the cell failed on a transfer
    // whose bytes had already been hashed. The fallback only fires once
    // DIRECT or RELAY was sampled and READY has held for
    // READY_AFTER_DECISIVE_MS since; the line read still goes first.
    const readyLeg = () => {
        const state = {
            values: {},
            texts: ['ACTIVE', STRINGS.peerConnected],
            buttons: [],
            pillScript: null,
        };
        const { leg, driver } = legWith(
            { role: 'sender', files: ['a'] },
            state
        );
        leg.driver = driver;
        return { leg, driver, state };
    };
    const settle = async (leg, state) => {
        leg.startSampler();
        state.pillScript = ['DIRECT', 'READY'];
        await leg.awaitConnected(1000);
        await sleep(400);
        assert.equal(leg.route().verdict, 'direct');
    };

    // 1. The fallback path: no Sent line ever joins, footer gone, no error.
    const a = readyLeg();
    await settle(a.leg, a.state);
    a.state.texts = ['READY'];
    const t0 = Date.now();
    const done = await a.leg.awaitDone(8000);
    const took = Date.now() - t0;
    a.leg.stopSampler();
    assert.equal(done.ok, true);
    assert.equal(done.kind, 'transfer');
    assert.equal(done.detail.outcome, COMPLETION_PILL_READY);
    assert.equal(done.detail.route, 'direct');
    assert.ok(
        done.detail.readyMs >= READY_AFTER_DECISIVE_MS,
        `readyMs=${done.detail.readyMs}`
    );
    assert.ok(took >= 1000 && took < 6000, `took ${took} ms`);
    assert.equal(a.leg.evidence().completion, COMPLETION_PILL_READY);
    assert.ok(
        a.leg.notes.some((n) => n.includes(COMPLETION_PILL_READY)),
        'the fallback leaves a note'
    );
    // The line read went first on every turn, then the status, then the
    // busy footer (controlType any) before the fallback fired.
    const order = a.driver.reads.map((r) => r.re);
    assert.equal(order[0], RE.peerConnected);
    assert.ok(order.indexOf(RE.sent) < order.indexOf(RE.busyFooter));
    assert.ok(
        a.driver.reads.some(
            (r) => r.re === RE.busyFooter && r.opts.controlType === 'any'
        )
    );

    // 2. The primary path wins when the line joins, even with the same
    //    READY dwell on record.
    const b = readyLeg();
    await settle(b.leg, b.state);
    await sleep(READY_AFTER_DECISIVE_MS + 200);
    b.state.texts = ['READY', ['Sent ', '1', ' item']];
    const line = await b.leg.awaitDone(3000);
    b.leg.stopSampler();
    assert.equal(line.detail.line, 'Sent 1 item');
    assert.equal(line.detail.outcome, undefined);
    assert.equal(b.leg.evidence().completion, 'line');

    // 3. The busy footer still showing blocks the fallback.
    const c = readyLeg();
    await settle(c.leg, c.state);
    c.state.texts = ['READY', STRINGS.busyFooter];
    await assert.rejects(
        c.leg.awaitDone(READY_AFTER_DECISIVE_MS + 1500),
        (err) => err instanceof PhaseError && err.phase === 'done'
    );
    c.leg.stopSampler();
    assert.equal(c.leg.completion, null);

    // 4. An error status wins over the fallback.
    const d = readyLeg();
    await settle(d.leg, d.state);
    await sleep(READY_AFTER_DECISIVE_MS + 200);
    d.state.texts = ['READY', ['Error: ', 'boom']];
    const failed = await d.leg.awaitDone(3000);
    d.leg.stopSampler();
    assert.equal(failed.kind, 'error');
    assert.equal(failed.ok, false);
    assert.equal(d.leg.evidence().completion, 'error');

    // 5. No decisive sample (the pill never read DIRECT or RELAY): no
    //    fallback, the leg times out as before.
    const e = readyLeg();
    e.state.pillScript = ['READY'];
    e.leg.startSampler();
    await e.leg.awaitConnected(1000);
    e.state.texts = ['READY'];
    await assert.rejects(
        e.leg.awaitDone(READY_AFTER_DECISIVE_MS + 1500),
        (err) => err instanceof PhaseError && err.phase === 'done'
    );
    e.leg.stopSampler();
    assert.equal(e.leg.readyAfterDecisiveMs(), 0);

    // 6. A receiver never takes the fallback.
    const rstate = { values: {}, texts: ['READY'], buttons: [] };
    const r = legWith(
        { role: 'receiver', code: 'x', outDir: 'C:\\out\\a1' },
        rstate
    );
    r.leg.driver = r.driver;
    r.leg.decisive = {
        t: Date.now() - 5000,
        text: 'DIRECT',
        verdict: 'direct',
    };
    r.leg.samples.push({
        t: Date.now() - 4000,
        text: 'READY',
        verdict: 'unknown',
    });
    await assert.rejects(
        r.leg.awaitDone(1200),
        (err) => err instanceof PhaseError && err.phase === 'done'
    );
});

test('awaitDone joins the split leaves of Sent {n} {item} and Saved to {dir}; status and Incoming join, the pill read does not', async () => {
    // MEASURED 2026-08-28: Chromium exposes each DOM text node as its own
    // UIA Text element, so the completion line is three leaves and the
    // shipped run polled ^Sent \d+ items?$ for 105 s with the line on screen.
    const sender = {
        values: {},
        texts: ['READY', ['Sent ', '1', ' item']],
        buttons: [],
    };
    const s = legWith({ role: 'sender', files: ['a'] }, sender);
    s.leg.driver = s.driver;
    const sent = await s.leg.awaitDone(2000);
    assert.equal(sent.ok, true);
    assert.equal(sent.detail.line, 'Sent 1 item');
    assert.equal(s.driver.reads.find((r) => r.re === RE.sent).opts.join, true);

    const receiver = {
        values: {},
        texts: ['READY', ['Saved to ', 'C:\\out\\a1']],
        buttons: [],
    };
    const r = legWith(
        { role: 'receiver', code: 'x', outDir: 'C:\\out\\a1' },
        receiver
    );
    r.leg.driver = r.driver;
    const saved = await r.leg.awaitDone(2000);
    assert.equal(saved.kind, 'transfer');
    assert.equal(saved.detail.dir, 'C:\\out\\a1');
    assert.equal(
        r.driver.reads.find((rd) => rd.re === RE.savedTo).opts.join,
        true
    );

    // Status and Incoming reads join too; the pill read never does.
    const st = {
        values: {},
        texts: ['ACTIVE', ['Error: ', 'boom']],
        buttons: [],
    };
    const e = legWith({ role: 'receiver', code: 'x', outDir: 'C:\\o' }, st);
    e.leg.driver = e.driver;
    assert.deepEqual(await e.leg.readStatus(), {
        kind: 'error',
        text: 'Error: boom',
    });
    st.texts = ['DIRECT', ['Incoming: ', 'a.bin · 1.0 MB']];
    const conn = await e.leg.awaitConnected(2000);
    assert.equal(conn.line, 'Incoming: a.bin · 1.0 MB');
    e.leg.startSampler();
    await sleep(250);
    e.leg.stopSampler();
    const pillReads = e.driver.reads.filter((rd) => rd.re === RE.pill);
    assert.ok(pillReads.length > 0);
    assert.ok(pillReads.every((rd) => !rd.opts.join));
    assert.ok(
        e.driver.reads
            .filter((rd) => rd.re !== RE.pill && rd.re !== RE.busyFooter)
            .every((rd) => rd.opts.join === true),
        'every non-pill oracle read joins'
    );

    // The same tree through a driver that ignores join never completes:
    // the shape of the shipped failure.
    const blind = {
        values: {},
        texts: ['READY', ['Sent ', '1', ' item']],
        buttons: [],
        joinSupported: false,
    };
    const b = legWith({ role: 'sender', files: ['a'] }, blind);
    b.leg.driver = b.driver;
    await assert.rejects(
        b.leg.awaitDone(1200),
        (err) => err instanceof PhaseError && err.phase === 'done'
    );
});

test('pill sampling: 100 ms for 5 s after the connected mark; the decisive sample survives READY after completion', async () => {
    // 2026-08-28 D2C: sampled at 500 ms the sender's pill read ACTIVE then
    // READY and never DIRECT (a 12 MiB loopback transfer is busy 0.4 s).
    const state = {
        values: {},
        texts: ['ACTIVE', STRINGS.waitingForReceiver],
        buttons: [],
        pillScript: null,
    };
    const { leg, driver } = legWith({ role: 'sender', files: ['a'] }, state);
    leg.driver = driver;
    assert.equal(leg.sampleInterval(), SAMPLE_MS);
    leg.startSampler();
    await sleep(650);
    const idle = leg.samples.length;
    assert.ok(idle >= 1 && idle <= 3, `idle cadence 500 ms, got ${idle}`);
    assert.equal(leg.route().verdict, 'unknown');
    // The peer connects: the pill goes ACTIVE, DIRECT, then READY.
    state.pillScript = ['ACTIVE', 'DIRECT', 'READY'];
    state.texts = ['ACTIVE', STRINGS.peerConnected];
    await leg.awaitConnected(1000);
    assert.equal(leg.sampleInterval(), FAST_SAMPLE_MS);
    await sleep(1200);
    const since = leg.samples.filter((x) => x.t >= leg.marks.connected);
    assert.ok(since.length >= 5, `fast cadence, got ${since.length} in 1.2 s`);
    assert.equal(leg.route().verdict, 'direct');
    assert.equal(leg.route().text, 'DIRECT');
    assert.ok(leg.marks.route);
    assert.equal(leg.samples[leg.samples.length - 1].text, 'READY');
    state.texts = ['READY', ['Sent ', '1', ' item']];
    assert.equal((await leg.awaitDone(2000)).ok, true);
    await sleep(300);
    assert.equal(
        leg.route().verdict,
        'direct',
        'READY after completion never overwrites the decisive sample'
    );
    assert.equal(leg.evidence().decisive.text, 'DIRECT');
    leg.marks.connected = Date.now() - FAST_SAMPLE_WINDOW_MS - 1;
    assert.equal(leg.sampleInterval(), SAMPLE_MS);
    leg.stopSampler();
    assert.equal(leg._sampler, null);
});

test('outputs() walks outDir with sha256 and refuses leftover .part files', async () => {
    const dir = tmp();
    try {
        writeFileSync(path.join(dir, 'b.bin'), 'bbb');
        writeFileSync(path.join(dir, 'a.bin'), 'aaa');
        const leg = createLeg({
            role: 'receiver',
            outDir: dir,
            input: 'code',
            code: 'x',
        });
        const out = await leg.outputs();
        assert.deepEqual(
            out.map((f) => [f.rel, f.bytes]),
            [
                ['a.bin', 3],
                ['b.bin', 3],
            ]
        );
        assert.equal(out[0].sha256, sha256('aaa'));
        writeFileSync(path.join(dir, 'c.bin.part'), 'c');
        await assert.rejects(
            leg.outputs(),
            (err) => err.phase === 'verify' && err.parts[0] === 'c.bin.part'
        );
        assert.deepEqual(
            await createLeg({ role: 'sender', files: ['x'] }).outputs(),
            []
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('aggregateProbes maps P1/P6/P9 to the gates and leaves unknowns null', () => {
    const ev = { hwnd: 1 };
    const full = aggregateProbes(
        [
            { probe: 'P1', verdict: 'drivable', detail: {}, evidence: ev },
            { probe: 'P2', verdict: 'isolated', detail: {}, evidence: ev },
            {
                probe: 'P6',
                verdict: 'packaged-argv-ok',
                detail: {},
                evidence: ev,
            },
            { probe: 'P8', verdict: 'no-activation', detail: {}, evidence: ev },
            {
                probe: 'P9',
                verdict: 'restored-across-relaunch',
                detail: { original: 'D:\\x', settable: true },
                evidence: ev,
            },
        ],
        { userAway: false, mode: 'store' }
    );
    assert.equal(full.available, true);
    assert.equal(full.receiverDrivable, true);
    assert.equal(full.saveDirSettable, true);
    assert.equal(full.senderDrivable, true);
    assert.equal(full.present, true);
    // An exe lane: every UIA pattern call activates the window (G2-F1).
    assert.equal(full.focusNeeded, true);
    assert.equal(aggregateProbes([], { mode: 'wailsdev' }).focusNeeded, false);
    assert.equal(
        aggregateProbes([], { mode: 'portable', userAway: true }).present,
        false
    );
    assert.equal(full.mode, 'store');
    assert.equal(full.saveDirOriginal, 'D:\\x');
    assert.equal(
        full.detail,
        'P1 drivable; P2 isolated; P6 packaged-argv-ok; P8 no-activation; P9 restored-across-relaunch'
    );
    assert.equal(full.probes.P9.verdict, 'restored-across-relaunch');
    const partial = aggregateProbes(
        [
            { probe: 'P1', verdict: 'not-drivable', detail: {}, evidence: ev },
            { probe: 'P2', verdict: 'skipped', detail: 'no portable exe' },
            { probe: 'P6', verdict: 'error', detail: 'boom' },
            {
                probe: 'P9',
                verdict: 'not-restored',
                detail: { settable: true },
            },
        ],
        { userAway: true }
    );
    assert.equal(partial.available, true);
    assert.equal(partial.receiverDrivable, false);
    assert.equal(partial.senderDrivable, null);
    assert.equal(partial.saveDirSettable, false);
    assert.equal(partial.present, false);
    const dark = aggregateProbes([
        { probe: 'P1', verdict: 'error', detail: 'UIA helper: script-missing' },
    ]);
    assert.equal(dark.available, false);
    assert.equal(dark.receiverDrivable, null);
    const none = aggregateProbes([]);
    assert.equal(none.available, null);
    assert.equal(none.detail, 'no probe ran');
});

test('probe() without a name aggregates; wailsdev needs no window', async () => {
    const r = await probe({ mode: 'wailsdev' });
    assert.equal(r.available, null);
    assert.equal(r.receiverDrivable, null);
    assert.equal(r.focusNeeded, false);
    assert.match(r.detail, /Playwright/);
    assert.deepEqual(r.probes, {});
    assert.equal(typeof r.ms, 'number');
});

test('restoreConfig puts the backup back only when safe, and says when it wrote nothing', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const bak = path.join(dir, 'desktop.json.bak');
        writeFileSync(bak, '{"reportStats":true}\n');
        writeFileSync(cfg, '{"reportStats":false}\n');
        const sha = sha256(readFileSync(bak));
        const busy = await restoreConfig(
            { backup: bak, configPath: cfg, sha256: sha },
            { lister: async () => [{ pid: 7, image: EXE_NAME }] }
        );
        assert.equal(busy.ok, false);
        assert.match(busy.detail, /running/);
        assert.equal(readFileSync(cfg, 'utf8'), '{"reportStats":false}\n');
        const bad = await restoreConfig(
            { backup: bak, configPath: cfg, sha256: '0'.repeat(64) },
            { lister: async () => [] }
        );
        assert.equal(bad.ok, false);
        assert.match(bad.detail, /differs/);
        const done = await restoreConfig(
            { backup: bak, configPath: cfg, sha256: sha },
            { lister: async () => [] }
        );
        assert.equal(done.ok, true);
        assert.equal(done.written, true);
        assert.equal(readFileSync(cfg, 'utf8'), '{"reportStats":true}\n');
        const again = await restoreConfig(
            { backup: bak, configPath: cfg, sha256: sha },
            { lister: async () => [] }
        );
        assert.equal(again.ok, true);
        assert.equal(again.written, false);
        assert.match(again.detail, /already matches/);
        assert.equal((await restoreConfig({ backup: null })).ok, true);
        assert.equal(
            (
                await restoreConfig(
                    { backup: path.join(dir, 'missing.bak'), configPath: cfg },
                    { lister: async () => [] }
                )
            ).ok,
            false
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('cleanup restoreConfig puts the recorded mtime back too, and a manifest without one leaves it alone (fix 14)', async () => {
    const dir = tmp();
    try {
        const cfg = path.join(dir, 'desktop.json');
        const bak = path.join(dir, 'desktop.json.bak');
        writeFileSync(bak, '{"reportStats":true}\n');
        const sha = sha256(readFileSync(bak));
        const then = new Date('2026-01-02T03:04:05.000Z');
        writeFileSync(cfg, '{"reportStats":false}\n');
        const withTime = await restoreConfig(
            { backup: bak, configPath: cfg, sha256: sha, mtimeMs: then.getTime() },
            { lister: async () => [] }
        );
        assert.equal(withTime.ok, true);
        assert.equal(withTime.mtimeRestored, true);
        assert.match(withTime.detail, /mtime restored/);
        assert.ok(Math.abs(statSync(cfg).mtimeMs - then.getTime()) < 1);
        writeFileSync(cfg, '{"reportStats":false}\n');
        const noTime = await restoreConfig(
            { backup: bak, configPath: cfg, sha256: sha },
            { lister: async () => [] }
        );
        assert.equal(noTime.ok, true);
        assert.equal(noTime.mtimeRestored, null);
        assert.notEqual(statSync(cfg).mtimeMs, then.getTime());
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('probe() never throws and names its probes; store paths sit under WindowsApps', async () => {
    assert.deepEqual(PROBE_NAMES, ['P1', 'P2', 'P6', 'P8', 'P9']);
    const unknown = await probe({ probe: 'P3' });
    assert.equal(unknown.verdict, 'unknown-probe');
    const failing = await probe({
        probe: 'P2',
        build: { launch: 'portable' },
        out: null,
        // Past the launcher's own stop, to the missing exe this is about.
        allowForeground: true,
    });
    assert.equal(failing.probe, 'P2');
    assert.equal(failing.verdict, 'error');
    assert.match(failing.detail, /exe|scratch/);
    assert.ok(WINDOWS_APPS.endsWith('\\'));
});

// 2026-10-16: P6 on the Store build, run without --user-away, throws from
// the launch after the config guard edited desktop.json. probeLeg never handed
// that leg back, so nothing restored the file, and all eight desktop cells of
// the run then refused it as "still edited by an earlier leg of this run".
test('a probe whose launch throws puts desktop.json back, and the next leg can take it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lta-probe-restore-'));
    const savedAppData = process.env.APPDATA;
    try {
        process.env.APPDATA = dir;
        const cfg = path.join(dir, 'floe', 'desktop.json');
        assert.equal(defaultConfigPath(), cfg);
        mkdirSync(path.dirname(cfg), { recursive: true });
        const original = Buffer.from('{"reportStats":true,"migrated":true}\n');
        writeFileSync(cfg, original);
        const r = await probe({
            probe: 'P6',
            mode: 'store',
            out: dir,
            allowForeground: true,
            uia: fakeUiaClient(`${WINDOWS_APPS}x\floe-desktop.exe`),
            lister: NO_PROCS,
            shellMenu: new ShellMenuGuard({ platform: 'linux' }),
            infra: INFRA_NOWHERE,
            launcher: async () => {
                assert.notDeepEqual(readFileSync(cfg), original, 'edited before the launch');
                throw new PhaseError('start', 'refused for the test');
            },
        });
        assert.equal(r.verdict, 'error');
        assert.match(r.detail, /refused for the test/);
        assert.ok(readFileSync(cfg).equals(original), 'desktop.json is back');
        assert.ok(
            ![...activeGuards].some((g) => g.configPath === cfg),
            'no guard of this run still holds the file'
        );
        const next = new DesktopConfigGuard({
            configPath: cfg,
            edit: { server: 'https://audit.example', web: '', hideIP: false },
            evidenceDir: null,
            processes: NO_PROCS,
        });
        await next.apply();
        next.restore();
        assert.ok(readFileSync(cfg).equals(original));
    } finally {
        if (savedAppData === undefined) delete process.env.APPDATA;
        else process.env.APPDATA = savedAppData;
        rmSync(dir, { recursive: true, force: true });
    }
});

test('awaitConnected accepts a completion that landed between two polls (fast transfer)', async () => {
    // 2026-08-29: the WSL sender moved 12 MiB to the desktop in 0.3 s, so no
    // Incoming, progress or DIRECT sample was ever read at 500 ms, while the
    // window already showed Saved to and the pill READY.
    const state = {
        values: { [STRINGS.saveDirPlaceholder]: 'C:\\old\\dir' },
        texts: ['READY', 'Enter a code or link, then click Receive.'],
        buttons: ['SEND', 'RECEIVE', 'Browse', 'Receive'],
    };
    state.onClick = (name, opts) => {
        if (sameText(name, 'Receive') && opts.after === STRINGS.codePlaceholder)
            state.texts = [
                'ACTIVE',
                STRINGS.connecting,
                'KEEP THIS WINDOW OPEN. CLOSING IT CANCELS THE TRANSFER.',
            ];
    };
    const { leg } = legWith(
        {
            role: 'receiver',
            input: 'code',
            code: 'olive-tiger-castle',
            outDir: 'C:\\out\\fast',
            build: { launch: 'portable', path: 'x' },
        },
        state
    );
    await leg.start();
    state.texts = ['READY', 'Saved to C:\\out\\fast'];
    const conn = await leg.awaitConnected(2000);
    assert.match(
        conn.line,
        /^completed before a connect sample: Saved to C:\\out\\fast$/
    );
    assert.ok(leg.marks.connected);
    const done = await leg.awaitDone(2000);
    assert.equal(done.kind, 'transfer');
    assert.equal(done.detail.dir, 'C:\\out\\fast');
    await leg.stop('test');

    // The sender side: Sent n items proves the connection the same way.
    const sstate = {
        values: {},
        texts: ['READY', 'Select or drag files, then click Send.'],
        buttons: ['SEND', 'RECEIVE', 'Send 1 item'],
    };
    sstate.onClick = (name) => {
        if (sameText(name, 'Send 1 item'))
            sstate.texts = [
                'ACTIVE',
                'CODE OR LINK',
                'olive-tiger-castle',
                'https://floe.one/#room=abc',
                'Waiting for the receiver...',
            ];
    };
    const s = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            build: { launch: 'portable', path: 'x' },
        },
        sstate
    );
    await s.leg.start();
    sstate.texts = ['READY', 'Sent 1 item'];
    const sconn = await s.leg.awaitConnected(2000);
    assert.match(
        sconn.line,
        /^completed before a connect sample: Sent 1 item$/
    );
    assert.equal((await s.leg.awaitDone(2000)).ok, true);
    await s.leg.stop('test');
});

test('awaitConnected reads the numbers line of the three-part progress row (builds later than desktop-v1.1.9)', async () => {
    // Since #1207 the row is the name and the percent above the bar, and the
    // numbers on a line of their own under it. When the Incoming line and a
    // DIRECT or RELAY pill were both missed, that line is the receiver's only
    // sign of a connection before the end, so nothing else is on the screen
    // here: the name's run of leaves ("[1/3] a.bin", "42", "%") must not
    // match, joined or leaf by leaf, and the numbers must.
    const state = {
        values: { [STRINGS.saveDirPlaceholder]: 'C:\\old\\dir' },
        texts: ['READY', 'Enter a code or link, then click Receive.'],
        buttons: ['SEND', 'RECEIVE', 'Browse', 'Receive'],
    };
    state.onClick = (name, opts) => {
        if (sameText(name, 'Receive') && opts.after === STRINGS.codePlaceholder)
            state.texts = [
                'ACTIVE',
                STRINGS.connecting,
                'KEEP THIS WINDOW OPEN. CLOSING IT CANCELS THE TRANSFER.',
            ];
    };
    const { leg, driver } = legWith(
        {
            role: 'receiver',
            input: 'code',
            code: 'olive-tiger-castle',
            outDir: 'C:\\out\\row',
            build: { launch: 'portable', path: 'x' },
        },
        state
    );
    await leg.start();
    state.texts = [
        'ACTIVE',
        ['[1/3] a.bin', '42', '%'],
        '4.2 MB / 10.0 MB, 5.0 MB/s, ETA 1s',
        'KEEP THIS WINDOW OPEN. CLOSING IT CANCELS THE TRANSFER.',
    ];
    const conn = await leg.awaitConnected(2000);
    assert.equal(conn.line, '4.2 MB / 10.0 MB, 5.0 MB/s, ETA 1s');
    assert.ok(leg.marks.connected);
    const read = driver.reads.find((r) => r.re === RE.progress);
    assert.ok(read && read.opts.join, 'the progress read asks for joined runs');
    state.texts = ['READY', 'Saved to C:\\out\\row'];
    assert.equal((await leg.awaitDone(2000)).kind, 'transfer');
    await leg.stop('test');
});

// ----------------------------------------------------------- head builds

test('buildHead wailsdev: runs no build step, needs the dev server to answer, and returns a build with no exe path', async () => {
    const dir = tmp();
    const plan = headDesktopCommands({
        root: path.join(dir, 'repo'),
        sha7: 'abc1234',
        wails: 'C:\\go\\bin\\wails.exe',
    });
    const execCalls = [];
    const exec = (cmd, args) => {
        execCalls.push([cmd, ...args]);
        return '';
    };
    const probed = [];
    const up = await buildHead({
        ...plan,
        mode: 'wailsdev',
        fence: null,
        exec,
        head: async (url) => {
            probed.push(url);
            return 200;
        },
    });
    assert.deepEqual(execCalls, [], 'the wailsdev lane runs no build step');
    assert.deepEqual(probed, [WAILSDEV_URL]);
    assert.equal(up.path, null, 'no exe on disk, so P7 has nothing to probe');
    assert.equal(up.sha256, null);
    assert.equal(up.launch, 'wailsdev');
    assert.equal(up.served, WAILSDEV_URL);
    assert.equal(up.version, 'head-abc1234');

    // Nothing answering 34115 is a machine precondition, not a verdict.
    let thrown = null;
    try {
        await buildHead({
            ...plan,
            mode: 'wailsdev',
            exec,
            head: async () => 0,
        });
    } catch (e) {
        thrown = e;
    }
    assert.ok(thrown instanceof PreconditionError);
    assert.equal(thrown.reason, 'wailsdev-down');
    assert.equal(thrown.exitCode, 3);
    assert.match(thrown.message, /wails dev/);
    assert.deepEqual(execCalls, [], 'still no build step on the down path');
    rmSync(dir, { recursive: true, force: true });
});

test('buildHead portable: runs npm run build then wails build through exec with no shell for wails, requires the exe mtime to advance, and returns its sha256', async () => {
    const dir = tmp();
    const root = path.join(dir, 'repo');
    const plan = headDesktopCommands({
        root,
        sha7: 'abc1234',
        wails: 'C:\\go\\bin\\wails.exe',
    });
    for (const w of plan.writes) mkdirSync(w, { recursive: true });
    writeFileSync(plan.exe, 'MZ stale build');
    const old = new Date(Date.now() - 60_000);
    utimesSync(plan.exe, old, old);
    const fence = {
        allowed: [],
        asserted: [],
        allowDir(d) {
            this.allowed.push(d);
        },
        assertWritable(p) {
            this.asserted.push(p);
            return p;
        },
    };
    const calls = [];
    const exec = (cmd, args, o = {}) => {
        calls.push({
            cmd,
            args,
            cwd: o.cwd,
            shell: o.shell,
            timeout: o.timeout,
        });
        if (cmd === plan.steps[1].cmd)
            writeFileSync(plan.exe, 'MZ fresh head desktop build');
        return '';
    };
    const built = await buildHead({ ...plan, mode: 'portable', fence, exec });

    assert.equal(calls.length, 2, 'both steps, in order');
    assert.deepEqual(calls[0].args, ['run', 'build']);
    assert.equal(calls[0].cwd, path.join(root, 'desktop', 'frontend'));
    assert.equal(
        calls[0].shell,
        process.platform === 'win32',
        'the npm step keeps the plan shell flag'
    );
    assert.equal(calls[1].cmd, 'C:\\go\\bin\\wails.exe');
    assert.equal(calls[1].cwd, path.join(root, 'desktop'));
    assert.equal(calls[1].shell, false, 'no shell for wails');
    const ld = calls[1].args.indexOf('-ldflags');
    assert.ok(ld > -1);
    assert.equal(
        calls[1].args[ld + 1],
        '-X main.version=head-abc1234',
        'the ldflags value is one argv element, so no shell quoting'
    );
    assert.equal(calls[1].timeout, plan.steps[1].timeoutMs);
    assert.deepEqual(
        fence.allowed,
        plan.writes,
        'every build dir is registered with the fence before any step runs'
    );
    assert.deepEqual(fence.asserted, [...plan.writes, plan.exe]);

    assert.equal(built.path, plan.exe);
    assert.equal(built.launch, 'portable');
    assert.equal(built.version, 'head-abc1234');
    assert.equal(built.sha256, sha256(readFileSync(plan.exe)));
    assert.ok(built.builtAt > old.toISOString());

    // wails build can exit 0 on a silent failure, so a run that leaves the
    // exe alone is a failed build however the child exited.
    const quiet = [];
    let thrown = null;
    try {
        await buildHead({
            ...plan,
            mode: 'portable',
            fence,
            exec: (cmd) => {
                quiet.push(cmd);
                return '';
            },
        });
    } catch (e) {
        thrown = e;
    }
    assert.ok(thrown instanceof PreconditionError);
    assert.equal(quiet.length, 2, 'both steps ran and both exited 0');
    assert.ok(
        thrown.message.includes(plan.exe),
        `the failure names the exe: ${thrown.message}`
    );
    rmSync(dir, { recursive: true, force: true });
});

test('buildHead never writes under the real APPDATA', async () => {
    const dir = tmp();
    const appData = path.join(dir, 'appdata');
    mkdirSync(path.join(appData, 'floe'), { recursive: true });
    const fence = createFence({
        allow: [path.join(dir, 'out')],
        repoRoots: [],
        appData,
    });
    const exec = () => {
        throw new Error('no step may run once a write is refused');
    };
    // A plan naming the real %APPDATA%\floe: allowDir cannot open that tree,
    // because the fence refuses it ahead of its own allowlist.
    for (const target of [
        path.join(appData, 'floe'),
        path.join(appData, 'floe', 'webview'),
        path.join(appData, 'floe', 'desktop.json'),
    ]) {
        let thrown = null;
        try {
            await buildHead({
                version: 'head-abc1234',
                steps: [{ cmd: 'npm', args: ['run', 'build'], cwd: dir }],
                exe: path.join(dir, 'out', 'floe-desktop.exe'),
                writes: [target],
                mode: 'portable',
                fence,
                exec,
            });
        } catch (e) {
            thrown = e;
        }
        assert.ok(
            thrown instanceof SafetyError,
            `${target} must be refused, got ${thrown && thrown.name}`
        );
        assert.match(thrown.message, /write refused/);
    }
    assert.deepEqual(
        readdirSync(path.join(appData, 'floe')),
        [],
        'nothing was created under the real app data'
    );
    // The fence is also required: without one the guarantee is unproven.
    let noFence = null;
    try {
        await buildHead({
            version: 'head-abc1234',
            steps: [],
            exe: path.join(dir, 'out', 'floe-desktop.exe'),
            writes: [],
            mode: 'portable',
            exec,
        });
    } catch (e) {
        noFence = e;
    }
    assert.ok(noFence instanceof PreconditionError);
    assert.match(noFence.message, /write fence is required/);
    rmSync(dir, { recursive: true, force: true });
});

test('buildHead refuses a mode it does not know', async () => {
    const exec = () => {
        throw new Error('no step may run for an unknown mode');
    };
    const head = async () => {
        throw new Error('no dev server probe for an unknown mode');
    };
    for (const mode of ['store', 'none', 'auto-magic', '', null]) {
        let thrown = null;
        try {
            await buildHead({
                version: 'head-abc1234',
                steps: [],
                exe: 'C:\\x\\floe-desktop.exe',
                writes: [],
                mode,
                fence: createFence({ allow: [], repoRoots: [] }),
                exec,
                head,
            });
        } catch (e) {
            thrown = e;
        }
        assert.ok(
            thrown instanceof PreconditionError,
            `${String(mode)} must be refused`
        );
        assert.equal(thrown.reason, 'head-desktop-mode');
        assert.equal(thrown.exitCode, 3);
        assert.match(thrown.message, /not a head desktop lane/);
    }
    // store is a launch mode the adapter knows; it is just not a head build.
    assert.ok(LAUNCH_MODES.includes('store'));
    assert.ok(LAUNCH_MODES.includes('wailsdev'));
});

// -------------------------------------------------- the wailsdev driver

/**
 * A page that records the locator chain instead of touching a browser, so
 * the shape of a selector is testable without Playwright or a DOM. evaluate
 * runs the real page function against a stub window, which is what pins the
 * event name and payload rather than the source text.
 */
function fakePage({ runtime, wails } = {}) {
    const chain = [];
    const node = () => ({
        locator(sel) {
            chain.push(['locator', sel]);
            return node();
        },
        getByRole(role, o) {
            chain.push(['getByRole', role, o]);
            return node();
        },
        nth(i) {
            chain.push(['nth', i]);
            return node();
        },
        async click() {
            chain.push(['click']);
        },
    });
    return {
        chain,
        locator(sel) {
            chain.push(['locator', sel]);
            return node();
        },
        getByRole(role, o) {
            chain.push(['getByRole', role, o]);
            return node();
        },
        async evaluate(fn, arg) {
            const had = 'window' in globalThis;
            const prev = globalThis.window;
            globalThis.window = { runtime, wails };
            try {
                return await fn(arg);
            } finally {
                if (had) globalThis.window = prev;
                else delete globalThis.window;
            }
        },
    };
}

test('xpathLiteral quotes a value XPath 1.0 has no escape for', () => {
    assert.equal(xpathLiteral('Receive'), "'Receive'");
    assert.equal(xpathLiteral(STRINGS.cancel), "'Cancel'");
    assert.equal(xpathLiteral('say "hi"'), '\'say "hi"\'');
    assert.equal(xpathLiteral("it's"), '"it\'s"');
    // Both quote characters: only concat() can express it.
    assert.equal(xpathLiteral('it\'s "x"'), "concat('it',\"'\",'s \"x\"')");
});

test("PlaywrightDriver.click reaches the receive view's primary button by document order, not by sibling position", async () => {
    const page = fakePage();
    const d = new PlaywrightDriver(page, null, {});

    // The tab carries the same accessible name and is clicked by index.
    await d.click(STRINGS.tabReceive, { index: 0 });
    assert.deepEqual(page.chain, [
        ['getByRole', 'button', { name: 'Receive', exact: true }],
        ['nth', 0],
        ['click'],
    ]);

    page.chain.length = 0;
    await d.click(STRINGS.receiveButton, {
        after: STRINGS.codePlaceholder,
        controlType: 'Button',
    });
    assert.deepEqual(page.chain, [
        ['locator', 'input[placeholder="amber-otter-cloud"]'],
        ['locator', "xpath=following::button[normalize-space(.)='Receive']"],
        ['nth', 0],
        ['click'],
    ]);
    const selectors = page.chain
        .filter((c) => c[0] === 'locator')
        .map((c) => c[1]);
    // The shape that failed every live *2D cell on 2026-09-22: the button
    // is a sibling of the field group, so `~ *` matched it and getByRole
    // then searched inside it. Nothing may chain a role query onto a
    // container here, and no sibling combinator may appear.
    assert.ok(!selectors.some((s) => s.includes('~ *')), selectors.join(' | '));
    assert.ok(
        !page.chain.some((c, i) => c[0] === 'getByRole' && i > 0),
        'the button is taken by the anchored XPath, not by a nested role query'
    );
});

/** A page holding only the receive row's Code choice, in a given state. */
function codeChoicePage({ shown, pressed }) {
    const clicks = [];
    const button = {
        first: () => button,
        isVisible: async () => shown,
        getAttribute: async (n) => (n === 'aria-pressed' ? String(pressed) : null),
        click: async () => {
            clicks.push('Code');
        },
    };
    return {
        clicks,
        getByRole(role, o) {
            assert.equal(role, 'button');
            assert.deepEqual(o, { name: STRINGS.codeChoice, exact: true });
            return button;
        },
    };
}

test('PlaywrightDriver.toCodeView presses Code only when it shows and is not pressed', async () => {
    assert.equal(STRINGS.codeChoice, 'Code');
    for (const [shown, pressed, want] of [
        [true, false, ['Code']], // the view kept Request link from the last cell
        [true, true, []], // already on Code
        [false, false, []], // not on Receive: no choice row on the page
    ]) {
        const page = codeChoicePage({ shown, pressed });
        const pressedIt = await new PlaywrightDriver(page, null, {}).toCodeView();
        assert.deepEqual(page.clicks, want, `shown=${shown} pressed=${pressed}`);
        assert.equal(pressedIt, want.length === 1);
    }
});

test('openReceiveCode opens RECEIVE and then its Code sub-view, on either driver', async () => {
    // The head default run of 2026-09-25 lost every *2D cell to
    // `locator.inputValue: Timeout 30000ms`: a request cell left the receive
    // view on Request link, where the code and Save to fields do not exist.
    const calls = [];
    await openReceiveCode({
        click: async (n, o) => calls.push(['click', n, o]),
        toCodeView: async () => calls.push(['toCodeView']),
    });
    assert.deepEqual(calls, [['click', STRINGS.tabReceive, { index: 0 }], ['toCodeView']]);

    // The UIA lane has no request link verbs (request.mjs refuses them off
    // wailsdev), so there is no sub-view to leave: only the tab is clicked.
    const sent = [];
    const uia = new UiaDriver(
        {
            retry: async (verb, args) => sent.push([verb, args.name]),
            request: async (verb) => sent.push([verb]),
        },
        7
    );
    await openReceiveCode(uia);
    assert.equal(await uia.toCodeView(), false);
    assert.deepEqual(sent, [['click', STRINGS.tabReceive]]);
});

test('every code-receive path in DesktopLeg goes through openReceiveCode', () => {
    // A bare RECEIVE click followed by a read of the code or Save to field is
    // the shape that timed out; the request views reach RECEIVE through
    // _toRequestView and makeRequestLink, which pick their own sub-view, on
    // the dev page (PlaywrightDriver) and on an exe (UiaDriver, FU-26).
    const src = readFileSync(fileURLToPath(new URL('./desktop.mjs', import.meta.url)), 'utf8');
    const bare = src
        .split('\n')
        .map((l, i) => [i + 1, l.trim()])
        .filter(([, l]) => /click\(STRINGS\.tabReceive\b/.test(l));
    const allowed = /^await this\._button\(STRINGS\.tabReceive\)\.first\(\)\.click\(\);$|^await driver\.click\(STRINGS\.tabReceive, \{ index: 0 \}\);$|^await this\.click\(STRINGS\.tabReceive, \{ index: 0, controlType: 'Button' \}\);$/;
    const stray = bare.filter(([, l]) => !allowed.test(l));
    assert.deepEqual(stray, [], 'a RECEIVE click outside openReceiveCode and the request views');
});

test('PlaywrightDriver.stage hands its own page the files through a files:open notify, never EventsEmit', async () => {
    const emitted = [];
    const notified = [];
    const page = fakePage({
        runtime: { EventsEmit: (...a) => emitted.push(a) },
        wails: { EventsNotify: (json) => notified.push(json) },
    });
    const d = new PlaywrightDriver(page, null, {});
    const files = ['C:\\fx\\a.bin', 'C:\\fx\\b.bin'];
    const out = await d.stage(files);
    // App.tsx's mount effect: EventsOn('files:open', (paths) => addFiles(paths)),
    // so the payload is one array argument, not one argument per path.
    assert.deepEqual(
        notified.map((j) => JSON.parse(j)),
        [{ name: 'files:open', data: [files] }]
    );
    // The wails dev server rebroadcasts an EventsEmit to every other page,
    // so a sender leg's staging moved the request host's page to Send and
    // stranded its Close link (the first live TA-17 run, 2026-09-24).
    assert.deepEqual(emitted, [], 'EventsEmit is never called');
    assert.deepEqual(out, { staged: 2, via: 'files:open' });

    // A page with EventsEmit alone is refused rather than broadcast to.
    const emitOnly = new PlaywrightDriver(
        fakePage({ runtime: { EventsEmit: (...a) => emitted.push(a) } }),
        null,
        {}
    );
    await assert.rejects(
        () => emitOnly.stage(files),
        (e) => e instanceof PhaseError && /EventsNotify is missing/.test(e.message)
    );
    assert.deepEqual(emitted, [], 'still no broadcast');

    // A page without the Wails runtime is a start-phase fault, never a
    // silent no-op that would look like an empty drop zone.
    const bare = new PlaywrightDriver(fakePage(), null, {});
    await assert.rejects(() => bare.stage(files), PhaseError);
});

test('wailsdev sender: the leg stages its files before waiting for the send button', async () => {
    const state = {
        values: {},
        texts: ['READY', 'Select or drag files, then click Send.'],
        buttons: ['SEND', 'RECEIVE', 'Send'],
    };
    // Staging is what makes the button appear, exactly as addFiles does.
    state.onStage = () => state.buttons.push('Send 1 item');
    state.onClick = (name) => {
        if (sameText(name, 'Send 1 item'))
            state.texts = [
                'ACTIVE',
                'olive-tiger-castle',
                'https://floe.one/#room=abc',
                STRINGS.waitingForReceiver,
            ];
    };
    const { leg, driver } = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            build: { launch: 'wailsdev' },
        },
        state
    );
    await leg.start();
    const order = driver.calls.map((c) => c[0]);
    assert.ok(order.includes('stage'), driver.calls.map(String).join(' | '));
    assert.ok(
        order.indexOf('stage') < order.indexOf('click'),
        'the files are staged before the send button is clicked'
    );
    assert.deepEqual(driver.calls.find((c) => c[0] === 'stage').slice(0, 2), [
        'stage',
        ['C:\\fx\\a.bin'],
    ]);
    assert.deepEqual(
        driver.calls.find((c) => c[0] === 'click').slice(0, 2),
        ['click', 'Send 1 item'],
        'the cell still exercises the button, not a direct StartSend'
    );
    assert.ok(
        leg.notes.some((n) =>
            /staged 1 file\(s\) through the files:open event/.test(n)
        ),
        leg.notes.join(' | ')
    );
    await leg.stop('test');

    // Every other mode stages at launch, so none of them calls stage.
    const pstate = {
        values: {},
        texts: ['READY'],
        buttons: ['SEND', 'RECEIVE', 'Send 1 item'],
    };
    pstate.onClick = (name) => {
        if (sameText(name, 'Send 1 item'))
            pstate.texts = ['ACTIVE', 'https://floe.one/#room=abc'];
    };
    const p = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            build: { launch: 'portable', path: 'x' },
        },
        pstate
    );
    await p.leg.start();
    assert.ok(!p.driver.calls.some((c) => c[0] === 'stage'));
    await p.leg.stop('test');
});

// ------------------------------------- reading the share panel, and relay

/** The SharePanel shape App.tsx renders, as far as readText can see it. */
function fakeShareDom({ code, link }) {
    const node = (tag, text, kids = []) => ({
        tag,
        kids,
        get textContent() {
            return this.kids.length
                ? this.kids.map((k) => k.textContent).join('')
                : text;
        },
        contains(o) {
            return (
                o === this ||
                this.kids.some((k) => k === o || (k.contains && k.contains(o)))
            );
        },
    });
    const codeSpan = node('span', code);
    const linkCode = node('code', link);
    const panel = node('div', '', [
        node('span', 'Room code'),
        codeSpan,
        node('span', 'Share link'),
        linkCode,
    ]);
    const root = node('div', '', [
        node('h2', 'Send anything, peer to peer.'),
        panel,
        node('p', 'Waiting for the receiver...'),
    ]);
    const all = [];
    const walk = (n) => {
        all.push(n);
        n.kids.forEach(walk);
    };
    walk(root);
    return {
        querySelectorAll: (sel) =>
            all.filter((n) => sel.split(', ').includes(n.tag)),
    };
}

test('isRoomLink takes a share link and refuses the page around it', () => {
    const link = 'http://localhost:3000/?s=a7ac39a8#room=7d6d89b2-0742-4f75';
    assert.equal(isRoomLink(link), true);
    assert.equal(isRoomLink('https://www.floe.one/#room=abc'), true);
    // B11: the key leads a keyed link, in either order, and a room must still be there.
    assert.equal(isRoomLink('http://localhost:3000/?s=a7ac39a8#k=AbC_dEf-GhIjKlMnOpQrSw&room=7d6d89b2'), true);
    assert.equal(isRoomLink('http://localhost:3000/#room=7d6d89b2&k=AbC_dEf-GhIjKlMnOpQrSw'), true);
    assert.equal(isRoomLink('http://localhost:3000/#k=AbC_dEf-GhIjKlMnOpQrSw'), false);
    assert.equal(isRoomLink('http://localhost:3000/#k=AbC_dEf-GhIjKlMnOpQrSw&room='), false);
    // What the wailsdev read actually handed the web receiver on 2026-09-22.
    assert.equal(
        isRoomLink(
            'FloedesktopPeer to peerSend anything,peer to peer.Room codestung-step-tamerShare linkhttp://localhost:3000/?s=a#room=b'
        ),
        false
    );
    assert.equal(isRoomLink('stung-step-tamer'), false);
    assert.equal(isRoomLink('http://localhost:3000/'), false);
    assert.equal(isRoomLink('http://localhost:3000/#room='), false);
    assert.equal(isRoomLink('file:///c:/x#room=abc'), false);
    assert.equal(isRoomLink(null), false);
});

test('PlaywrightDriver.readText answers with the innermost matches, so a share link is the link and not the page', async () => {
    const code = 'stung-step-tamer';
    const link = 'http://localhost:3000/?s=a7ac39a8#room=7d6d89b2-0742-4f75';
    const dom = fakeShareDom({ code, link });
    const page = {
        async evaluate(fn, arg) {
            const had = 'document' in globalThis;
            const prev = globalThis.document;
            globalThis.document = dom;
            try {
                return await fn(arg);
            } finally {
                if (had) globalThis.document = prev;
                else delete globalThis.document;
            }
        },
    };
    const d = new PlaywrightDriver(page, null, {});

    // Every ancestor of the link matches RE.link too, and document order
    // puts the page root first, which is what used to be read.
    const links = await d.readText(RE.link, { controlType: 'any' });
    assert.deepEqual(links, [link]);
    assert.ok(links.every((l) => isRoomLink(l)));

    // The anchored code pattern never matched a container, but it still has
    // to answer with the code span.
    const codes = await d.readText(RE.code, { controlType: 'Text' });
    assert.deepEqual(codes, [code]);
});

test('wailsdev sender: the room code and the share link are read together, not whichever renders first', async () => {
    const code = 'stung-step-tamer';
    const link = 'http://localhost:3000/?s=a7ac39a8#room=7d6d89b2-0742-4f75';
    let reads = 0;
    const state = {
        values: {},
        buttons: ['SEND', 'RECEIVE', 'Send'],
        // App.tsx renders both from one send:code event, but the leg reads
        // them one after the other: this script puts a render between the
        // two reads of the first poll, which is what the live run hit (13 ms
        // from click to link, code still unread).
        get texts() {
            reads += 1;
            return reads <= 2 ? ['ACTIVE', link] : ['ACTIVE', code, link];
        },
    };
    state.onStage = () => state.buttons.push('Send 1 item');
    const { leg } = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            build: { launch: 'wailsdev' },
        },
        state
    );
    await leg.start();
    assert.equal(await leg.link(), link, 'the link is the link');
    assert.equal(
        await leg.code(),
        code,
        'the code is read even though the link won the first poll'
    );
    await leg.stop('test');
});

test('wailsdev relay cell: Hide my IP is set through Settings, proved by GetSettings, and put back on stop', async () => {
    const code = 'stung-step-tamer';
    const link = 'http://localhost:3000/?s=a7ac39a8#room=7d6d89b2-0742-4f75';
    const state = {
        values: {},
        texts: ['ACTIVE', code, link],
        buttons: ['SEND', 'RECEIVE', 'Send'],
        settings: {
            server: 'http://localhost:3001',
            reportStats: false,
            migrated: true,
            hideIP: false,
        },
    };
    state.onStage = () => state.buttons.push('Send 1 item');
    const { leg, driver } = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            relayOnly: true,
            build: { launch: 'wailsdev' },
        },
        state
    );
    await leg.start();
    const toggles = driver.calls.filter((c) => c[0] === 'set-toggle');
    assert.deepEqual(
        toggles.map((c) => c[2]),
        [true],
        'the cell forces relay exactly once'
    );
    assert.equal(state.settings.hideIP, true, 'and the app agrees it is on');
    // Settings is opened and closed around it, and the files are staged
    // afterwards, because addFiles closes Settings.
    const order = driver.calls.map((c) => c[0]);
    assert.ok(order.indexOf('set-toggle') < order.indexOf('stage'));
    assert.equal(
        driver.calls.filter(
            (c) => c[0] === 'click' && sameText(c[1], STRINGS.settings)
        ).length,
        2,
        'the gear toggles Settings open and shut'
    );
    await leg.stop('test');
    assert.equal(
        state.settings.hideIP,
        false,
        'and it is put back when the cell ends'
    );

    // A switch that will not move is a precondition failure, never a relay
    // cell quietly recorded as direct.
    const stuck = {
        values: {},
        texts: ['ACTIVE', code, link],
        buttons: ['SEND', 'RECEIVE', 'Send 1 item'],
        settings: { server: 'http://localhost:3001', hideIP: false },
        toggleStuck: true,
    };
    const s = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            relayOnly: true,
            build: { launch: 'wailsdev' },
        },
        stuck
    );
    await assert.rejects(() => s.leg.start(), PreconditionError);
    await s.leg.stop('test');

    // A direct cell on the same lane never touches the switch.
    const plain = {
        values: {},
        texts: ['ACTIVE', code, link],
        buttons: ['SEND', 'RECEIVE', 'Send'],
        settings: { server: 'http://localhost:3001', hideIP: false },
    };
    plain.onStage = () => plain.buttons.push('Send 1 item');
    const p = legWith(
        {
            role: 'sender',
            files: ['C:\\fx\\a.bin'],
            build: { launch: 'wailsdev' },
        },
        plain
    );
    await p.leg.start();
    assert.ok(!p.driver.calls.some((c) => c[0] === 'set-toggle'));
    await p.leg.stop('test');
});

// Review of #542, finding 2: a second guard that reads desktop.json while the
// first has not restored it takes the audit's edit for the owner's original.
test('DesktopConfigGuard refuses to edit a desktop.json another guard of this run still holds, and takes it once that one has restored', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lta-guard-overlap-'));
    try {
        const file = path.join(dir, 'desktop.json');
        const original = JSON.stringify({ server: 'https://owner.example', reportStats: true });
        writeFileSync(file, original);
        const mk = () =>
            new DesktopConfigGuard({
                configPath: file,
                edit: { server: 'https://audit.example', web: '', hideIP: false },
                evidenceDir: null,
                processes: async () => [],
            });
        const first = mk();
        await first.apply();
        assert.notEqual(readFileSync(file, 'utf8'), original, 'edited');
        const second = mk();
        await assert.rejects(second.apply(), (e) => {
            assert.equal(e.name, 'PreconditionError');
            assert.match(e.message, /still edited by an earlier leg of this run/);
            return true;
        });
        assert.equal(second.applied, false);
        first.restore();
        assert.equal(readFileSync(file, 'utf8'), original);
        await second.apply();
        second.restore();
        assert.equal(readFileSync(file, 'utf8'), original, "the owner's file, not the first guard's edit");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// 2026-10-17: a probe edit left in place on 2026-10-08 was taken for the
// owner's original by every later run, so each restore wrote the dead probe
// server back and the owner's Floe Desktop could not connect for nine days.
test('DesktopConfigGuard refuses a desktop.json that already names the probe sentinel, and changes nothing', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lta-guard-sentinel-'));
    try {
        const file = path.join(dir, 'desktop.json');
        // The exact file found on the owner's PC.
        const leaked = `{"server":"${PROBE_SENTINEL_URL}","web":"${PROBE_SENTINEL_URL}","hideIP":false,"reportStats":false,"noUpdateCheck":true,"migrated":true}`;
        for (const bytes of [leaked, `\uFEFF${leaked}\n`, JSON.stringify({ server: '', web: PROBE_SENTINEL_URL })]) {
            writeFileSync(file, bytes);
            const g = new DesktopConfigGuard({
                configPath: file,
                edit: { server: 'https://api.floe.one', web: '', hideIP: false },
                evidenceDir: dir,
                processes: async () => [],
            });
            await assert.rejects(g.apply(), (e) => {
                assert.equal(e.name, 'PreconditionError');
                assert.match(e.message, /probe sentinel/);
                assert.match(e.message, /Reset all settings/);
                return true;
            });
            assert.equal(g.applied, false);
            assert.equal(readFileSync(file, 'utf8'), bytes, 'left exactly as found');
            assert.equal(existsSync(path.join(dir, 'desktop.json.bak')), false, 'no backup of a file that is not the owner\'s');
        }
        // The owner's own settings, a custom server included, are taken as before.
        const owners = JSON.stringify({ server: 'http://127.0.0.1:3001', web: 'http://localhost:3000', reportStats: true });
        writeFileSync(file, owners);
        const ok = new DesktopConfigGuard({
            configPath: file,
            edit: { server: PROBE_SENTINEL_URL, web: PROBE_SENTINEL_URL, hideIP: false },
            evidenceDir: null,
            processes: async () => [],
        });
        await ok.apply();
        assert.ok(holdsProbeSentinel(readFileSync(file)), 'the probe edit itself names the sentinel');
        ok.restore();
        assert.equal(readFileSync(file, 'utf8'), owners);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('holdsProbeSentinel reads server and web only, and never judges a file it cannot parse', () => {
    assert.equal(holdsProbeSentinel(`{"server":"${PROBE_SENTINEL_URL}"}`), true);
    assert.equal(holdsProbeSentinel(`{"web":"${PROBE_SENTINEL_URL}"}`), true);
    assert.equal(holdsProbeSentinel('{"server":"","web":""}'), false);
    assert.equal(holdsProbeSentinel('{"server":"http://127.0.0.1:90"}'), false);
    assert.equal(holdsProbeSentinel(`{"note":"${PROBE_SENTINEL_URL}"}`), false);
    assert.equal(holdsProbeSentinel('not json'), false);
    assert.equal(holdsProbeSentinel(''), false);
    assert.equal(holdsProbeSentinel(null), false);
});

// Finding 10: cleanup replayed the backup even when the run had restored the
// file itself, rolling back whatever the owner changed in Settings since.
test('restoreConfig leaves desktop.json alone when the run already put it back', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lta-restored-'));
    try {
        const file = path.join(dir, 'desktop.json');
        const backup = path.join(dir, 'desktop.json.bak');
        writeFileSync(backup, '{"reportStats":true}');
        writeFileSync(file, '{"reportStats":true,"changedByTheOwnerSince":true}');
        const r = await restoreConfig(
            { backup, configPath: file, restored: true },
            { lister: async () => [] }
        );
        assert.deepEqual([r.ok, r.written], [true, false]);
        assert.match(r.detail, /already put desktop\.json back/);
        assert.equal(readFileSync(file, 'utf8'), '{"reportStats":true,"changedByTheOwnerSince":true}');
        // Not restored by the run (null, or a mismatch): the backup is replayed.
        const again = await restoreConfig(
            { backup, configPath: file, restored: null },
            { lister: async () => [] }
        );
        assert.equal(again.written, true);
        assert.equal(readFileSync(file, 'utf8'), '{"reportStats":true}');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Second review of #542, finding F: the code Receive half of the leftover
// rule, and the order "mark changed, then set", had no test. Reverting either
// left every suite green.
test("a code Receive that finds an earlier audit's folder in its save field never takes it for the owner's, and marks the field changed before the set", async () => {
    const out = tmp();
    try {
        const LEFT = 'C:\\Temp\\lta\\20261012-200000-shipped-default\\cells\\S-DIR-C2D\\attempt-1\\out';
        const receiver = (over, values) => {
            const state = {
                values: { [STRINGS.saveDirPlaceholder]: values },
                texts: ['READY', 'Enter a code or link, then click Receive.'],
                buttons: ['SEND', 'RECEIVE', 'Browse', 'Receive'],
            };
            state.onClick = (name, opts) => {
                if (sameText(name, 'Receive') && opts.after === STRINGS.codePlaceholder)
                    state.texts = ['ACTIVE', STRINGS.connecting, 'KEEP THIS WINDOW OPEN. CLOSING IT CANCELS THE TRANSFER.'];
            };
            const made = legWith(
                { role: 'receiver', input: 'code', code: 'olive-tiger-castle', outDir: 'C:\\out\\a1', ...over },
                state
            );
            return { ...made, state };
        };

        // No record anywhere: the leftover goes back to the app's default.
        let r = receiver({ build: { launch: 'portable', path: 'x' } }, LEFT);
        await r.leg.start();
        assert.equal(r.leg.saveDir.original, '', 'not the leftover');
        assert.equal(r.leg.saveDir.leftover, LEFT);
        assert.ok(r.leg.notes.some((n) => n.includes('an earlier audit\'s own folder') && n.includes('goes back to empty')), r.leg.notes.join(' | '));
        await r.leg.restoreSaveDir();
        assert.equal(r.state.values[STRINGS.saveDirPlaceholder], '');
        assert.equal(r.leg.saveDir.restored, true);

        // On the Store lane the owner's own folder is kept under --out ...
        const state1 = ownerStateFor(out);
        r = receiver({ build: { launch: 'store' }, ownerState: state1 }, 'D:\\owner\\Floe');
        await r.leg.start();
        assert.equal(r.leg.saveDir.original, 'D:\\owner\\Floe');
        assert.equal(ownerStateFor(out).recall('receiveSaveDir').value, 'D:\\owner\\Floe');
        // ... and put back by a later command that finds a leftover there.
        r = receiver({ build: { launch: 'store' }, ownerState: ownerStateFor(out) }, LEFT);
        await r.leg.start();
        assert.equal(r.leg.saveDir.original, 'D:\\owner\\Floe');
        assert.equal(r.leg.saveDir.leftover, LEFT);
        assert.equal(r.leg.saveDir.recalled, true);
        await r.leg.restoreSaveDir();
        assert.equal(r.state.values[STRINGS.saveDirPlaceholder], 'D:\\owner\\Floe');

        // A portable exe has a profile of its own: its field is never kept as
        // the owner's, and the Store record is never read for it.
        r = receiver({ build: { launch: 'portable', path: 'x' }, ownerState: ownerStateFor(out) }, 'E:\\portable profile');
        await r.leg.start();
        assert.equal(ownerStateFor(out).recall('receiveSaveDir').value, 'D:\\owner\\Floe');
        r = receiver({ build: { launch: 'portable', path: 'x' }, ownerState: ownerStateFor(out) }, LEFT);
        await r.leg.start();
        assert.equal(r.leg.saveDir.original, '');
        assert.equal(r.leg.saveDir.recalled, false);

        // The set's answer can be lost after the value has landed. The field
        // is marked changed before the call, so the stop still puts it back.
        r = receiver({ build: { launch: 'portable', path: 'x' } }, 'D:\\owner\\Floe');
        const set = r.driver.setValue.bind(r.driver);
        r.driver.setValue = async (placeholder, value, opts) => {
            const answer = await set(placeholder, value, opts);
            if (placeholder === STRINGS.saveDirPlaceholder && value === 'C:\\out\\a1')
                throw Object.assign(new Error('helper timeout after 30000 ms'), { reason: 'timeout' });
            return answer;
        };
        await assert.rejects(r.leg.start(), /helper timeout/);
        assert.equal(r.state.values[STRINGS.saveDirPlaceholder], 'C:\\out\\a1', 'the value landed');
        assert.equal(r.leg.saveDir.changed, true, 'and the leg knows it has something to put back');
        r.driver.setValue = set;
        await r.leg.restoreSaveDir();
        assert.equal(r.state.values[STRINGS.saveDirPlaceholder], 'D:\\owner\\Floe');
    } finally {
        dropLegs(/./);
        rmSync(out, { recursive: true, force: true });
    }
});

// Third review of #542: no test executed P9, the probe that types into the
// code Receive folder and puts it back, and it runs in the first command of
// a session. With its restore changed to write the raw read back, every
// suite stayed green.
test('P9 on fakes: the folder goes back to what the owner had, and a folder an earlier audit left there never does', async () => {
    const dir = tmp();
    // One window for both launches of the probe: the field outlives a close,
    // as the app's own remembered folder does.
    const windowWith = (value) => {
        const win = { value, sets: [], open: false };
        win.client = {
            log() {},
            async findWindow() {
                win.open = true;
                return { hwnd: 4242, pid: 0, exe: 'C:\\bogus\\floe-desktop.exe', minimized: false, visible: true };
            },
            async waitTree() {
                return { ready: true };
            },
            async readText() {
                return { texts: [], count: 0 };
            },
            async retry() {
                return {};
            },
            async request(cmd, params = {}) {
                if (!win.open) throw Object.assign(new Error('not-a-window'), { reason: 'not-a-window' });
                if (cmd === 'foreground-check') return { foreground: false, idleSeconds: 999 };
                if (cmd === 'get-value') return { value: win.value, matchedBy: 'name' };
                if (cmd === 'set-value') {
                    const before = win.value;
                    win.value = params.value;
                    win.sets.push(params.value);
                    return { before, after: params.value, matchedBy: 'name' };
                }
                return {};
            },
            async capture() {
                return { path: null };
            },
            async closeWindow() {
                win.open = false;
                return { posted: true };
            },
            async show() {
                return { wasIconic: false, iconic: false };
            },
            async close() {
                return null;
            },
        };
        return win;
    };
    const p9 = (win, out) =>
        probe({
            probe: 'P9',
            build: { launch: 'portable', path: 'C:\\bogus\\floe-desktop.exe' },
            scratch: dir,
            out,
            allowForeground: true,
            uia: win.client,
            lister: NO_PROCS,
            launcher: async () => ({ child: null, pid: null }),
            shellMenu: new ShellMenuGuard({ platform: 'linux' }),
            monitor: 'off',
            infra: INFRA_NOWHERE,
        });
    try {
        const out = path.join(dir, 'out');
        const typed = path.join(out, 'p9-save-dir');

        // The owner's own folder: typed over, put back, still there after a
        // relaunch.
        const own = windowWith('D:\\owner\\Floe');
        const a = await p9(own, out);
        assert.equal(a.verdict, 'restored-across-relaunch', JSON.stringify(a));
        assert.deepEqual(own.sets, [typed, 'D:\\owner\\Floe']);
        assert.equal(own.value, 'D:\\owner\\Floe');
        assert.equal(a.detail.original, 'D:\\owner\\Floe');
        assert.equal(a.detail.leftover, undefined);

        // A probe that died between its set and its restore left its own
        // folder in the field. That is not what goes back.
        const left = windowWith(typed);
        const b = await p9(left, out);
        assert.deepEqual(left.sets, [typed, '']);
        assert.equal(left.value, '', "the app's default, not the audit's folder");
        assert.equal(b.detail.leftover, typed);
        assert.equal(b.detail.original, '');
        assert.equal(b.verdict, 'restored-across-relaunch');
        assert.ok(b.notes.some((n) => n.includes("an earlier audit's own folder")), b.notes.join(' | '));
    } finally {
        dropLegs(/./);
        rmSync(dir, { recursive: true, force: true });
    }
});
