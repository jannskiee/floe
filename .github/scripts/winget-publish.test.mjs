// Tests for winget-publish.mjs: whole runs against an in-memory GitHub, the
// shape of gh's replies as recorded on 2026-12-22, the command line, and what
// the script shares with .goreleaser.yml and .github/workflows/release.yml.
// Run: node --test ".github/scripts/*.test.mjs"
//
// The step runs once per release, after everything else of it is public, so
// these tests are the only check it gets before it counts.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    COMMITTER,
    FORK,
    MANIFESTS,
    PACKAGE,
    PATIENCE,
    SOURCE,
    UPSTREAM,
    WAITS,
    archivesOf,
    blobSha,
    branchOf,
    folderOf,
    main,
    parseReply,
    readManifests,
    retryable,
    run,
    viaGh,
} from './winget-publish.mjs';

const ROOT = new URL('../../', import.meta.url);
const SCRIPT = fileURLToPath(new URL('winget-publish.mjs', import.meta.url));
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8').replace(/\r\n?/g, '\n');
const V = '1.12.13';
const NAMES = MANIFESTS.map(([, name]) => name);
const [, INSTALLER, LOCALE] = NAMES;
const TEMPLATE = '## Description\n\n- [ ] Signed the CLA\n';
const TIMED_OUT = { status: 403, message: 'Timed out validating the rule' };
const NOT_FOUND = { status: 404, message: 'Not Found' };
const NO_SHA = { status: 422, message: 'Invalid request. "sha" wasn\'t supplied' };
const LABEL = `jannskiee:${branchOf(V)}`;
const PULL = { html_url: 'https://github.com/microsoft/winget-pkgs/pull/7', state: 'open', merged_at: null, head: { label: LABEL } };

// The release's Windows archives. Any other name would do for the tests.
const ARCHIVES = ['arm64', 'amd64'].map((arch) => {
    const name = `floe_${V}_windows_${arch}.zip`;
    return { name, sha256: createHash('sha256').update(name).digest('hex') };
});

// A folder as GoReleaser leaves it, removed when the test ends.
function folder(t, { version = V, names = NAMES, archives = ARCHIVES } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'winget-publish-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const file of names) {
        const lines = [`# ${file}`, `PackageIdentifier: ${PACKAGE}`, `PackageVersion: ${version}`];
        for (const { name, sha256 } of file === INSTALLER ? archives : []) {
            lines.push(`    InstallerUrl: https://github.com/${SOURCE}/releases/download/v${version}/${name}`);
            lines.push(`    InstallerSha256: ${sha256}`);
        }
        writeFileSync(join(dir, file), `${lines.join('\n')}\n`);
    }
    return dir;
}

// The parts of GitHub the script talks to. fails is a list of answers that go
// wrong: each takes the next request that matches it, and with kept the write
// happens although the answer says otherwise.
function github({ released = true, branch = false, files = {}, pulls = [], fails = [] } = {}) {
    const hub = { branch, files: new Map(Object.entries(files)), pulls: [...pulls], writes: [], asked: [], sent: [] };
    const pending = [...fails];
    const ok = (data, status = 200) => ({ status, data, message: '' });
    const no = (status, message) => ({ status, data: null, message });

    function answer(method, path, body) {
        const ref = `repos/${FORK}/git/ref/heads/`;
        if (method === 'GET') {
            if (path === `repos/${SOURCE}/releases/tags/v${V}`) {
                const assets = [{ name: 'checksums.txt', digest: 'sha256:0' }];
                assets.push(...ARCHIVES.map(({ name, sha256 }) => ({ name, digest: `sha256:${sha256}` })));
                return released ? ok({ assets }) : no(404, 'Not Found');
            }
            if (path === `repos/${FORK}`) return ok({ default_branch: 'trunk' });
            if (path === `${ref}trunk`) return ok({ object: { sha: 'fork-trunk' } });
            if (path === `${ref}${branchOf(V)}`) return hub.branch ? ok({ object: { sha: 'x' } }) : no(404, 'Not Found');
            const file = new RegExp(`^repos/${FORK}/contents/(.+)\\?ref=${branchOf(V)}$`).exec(path)?.[1];
            if (file) {
                const held = hub.branch && hub.files.get(file);
                return held ? ok({ sha: blobSha(Buffer.from(held)) }) : no(404, 'Not Found');
            }
            if (path === `repos/${UPSTREAM}/pulls?state=all&head=${LABEL}`) return ok(hub.pulls);
            if (path === `repos/${UPSTREAM}/contents/.github/PULL_REQUEST_TEMPLATE.md`) {
                return ok({ content: Buffer.from(TEMPLATE).toString('base64') });
            }
        }
        if (method === 'POST' && path === `repos/${FORK}/git/refs`) {
            if (hub.branch) return no(422, 'Reference already exists');
            hub.branch = true;
            return ok({}, 201);
        }
        if (method === 'PUT' && path.startsWith(`repos/${FORK}/contents/`)) {
            const file = path.slice(`repos/${FORK}/contents/`.length);
            assert.equal(body.branch, branchOf(V));
            const held = hub.files.get(file);
            // GitHub refuses to replace a file whose current sha it is not told.
            if (held && !body.sha) return no(NO_SHA.status, NO_SHA.message);
            if (held && body.sha !== blobSha(Buffer.from(held))) return no(409, `${file} does not match ${body.sha}`);
            hub.files.set(file, Buffer.from(body.content, 'base64').toString('utf8'));
            return ok({}, held ? 200 : 201);
        }
        if (method === 'POST' && path === `repos/${UPSTREAM}/pulls`) {
            if (hub.pulls.some((pull) => pull.head.label === LABEL)) {
                return no(422, `Validation Failed: A pull request already exists for ${LABEL}`);
            }
            hub.pulls.push(PULL);
            return ok(PULL, 201);
        }
        throw new Error(`the script asked for something unexpected: ${method} ${path}`);
    }

    hub.call = (method, path, body) => {
        hub.asked.push(`${method} ${path}`);
        const i = pending.findIndex((f) => f.method === method && path.includes(f.path));
        const fail = i >= 0 ? pending.splice(i, 1)[0] : null;
        if (!fail || fail.kept) {
            const reply = answer(method, path, body);
            if (method !== 'GET' && reply.status < 300) {
                hub.writes.push(`${method} ${path}`);
                hub.sent.push(body);
            }
            if (!fail) return reply;
        }
        return { data: null, ...fail };
    };
    return hub;
}

async function publish(t, hub, { dir = folder(t), check } = {}) {
    const waits = [];
    const lines = [];
    const wait = async (seconds) => void waits.push(seconds);
    const log = (line) => void lines.push(line);
    const result = await main({ version: V, dir, check, call: hub.call, wait, log }).then(
        (missing) => ({ missing }),
        (err) => ({ err })
    );
    return { ...result, waits, lines };
}

const WRITES = [
    `POST repos/${FORK}/git/refs`,
    ...NAMES.map((name) => `PUT repos/${FORK}/contents/${folderOf(V)}/${name}`),
    `POST repos/${UPSTREAM}/pulls`,
];
const RELEASE = `releases/tags/v${V}`;
const BRANCH = `git/ref/heads/${branchOf(V)}`;

// ------------------------------------------------------------------ whole runs

test('a release makes the branch, adds the three files and opens one pull request, in that order', async (t) => {
    const hub = github();
    const dir = folder(t);
    const { missing, waits } = await publish(t, hub, { dir });

    assert.deepEqual([missing, waits], [[], []]);
    assert.deepEqual(hub.writes, WRITES);
    // Nothing is written before the release and the pull requests were read.
    assert.deepEqual(hub.asked.slice(0, 2), [
        `GET repos/${SOURCE}/${RELEASE}`,
        `GET repos/${UPSTREAM}/pulls?state=all&head=${LABEL}`,
    ]);

    const [ref, ...rest] = hub.sent;
    assert.deepEqual(ref, { ref: `refs/heads/floe-${V}`, sha: 'fork-trunk' });
    assert.deepEqual(
        rest.slice(0, 3).map((b) => [b.message, b.committer, 'sha' in b]),
        ['version', 'installer', 'locale'].map((part) => [`New version: jannskiee.floe ${V}: add ${part}`, COMMITTER, false])
    );
    for (const name of NAMES) {
        assert.equal(hub.files.get(`${folderOf(V)}/${name}`), readFileSync(join(dir, name), 'utf8'));
    }
    assert.deepEqual(rest[3], {
        title: `New version: jannskiee.floe ${V}`,
        head: LABEL,
        base: 'master',
        body: `${TEMPLATE}\n###### Manifests generated by [GoReleaser](https://goreleaser.com)`,
    });
});

test('the refusal that failed v1.12.12 is waited out in both of its wordings, and the release finishes', async (t) => {
    for (const message of ['Timed out validating the rule', 'The rule did not run because of a timeout']) {
        const hub = github({ fails: [{ method: 'PUT', path: LOCALE, status: 403, message }] });
        const { missing, waits, lines } = await publish(t, hub);

        assert.deepEqual([missing, waits], [[], [10]]);
        assert.deepEqual(hub.writes, WRITES);
        assert.ok(lines.some((l) => l.startsWith(`${LOCALE}: `) && l.endsWith(`403 ${message}. Trying again in 10 s.`)));
    }
});

test('a write whose answer was lost is found, not made again', async (t) => {
    for (const [what, fail] of [
        ['the branch', { method: 'POST', path: 'git/refs' }],
        ['a file', { method: 'PUT', path: LOCALE }],
        ['the pull request', { method: 'POST', path: '/pulls' }],
    ]) {
        for (const lost of [{ status: 502, message: '' }, { status: 0, message: 'connection reset' }]) {
            const hub = github({ fails: [{ ...fail, ...lost, kept: true }] });
            const { missing, waits } = await publish(t, hub);
            assert.deepEqual([missing, waits], [[], WAITS.slice(0, 1)], what);
            assert.deepEqual(hub.writes, WRITES, what);
        }
    }
});

test('"already exists" from a write GitHub had kept counts as done', async (t) => {
    // The look before the second try is answered from a copy that is still old.
    const hub = github({
        fails: [
            { method: 'POST', path: 'git/refs', status: 502, message: '', kept: true },
            { method: 'GET', path: BRANCH, ...NOT_FOUND },
            { method: 'GET', path: BRANCH, ...NOT_FOUND },
        ],
    });
    const { missing } = await publish(t, hub);
    assert.deepEqual(missing, []);
    assert.deepEqual(hub.writes, WRITES);
});

test('a file GitHub had kept is found on a later look, not refused or made again', async (t) => {
    // Its answer was lost, and the look before the second try still says 404.
    const path = `${folderOf(V)}/${LOCALE}`;
    const hub = github({
        fails: [
            { method: 'PUT', path: LOCALE, status: 502, message: '', kept: true },
            { method: 'GET', path, ...NOT_FOUND },
            { method: 'GET', path, ...NOT_FOUND },
        ],
    });
    const { missing, waits, lines } = await publish(t, hub);
    assert.deepEqual([missing, waits], [[], WAITS.slice(0, 2)]);
    assert.deepEqual(hub.writes, WRITES);
    assert.ok(lines.includes(`${LOCALE}: already there`));
});

test('any other refusal ends the run at once, with nothing after it', async (t) => {
    for (const refusal of [
        { status: 401, message: 'Bad credentials' },
        { status: 403, message: 'Resource not accessible by personal access token' },
        { status: 404, message: 'Not Found' },
        { status: 422, message: 'Validation Failed' },
    ]) {
        const hub = github({ fails: [{ method: 'PUT', path: LOCALE, ...refusal }] });
        const { err, waits } = await publish(t, hub);
        assert.match(err.message, new RegExp(`^${LOCALE.replaceAll('.', '\\.')}: PUT .*: ${refusal.status} ${refusal.message}$`));
        assert.deepEqual([waits, hub.writes], [[], WRITES.slice(0, 3)]);
    }

    // A look that is refused is not a look that found nothing.
    const hub = github({ fails: [{ method: 'GET', path: BRANCH, status: 401, message: 'Bad credentials' }] });
    const { err, waits } = await publish(t, hub);
    assert.match(err.message, /^branch floe-1\.12\.13: GET .*: 401 Bad credentials$/);
    assert.deepEqual([waits, hub.writes], [[], []]);
});

test('a computer without gh, or without a login, is not waited for', async (t) => {
    const call = () => {
        throw new Error('gh is not installed');
    };
    const { err, waits } = await publish(t, { call });
    assert.equal(err.message, `release v${V}: gh is not installed`);
    assert.deepEqual(waits, []);
});

test('it gives up after the last wait, and a second run adds only what is missing', async (t) => {
    const tries = WAITS.length + 1;
    const hub = github({ fails: Array.from({ length: tries }, () => ({ method: 'PUT', path: LOCALE, ...TIMED_OUT })) });
    const dir = folder(t);
    const first = await publish(t, hub, { dir });
    assert.match(first.err.message, /403 Timed out validating the rule$/);
    assert.deepEqual(first.waits, WAITS);
    assert.equal(hub.asked.filter((a) => a === WRITES[3]).length, tries);
    assert.deepEqual(hub.writes, WRITES.slice(0, 3));

    const second = await publish(t, hub, { dir });
    assert.deepEqual(second.missing, []);
    assert.deepEqual(hub.writes, WRITES);

    const third = await publish(t, hub, { dir });
    assert.deepEqual(third.missing, []);
    assert.deepEqual(hub.writes, WRITES, 'a finished release writes nothing');
});

test('one run waits a quarter of an hour at most, however many steps need it', async (t) => {
    const slow = (method, path) => Array.from({ length: WAITS.length }, () => ({ method, path, ...TIMED_OUT }));
    const hub = github({ fails: [...slow('POST', 'git/refs'), ...slow('PUT', LOCALE)] });
    const { err, waits } = await publish(t, hub);
    assert.match(err.message, /403 Timed out validating the rule$/);
    assert.deepEqual(waits, [...WAITS, ...WAITS.slice(0, 4)]);
    const sum = waits.reduce((a, b) => a + b);
    assert.ok(sum <= PATIENCE && sum + WAITS[4] > PATIENCE, `${sum} s`);
});

test('GitHub is left alone for as long as it asks', async (t) => {
    const limit = { method: 'PUT', path: LOCALE, status: 403, message: 'You have exceeded a secondary rate limit' };
    const hub = github({ fails: [{ ...limit, after: 60 }, { ...limit, after: 90 }] });
    const { missing, waits } = await publish(t, hub);
    assert.deepEqual([missing, waits], [[], [60, 90]]);

    // Longer than a run may wait, so it ends at once.
    const far = await publish(t, github({ fails: [{ ...limit, after: 3600 }] }));
    assert.match(far.err.message, /secondary rate limit$/);
    assert.deepEqual(far.waits, []);
});

test('left to itself it waits for real, and in seconds', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const hub = github({ fails: [{ method: 'GET', path: RELEASE, status: 502, message: '' }] });
    const done = main({ version: V, dir: folder(t), call: hub.call, log: () => {} });
    await turn();
    t.mock.timers.tick(WAITS[0] * 1000 - 1);
    await turn();
    assert.equal(hub.asked.length, 1);
    t.mock.timers.tick(1);
    assert.deepEqual(await done, []);
});

test('where there is a pull request nothing is written, whatever its state', async (t) => {
    for (const [pull, says] of [
        [PULL, 'open'],
        [{ ...PULL, state: 'closed', merged_at: '2026-12-15T03:47:40Z' }, 'merged'],
        [{ ...PULL, state: 'closed' }, 'closed'],
    ]) {
        const hub = github({ pulls: [pull] });
        const { missing, lines } = await publish(t, hub);
        assert.deepEqual([missing, hub.writes], [[], []]);
        assert.equal(lines.at(-1), `pull request: ${pull.html_url} (${says})`);
    }
});

test("somebody else's pull request is not taken for ours", async (t) => {
    const hub = github({ pulls: [{ ...PULL, head: { label: 'somebody:their-app-0.1.2' } }] });
    const { missing } = await publish(t, hub);
    assert.deepEqual(missing, []);
    assert.deepEqual(hub.writes, WRITES);
});

test('a pull request opens without the template when microsoft/winget-pkgs has none', async (t) => {
    const hub = github({ fails: [{ method: 'GET', path: 'PULL_REQUEST_TEMPLATE', ...NOT_FOUND }] });
    const { missing, waits } = await publish(t, hub);
    assert.deepEqual([missing, waits], [[], []]);
    assert.equal(hub.sent.at(-1).body, '###### Manifests generated by [GoReleaser](https://goreleaser.com)');
});

test('a file that is there with other content is replaced, also after a look at an old copy', async (t) => {
    const path = `${folderOf(V)}/${LOCALE}`;
    const dir = folder(t);
    for (const fails of [[], [{ method: 'GET', path, status: 200, message: '', data: { sha: 'of-an-older-copy' } }]]) {
        const hub = github({ branch: true, files: { [path]: 'an older try' }, fails });
        const { missing, waits, lines } = await publish(t, hub, { dir });
        assert.deepEqual([missing, waits], [[], WAITS.slice(0, fails.length)]);
        assert.equal(hub.files.get(path), readFileSync(join(dir, LOCALE), 'utf8'));
        assert.ok(lines.includes(`${LOCALE}: replaced`));
    }
});

test('--check names what is missing and writes nothing', async (t) => {
    const dir = folder(t);
    const empty = github();
    const none = await publish(t, empty, { dir, check: true });
    assert.deepEqual(none.missing, [`branch floe-${V}`, ...NAMES, 'pull request']);
    assert.deepEqual(empty.writes, []);

    const partial = github({ fails: [{ method: 'PUT', path: LOCALE, status: 401, message: 'Bad credentials' }] });
    await publish(t, partial, { dir });
    const before = [...partial.writes];
    const some = await publish(t, partial, { dir, check: true });
    assert.deepEqual(some.missing, [LOCALE, 'pull request']);
    assert.deepEqual(partial.writes, before);

    // An open pull request does not hide a file that differs.
    const changed = github({ pulls: [PULL], branch: true, files: { [`${folderOf(V)}/${LOCALE}`]: 'changed by hand' } });
    assert.deepEqual((await publish(t, changed, { dir, check: true })).missing, NAMES);
});

// --------------------------------------------------------------- what it refuses

test('the manifests of another attempt are refused before anything is written', async (t) => {
    const [first, second] = ARCHIVES;
    for (const [archives, names] of [
        [[first, { ...second, sha256: 'f'.repeat(64) }], second.name],
        // Each hash is in the release, but on the other archive.
        [
            [
                { ...first, sha256: second.sha256 },
                { ...second, sha256: first.sha256 },
            ],
            `${first.name} and ${second.name}`,
        ],
    ]) {
        const dir = folder(t, { archives });
        for (const check of [false, true]) {
            const hub = github();
            const { err, waits } = await publish(t, hub, { dir, check });
            assert.equal(
                err.message,
                `release v${V} holds no ${names} with the hash in these manifests, so they come from another attempt`
            );
            assert.deepEqual([waits, hub.writes], [[], []]);
        }
    }
});

test('a release GitHub does not show yet is looked for again, for about a minute', async (t) => {
    const late = { method: 'GET', path: RELEASE, ...NOT_FOUND };
    const soon = await publish(t, github({ fails: [late, late] }));
    assert.deepEqual([soon.missing, soon.waits], [[], [10, 20]]);

    const draft = github({ released: false });
    const never = await publish(t, draft);
    assert.match(never.err.message, /^release v1\.12\.13: GET .*: 404 Not Found$/);
    assert.deepEqual([never.waits, draft.writes], [[10, 20, 40], []]);

    const looked = await publish(t, github({ released: false }), { check: true });
    assert.match(looked.err.message, /404 Not Found$/);
    assert.deepEqual(looked.waits, []);
});

test('only the three manifests of one release version are published', (t) => {
    assert.equal(readManifests(V, folder(t)).length, 3);
    assert.throws(() => readManifests(V, folder(t, { names: NAMES.slice(0, 2) })), /nothing else/);
    assert.throws(() => readManifests(V, folder(t, { names: [...NAMES, 'notes.txt'] })), /nothing else/);
    assert.throws(() => readManifests(V, folder(t, { names: [] })), /holds nothing$/);
    assert.throws(() => readManifests(V, join(folder(t), 'not-there')), /holds nothing$/);
    assert.throws(() => readManifests(V, folder(t, { version: '1.12.130' })), /not a manifest of 1\.12\.13$/);
    for (const version of ['', 'v1.12.13', '1.12', '1.12.14-SNAPSHOT-1f68878', '1.12.13/..']) {
        assert.throws(() => readManifests(version, folder(t)), /not a release version/);
    }
});

// The installer manifest of 1.12.12, as GoReleaser wrote it and winget has it.
const PUBLISHED = `# This file was generated by GoReleaser. DO NOT EDIT.
# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.12.0.schema.json
PackageIdentifier: jannskiee.floe
PackageVersion: 1.12.12
InstallerLocale: en-US
InstallerType: zip
ReleaseDate: "2026-12-15"
Installers:
  - Architecture: arm64
    NestedInstallerType: portable
    NestedInstallerFiles:
      - RelativeFilePath: floe.exe
        PortableCommandAlias: floe
    InstallerUrl: https://github.com/jannskiee/floe/releases/download/v1.12.12/floe_1.12.12_windows_arm64.zip
    InstallerSha256: 9a035497fc106d44f18ba11bbf71c8be9a4e1e629d0075efb801e9e03c55a1f9
    UpgradeBehavior: uninstallPrevious
  - Architecture: x64
    NestedInstallerType: portable
    NestedInstallerFiles:
      - RelativeFilePath: floe.exe
        PortableCommandAlias: floe
    InstallerUrl: https://github.com/jannskiee/floe/releases/download/v1.12.12/floe_1.12.12_windows_amd64.zip
    InstallerSha256: bfe15e64cb7331d78c38f12ead2ca9ddeb7f2dd7314245a64d4f5ca61cfa7304
    UpgradeBehavior: uninstallPrevious
ManifestType: installer
ManifestVersion: 1.12.0
`;

test('the archives are read from the installer manifest, each with its hash', () => {
    const expected = [
        {
            name: 'floe_1.12.12_windows_arm64.zip',
            digest: 'sha256:9a035497fc106d44f18ba11bbf71c8be9a4e1e629d0075efb801e9e03c55a1f9',
        },
        {
            name: 'floe_1.12.12_windows_amd64.zip',
            digest: 'sha256:bfe15e64cb7331d78c38f12ead2ca9ddeb7f2dd7314245a64d4f5ca61cfa7304',
        },
    ];
    assert.deepEqual(archivesOf('1.12.12', PUBLISHED), expected);
    assert.deepEqual(archivesOf('1.12.12', PUBLISHED.replaceAll('\n', '\r\n')), expected);

    for (const [version, manifest] of [
        ['1.12.13', PUBLISHED],
        ['1.12.12', PUBLISHED.replace(/InstallerUrl/g, 'Url')],
        ['1.12.12', PUBLISHED.replace(/^ +InstallerSha256: bfe1.*\n/m, '')],
        ['1.12.12', PUBLISHED.replace('github.com/jannskiee/floe', 'example.com/jannskiee/floe')],
    ]) {
        assert.throws(() => archivesOf(version, manifest), /does not send winget to the archives of v1\.12\.1[23]$/);
    }
});

test('a folder it will not publish costs no request', async (t) => {
    const hub = github();
    const { err } = await publish(t, hub, { dir: folder(t, { version: '1.12.12' }) });
    assert.match(err.message, /not a manifest of/);
    assert.deepEqual(hub.asked, []);
});

// ------------------------------------------------------------------- gh's replies

const headers = (status, ...more) =>
    [`HTTP/2.0 ${status}\nContent-Type: application/json; charset=utf-8`, ...more, 'X-Xss-Protection: 0', '', ''].join('\r\n');

test("gh's replies are read by their status line", () => {
    assert.deepEqual(parseReply(`${headers('200 OK')}{"object":{"sha":"a"}}`), {
        status: 200,
        data: { object: { sha: 'a' } },
        message: '',
        after: 0,
    });
    const message = (status, body, stderr) => parseReply(`${headers(status)}${body}`, stderr).message;
    assert.equal(message('404 Not Found', '{"message":"Not Found","status":"404"}', 'gh: Not Found (HTTP 404)'), 'Not Found');
    assert.equal(
        message('422 Unprocessable Entity', '{"message":"Validation Failed","errors":[{"message":"A pull request already exists for jannskiee:floe-1."}]}'),
        'Validation Failed: A pull request already exists for jannskiee:floe-1'
    );
    assert.equal(
        message('422 Unprocessable Entity', '{"message":"Validation Failed","errors":[{"resource":"PullRequest","field":"head","code":"invalid"}]}'),
        'Validation Failed: PullRequest head invalid'
    );
    assert.equal(
        message('422 Unprocessable Entity', '{"message":"Invalid request.\\n\\n\\"sha\\" wasn\'t supplied."}'),
        NO_SHA.message,
        'on one line'
    );
    assert.deepEqual(parseReply(`${headers('502 Bad Gateway')}<html>\n\n</html>`), { status: 502, data: null, message: '', after: 0 });
});

test('no answer, and one that was cut off, are told apart from a refusal', () => {
    const none = (message) => ({ status: 0, data: null, message, after: 0 });
    assert.deepEqual(
        parseReply('', 'Get "https://api.github.com/": proxyconnect tcp: refused\nmore'),
        none('Get "https://api.github.com/": proxyconnect tcp: refused')
    );
    assert.deepEqual(parseReply(''), none('gh said nothing'));
    // It was carried out, so the next look finds what it made.
    assert.deepEqual(parseReply(`${headers('201 Created')}{"html_url":"https://git`), none('the answer was cut off'));
    assert.deepEqual(parseReply('HTTP/2.0 200 OK\n'), none('the answer was cut off'));
});

test('how long GitHub asks to be left alone', () => {
    const limited = '{"message":"You have exceeded a secondary rate limit."}';
    assert.equal(parseReply(`${headers('403 Forbidden', 'Retry-After: 90')}${limited}`).after, 90);
    assert.equal(parseReply(`${headers('403 Forbidden')}${limited}`).after, 60);
    assert.equal(parseReply(`${headers('429 Too Many Requests')}{}`).after, 60);
    assert.equal(parseReply(`${headers('503 Service Unavailable', 'retry-after: 30')}{}`).after, 30);
    assert.equal(parseReply(`${headers('403 Forbidden')}{"message":"Timed out validating the rule."}`).after, 0);
    // A header, not a line of the body.
    assert.equal(parseReply(`${headers('503 Service Unavailable')}<html>\nretry-after: 5\n</html>`).after, 0);
});

test('only an answer that means "not now" is asked again', () => {
    for (const reply of [
        { status: 0, message: 'connection reset' },
        { status: 429, message: '' },
        { status: 500, message: '' },
        { status: 503, message: '' },
        TIMED_OUT,
        // Seen on 2026-12-14, on another project's upload to its own fork.
        { status: 403, message: 'The rule did not run because of a timeout' },
        { status: 403, message: 'You have exceeded a secondary rate limit' },
        { status: 404, message: 'Branch floe-1.12.13 not found' },
        { status: 409, message: 'manifests/a.yaml does not match 0123' },
        NO_SHA,
        { status: 422, message: 'Validation Failed: PullRequest head invalid' },
        { status: 422, message: 'Validation Failed: No commits between master and jannskiee:floe-1.12.13' },
    ]) {
        assert.equal(retryable(reply), true, `${reply.status} ${reply.message}`);
    }
    for (const reply of [
        { status: 401, message: 'Bad credentials' },
        { status: 403, message: 'Must have admin rights to Repository' },
        { status: 403, message: 'Resource not accessible by personal access token' },
        NOT_FOUND,
        { status: 422, message: 'Validation Failed' },
    ]) {
        assert.equal(retryable(reply), false, `${reply.status} ${reply.message}`);
    }
});

test('gh is asked for the headers too, and a body goes in on stdin', () => {
    const asked = [];
    const gh = (result) => (...args) => {
        asked.push(args);
        return result;
    };
    const made = { status: 0, stdout: `${headers('201 Created')}{"ref":"r"}`, stderr: '' };
    assert.deepEqual(viaGh('POST', 'repos/a/b', { ref: 'r' }, gh(made)), { status: 201, data: { ref: 'r' }, message: '', after: 0 });
    viaGh('GET', 'repos/a/b', undefined, gh(made));
    const [[file, args, options], [, second]] = asked;
    assert.equal(file, 'gh');
    assert.deepEqual(args, ['api', '-i', '-X', 'POST', 'repos/a/b', '--input', '-']);
    assert.deepEqual(second, ['api', '-i', '-X', 'GET', 'repos/a/b']);
    assert.equal(options.input, '{"ref":"r"}');
    assert.equal(options.encoding, 'utf8');
    // GitHub ends a request itself after 10 s, so a longer one is a dead line,
    // and a page of pull requests is half a megabyte.
    assert.ok(options.timeout > 10_000 && options.timeout <= 60_000);
    assert.ok(options.maxBuffer >= 8 * 1024 * 1024);

    const dead = { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    assert.deepEqual(viaGh('GET', 'x', undefined, gh(dead)), { status: 0, data: null, message: 'spawnSync gh ETIMEDOUT', after: 0 });
    const offline = { status: 1, stdout: '', stderr: 'error connecting to api.github.com\ncheck your internet connection' };
    assert.equal(viaGh('GET', 'x', undefined, gh(offline)).message, 'error connecting to api.github.com');
    const absent = { status: null, stdout: null, stderr: null, error: Object.assign(new Error('spawnSync gh ENOENT'), { code: 'ENOENT' }) };
    assert.throws(() => viaGh('GET', 'x', undefined, gh(absent)), /gh is not installed/);
    assert.throws(() => viaGh('GET', 'x', undefined, gh({ status: 4, stdout: '', stderr: '' })), /gh has no login/);
});

test("a file's hash is the one git gives it", () => {
    // git hash-object of an empty file, and of "hello\n".
    assert.equal(blobSha(Buffer.from('')), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    assert.equal(blobSha(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

// ------------------------------------------------------------- the command line

test('--check counts wherever it stands, and a missing part is exit code 1', async (t) => {
    const hub = github();
    const dir = folder(t);
    const command = (...argv) => run(argv, { call: hub.call, log: () => {}, complain: assert.fail });
    for (const argv of [['--check', V, dir], [V, '--check', dir], [V, dir, '--check']]) {
        assert.equal(await command(...argv), 1);
        assert.deepEqual(hub.writes, []);
    }
    assert.equal(await command(V, dir), 0);
    assert.deepEqual(hub.writes, WRITES);
    assert.equal(await command('--check', V, dir), 0);
});

test('a command line it does not know costs no request, and says why on one line', async (t) => {
    const hub = github();
    const dir = folder(t);
    for (const [argv, why] of [
        [[], /usage: /],
        [[V, dir, 'more'], /usage: /],
        [['--chek', V, dir], /'--chek'/],
        [['v1.12.13', dir], /not a release version: "v1\.12\.13"/],
    ]) {
        for (const actions of [true, false]) {
            const said = [];
            assert.equal(await run(argv, { actions, call: hub.call, complain: (line) => said.push(line) }), 1);
            assert.ok(said[0].startsWith(`${actions ? '::error::' : ''}winget is not finished. `), said[0]);
            assert.match(said[0], why);
            assert.doesNotMatch(said[0], /[\r\n]/);
        }
    }
    assert.deepEqual(hub.asked, []);
});

test('started as a program it runs, also through a link to its folder', (t) => {
    const dir = folder(t, { names: [] });
    const start = (script, args, GITHUB_ACTIONS = '') => {
        const { status, stderr } = spawnSync(process.execPath, [script, ...args], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, GITHUB_ACTIONS },
        });
        return [status, stderr.replaceAll('\\', '/').split(/\r?\n/)[0]];
    };

    // With no folder named it reads the one GoReleaser writes to, which is not
    // here, so it ends before any request.
    const missing = `winget is not finished. dist/winget/manifests/j/jannskiee/floe/${V} should hold`;
    const [status, said] = start(SCRIPT, [V], 'true');
    assert.equal(status, 1);
    assert.ok(said.startsWith(`::error::${missing}`), said);
    assert.ok(start(SCRIPT, ['--check', V])[1].startsWith(missing));

    // On a copy, so that nothing which follows the link can reach the checkout.
    mkdirSync(join(dir, 'real'));
    copyFileSync(SCRIPT, join(dir, 'real', 'winget-publish.mjs'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'), 'junction');
    try {
        assert.deepEqual(start(join(dir, 'link', 'winget-publish.mjs'), ['--check', 'nope']), [
            1,
            'winget is not finished. not a release version: "nope"'.replaceAll('\\', '/'),
        ]);
    } finally {
        unlinkSync(join(dir, 'link'));
    }
});

// ------------------------------------------- .goreleaser.yml and release.yml

test('the names and numbers a release depends on', () => {
    assert.deepEqual(
        { PACKAGE, SOURCE, FORK, UPSTREAM, COMMITTER, WAITS, PATIENCE, branch: branchOf(V), folder: folderOf(V) },
        {
            PACKAGE: 'jannskiee.floe',
            SOURCE: 'jannskiee/floe',
            FORK: 'jannskiee/winget-pkgs',
            UPSTREAM: 'microsoft/winget-pkgs',
            COMMITTER: { name: 'goreleaserbot', email: 'bot@goreleaser.com' },
            WAITS: [10, 20, 40, 80, 160, 300],
            PATIENCE: 900,
            branch: 'floe-1.12.13',
            folder: 'manifests/j/jannskiee/floe/1.12.13',
        }
    );
});

test('GoReleaser writes the manifests and leaves the upload to this script', () => {
    const config = read('.goreleaser.yml');
    const block = /^winget:\n((?:[ ].*\n|\n)+)/m.exec(config)?.[1];
    assert.ok(block, '.goreleaser.yml has a winget block');
    assert.match(block, /^ {4}skip_upload: true$/m);
    assert.match(block, /^ {4}package_identifier: jannskiee\.floe$/m);
    // Without a repository name GoReleaser skips the block, manifests included.
    assert.match(block, /^ {4}repository:\n {6}owner: jannskiee\n {6}name: winget-pkgs$/m);
    // Each of these moves or renames a file this script looks for, or brings
    // back the upload.
    assert.doesNotMatch(block, /^ *(path|default_locale|additional_locales|pull_request|token):/m);
    assert.doesNotMatch(config, /^dist:/m);
});

test('release.yml runs the script after GoReleaser, in the same job, and keeps the files of a run that failed', () => {
    const flow = read('.github/workflows/release.yml');
    const jobs = flow.slice(flow.indexOf('\njobs:\n')).match(/^ {2}[\w-]+:$/gm);
    assert.deepEqual(jobs, ['  goreleaser:'], 'one job, so one approval, and the manifests are still on its disk');
    assert.match(flow, /^ {4}environment: release$/m);
    // What a run waits, and as long again for GoReleaser and for dead lines.
    const minutes = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(flow)[1]);
    assert.ok(minutes * 60 >= 2 * PATIENCE);

    // Word for word without the comments and the pinned version, because an if,
    // a continue-on-error or another folder would each change what a failed
    // release looks like, and only a release would show it.
    const steps = flow.split(/\n(?= {6}- )/).map((step) =>
        step
            .split('\n')
            .filter((line) => !/^\s*(#|$)/.test(line))
            .map((line) => line.replace(/^ {6}/, '').replace(/@[0-9a-f]{40} # \S+$/, '@pinned'))
    );
    const goreleaser = steps.findIndex((lines) => lines.includes('  uses: goreleaser/goreleaser-action@pinned'));
    assert.ok(steps[goreleaser].includes('    args: release --clean'));
    assert.deepEqual(steps.slice(goreleaser + 1), [
        [
            '- name: Publish to winget',
            '  if: ${{ !cancelled() }}',
            '  run: node .github/scripts/winget-publish.mjs "${GITHUB_REF_NAME#v}"',
            '  env:',
            '    GH_TOKEN: ${{ secrets.TAP_GITHUB_TOKEN }}',
        ],
        [
            '- name: Keep the winget manifests of a failed run',
            '  if: failure() || cancelled()',
            '  uses: actions/upload-artifact@pinned',
            '  with:',
            '    name: winget-manifests-${{ github.run_attempt }}',
            '    path: dist/winget',
            '    if-no-files-found: ignore',
        ],
    ]);
});
