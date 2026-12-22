// The winget step of a release: what release.yml does once GoReleaser has
// published. It adds the three manifests GoReleaser wrote to a branch of
// jannskiee/winget-pkgs and opens the pull request against
// microsoft/winget-pkgs, as GoReleaser did itself up to v1.12.12.
// Tests: winget-publish.test.mjs beside this file, run by ci.yml's Repo
// guardrails job.
//
// On 2026-12-15 GitHub answered v1.12.12's third manifest with "403 Timed out
// validating the rule". GoReleaser retries a lost connection, 429, 5xx and a
// rate limit, but not that 403 (read in v2.17.1 and in v2.20.6), so the run
// failed with the GitHub release, Homebrew and Scoop already out. Nothing could
// run it again: a published release is locked, and GoReleaser stops at the
// first asset that exists. The same file went through by hand two minutes
// later.
//
// Rules the code below keeps, each with a reason:
// - Every step looks before it writes. A request GitHub carried out although
//   its answer was lost is then not made twice, and a second run finishes what
//   the first one left.
// - Only an answer that means "not now" is asked again (retryable). Any other
//   refusal ends the run at once, because waiting does not change it.
// - Nothing is written before the release is seen to hold the archives these
//   manifests name. Every attempt of a release builds archives of its own, so
//   the manifests of another attempt carry the hashes of archives nobody can
//   download.
// - Requests go through gh, which takes the token from GH_TOKEN in the workflow
//   and from the maintainer's own login by hand, so this file never holds one.
//
// By hand, when the step gave up: its run keeps the manifests as the artifact
// winget-manifests-<attempt>, and <folder> is the one inside it that holds the
// three files (manifests/j/jannskiee/floe/1.12.13).
//   node .github/scripts/winget-publish.mjs --check 1.12.13 <folder>  only looks
//   node .github/scripts/winget-publish.mjs 1.12.13 <folder>

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const PACKAGE = 'jannskiee.floe';
export const SOURCE = 'jannskiee/floe';
export const FORK = 'jannskiee/winget-pkgs';
export const UPSTREAM = 'microsoft/winget-pkgs';
export const UPSTREAM_BRANCH = 'master';

// The identity GoReleaser commits with, so the commits Microsoft reviews look
// the way GoReleaser's own did.
export const COMMITTER = Object.freeze({ name: 'goreleaserbot', email: 'bot@goreleaser.com' });

// The three files of one version, each with the word its commit message uses.
export const MANIFESTS = [
    ['version', `${PACKAGE}.yaml`],
    ['installer', `${PACKAGE}.installer.yaml`],
    ['locale', `${PACKAGE}.locale.en-US.yaml`],
];

// Seconds before each further try of one step, about ten minutes in all. They
// grow as GoReleaser's own do.
export const WAITS = [10, 20, 40, 80, 160, 300];

// What a whole run waits at most. GoReleaser takes two to three minutes, so the
// step still ends by itself, and says why, inside the job's 30.
export const PATIENCE = 15 * 60;

export const branchOf = (version) => `floe-${version}`;
export const folderOf = (version) => `manifests/j/${PACKAGE.replace('.', '/')}/${version}`;

// The hash git gives a file's content, which is what GitHub answers as its sha.
export const blobSha = (content) =>
    createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

// Exactly the three files, each naming this version. A snapshot build's version
// and a folder of another release both stop here, before any request.
export function readManifests(version, dir) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a release version: ${JSON.stringify(version)}`);
    const wanted = MANIFESTS.map(([, name]) => name).sort();
    const held = existsSync(dir) ? readdirSync(dir).sort() : [];
    if (held.join() !== wanted.join()) {
        throw new Error(`${dir} should hold ${wanted.join(', ')} and nothing else, and holds ${held.join(', ') || 'nothing'}`);
    }
    return MANIFESTS.map(([part, name]) => {
        const content = readFileSync(join(dir, name));
        if (!content.toString('utf8').split(/\r?\n/).includes(`PackageVersion: ${version}`)) {
            throw new Error(`${join(dir, name)} is not a manifest of ${version}`);
        }
        return { part, name, content, path: `${folderOf(version)}/${name}`, sha: blobSha(content) };
    });
}

// The archives the installer manifest sends winget to, with the hash it expects
// of each, written the way GitHub writes an asset's digest.
export function archivesOf(version, manifest) {
    const from = `https://github.com/${SOURCE}/releases/download/v${version}/`;
    const urls = manifest.match(/^ *InstallerUrl:/gm) ?? [];
    const pairs = [...manifest.matchAll(/^ *InstallerUrl: (\S+)\r?\n *InstallerSha256: ([0-9a-f]{64})\r?$/gim)];
    if (!pairs.length || pairs.length !== urls.length || pairs.some(([, url]) => !url.startsWith(from))) {
        throw new Error(`the installer manifest does not send winget to the archives of v${version}`);
    }
    return pairs.map(([, url, sha256]) => ({ name: url.slice(from.length), digest: `sha256:${sha256.toLowerCase()}` }));
}

// gh api -i prints the status line, the headers, an empty line and the body. It
// prints nothing there when no answer came, and says why on stderr.
export function parseReply(stdout, stderr = '') {
    const text = stdout.replace(/\r\n/g, '\n');
    const status = Number(/^HTTP\/\S+ (\d{3})/.exec(text)?.[1] ?? 0);
    const none = (message) => ({ status: 0, data: null, message, after: 0 });
    if (!status) return none(stderr.trim().split(/\r?\n/)[0] || 'gh said nothing');
    const end = text.indexOf('\n\n');
    let data = null;
    try {
        data = JSON.parse(text.slice(end + 2));
    } catch {
        // A gateway's HTML page, or no body: the status is all there is. Every
        // request made here is answered with JSON when it worked, so a success
        // without it was cut off.
        if (status < 300) return none('the answer was cut off');
    }
    const details = Array.isArray(data?.errors)
        ? data.errors.map((e) => e?.message ?? [e?.resource, e?.field, e?.code].filter(Boolean).join(' '))
        : [];
    // On one line, because release.yml shows it in an annotation, which ends at
    // the first line break.
    const message = [data?.message, ...details].filter(Boolean).join(': ').replace(/\s+/g, ' ').replace(/\.$/, '');
    // How many seconds GitHub asks to be left alone, read from retry-after. A
    // rate limit without that header gets a minute, the least GitHub's docs ask
    // for (docs.github.com, "Rate limits for the REST API").
    const named = Number(/^retry-after: *(\d+)$/im.exec(text.slice(0, end))?.[1] ?? 0);
    const after = named || (status === 429 || (status === 403 && /rate limit/i.test(message)) ? 60 : 0);
    return { status, data, message, after };
}

export function viaGh(method, path, body, spawn = spawnSync) {
    const args = ['api', '-i', '-X', method, path];
    if (body) args.push('--input', '-');
    const run = spawn('gh', args, {
        input: body ? JSON.stringify(body) : '',
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
    });
    // No gh, or a gh with no login (its exit code 4), is not an answer to wait
    // for.
    if (run.error?.code === 'ENOENT') throw new Error('gh is not installed');
    if (run.status === 4) throw new Error('gh has no login: GH_TOKEN is not set');
    return parseReply(run.stdout ?? '', run.stderr || run.error?.message);
}

// The refusals that waiting changes. GitHub's push rules ran out of time (it
// says so in two ways: "Timed out validating the rule" and "The rule did not
// run because of a timeout"), or it wants a pause. Or it answered from a copy
// older than this run's last write, which the next try's look clears up: a
// branch, a head or commits it does not see yet, or a file whose sha it was not
// told. A 409 is that too, for another content's sha. It is also how a rule
// that says no can answer, and then the wait is lost and nothing else.
const NOT_NOW = {
    403: /timed out|timeout|rate limit/i,
    404: /^branch \S+ not found/i,
    422: /"sha" wasn't supplied|head invalid|no commits between/i,
};
export const retryable = ({ status, message }) =>
    [0, 409, 429].includes(status) || status >= 500 || Boolean(NOT_NOW[status]?.test(message));

const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

// Publishes one version, or with check only says what is missing. Returns the
// names of the missing parts, so an empty list means winget has everything.
export async function main({ version, dir, check = false, call = viaGh, wait = pause, log = console.log }) {
    const manifests = readManifests(version, dir);
    const archives = archivesOf(version, manifests.find(({ part }) => part === 'installer').content.toString('utf8'));
    const branch = branchOf(version);
    const head = `${FORK.split('/')[0]}:${branch}`;
    const title = `New version: ${PACKAGE} ${version}`;
    const missing = [];
    let waited = 0;

    const request = (method, path, body) => {
        const reply = call(method, path, body);
        if (reply.status >= 200 && reply.status < 300) return reply.data;
        const said = `${reply.status || 'no answer'} ${reply.message}`.trim();
        throw Object.assign(new Error(`${method} ${path}: ${said}`), { reply });
    };
    const look = (path) => {
        try {
            return request('GET', path);
        } catch (err) {
            if (err.reply?.status === 404) return null;
            throw err;
        }
    };

    // Runs one step again for as long as GitHub's answer means "not now".
    async function patiently(what, step, notNow = retryable) {
        for (let tries = 0; ; tries++) {
            try {
                return step();
            } catch (err) {
                const seconds = Math.max(WAITS[tries] ?? Infinity, err.reply?.after ?? 0);
                if (!err.reply || waited + seconds > PATIENCE || !notNow(err.reply, tries)) {
                    throw new Error(`${what}: ${err.message}`, { cause: err });
                }
                log(`${what}: ${err.message}. Trying again in ${seconds} s.`);
                waited += seconds;
                await wait(seconds);
            }
        }
    }

    // One thing winget needs on GitHub. find answers what is there, or nothing;
    // make makes it. Both run again on each try, so a write that went through
    // without an answer is found instead of repeated.
    const ensure = (what, find, make) =>
        patiently(what, () => {
            const there = find();
            if (there) return log(`${what}: ${there}`);
            if (check) {
                missing.push(what);
                return log(`${what}: missing, or not the same`);
            }
            try {
                return log(`${what}: ${make()}`);
            } catch (err) {
                // The same lost answer, met before GitHub's reads have caught up.
                if (err.reply?.status !== 422 || !/already exists/i.test(err.reply.message)) throw err;
                return log(`${what}: already there`);
            }
        });

    // GoReleaser published it a few seconds ago, so a release that is not seen
    // yet is looked for again, though for about a minute only: after a GoReleaser
    // that failed early there is a draft or nothing, and GitHub answers 404 here
    // for both.
    const released = await patiently(
        `release v${version}`,
        () => request('GET', `repos/${SOURCE}/releases/tags/v${version}`),
        (reply, tries) => retryable(reply) || (reply.status === 404 && !check && tries < 3)
    );
    const strangers = archives.filter((a) => !released.assets.some((b) => a.name === b.name && a.digest === b.digest));
    if (strangers.length) {
        const names = strangers.map(({ name }) => name).join(' and ');
        throw new Error(`release v${version} holds no ${names} with the hash in these manifests, so they come from another attempt`);
    }
    log(`release v${version}: holds the archives these manifests name`);

    // Whatever its state: one that Microsoft merged or somebody closed is not
    // opened a second time. Read by its own label, because a filter GitHub
    // ignores answers with everybody's pull requests.
    const findPull = () => {
        const pulls = request('GET', `repos/${UPSTREAM}/pulls?state=all&head=${head}`);
        const ours = pulls.find((pull) => pull.head.label === head);
        return ours && `${ours.html_url} (${ours.merged_at ? 'merged' : ours.state})`;
    };
    // It is opened last, so where there is one the files are in, and one that
    // was changed on it by hand stays as it is.
    const opened = !check && (await patiently('pull request', findPull));
    if (opened) {
        log(`pull request: ${opened}`);
        return missing;
    }

    // From the fork's own default branch, as GoReleaser did. Catching the fork up
    // with microsoft/winget-pkgs first takes the workflow scope, which the token
    // does not have: every run from v1.12.1 to v1.12.12 logged that as a
    // warning.
    await ensure(
        `branch ${branch}`,
        () => look(`repos/${FORK}/git/ref/heads/${branch}`) && 'already there',
        () => {
            const { default_branch: from } = request('GET', `repos/${FORK}`);
            const { object } = request('GET', `repos/${FORK}/git/ref/heads/${from}`);
            request('POST', `repos/${FORK}/git/refs`, { ref: `refs/heads/${branch}`, sha: object.sha });
            return `made from ${from}`;
        }
    );

    for (const { part, name, path, content, sha } of manifests) {
        let old;
        await ensure(
            name,
            () => {
                old = look(`repos/${FORK}/contents/${path}?ref=${branch}`)?.sha;
                return old === sha && 'already there';
            },
            () => {
                request('PUT', `repos/${FORK}/contents/${path}`, {
                    message: `${title}: add ${part}`,
                    content: content.toString('base64'),
                    branch,
                    committer: COMMITTER,
                    ...(old && { sha: old }),
                });
                return old ? 'replaced' : 'added';
            }
        );
    }

    await ensure('pull request', findPull, () => {
        const template = look(`repos/${UPSTREAM}/contents/.github/PULL_REQUEST_TEMPLATE.md`);
        const body = [
            template ? Buffer.from(template.content, 'base64').toString('utf8').trimEnd() : '',
            '###### Manifests generated by [GoReleaser](https://goreleaser.com)',
        ];
        return request('POST', `repos/${UPSTREAM}/pulls`, {
            title,
            head,
            base: UPSTREAM_BRANCH,
            body: body.filter(Boolean).join('\n\n'),
        }).html_url;
    });

    return missing;
}

// The command line, answering with the exit code: 1 when something is missing
// or went wrong.
export async function run(argv, { actions = Boolean(process.env.GITHUB_ACTIONS), complain = console.error, ...github } = {}) {
    try {
        const { values, positionals } = parseArgs({
            args: argv,
            options: { check: { type: 'boolean' } },
            allowPositionals: true,
        });
        if (positionals.length < 1 || positionals.length > 2) {
            throw new Error('usage: node .github/scripts/winget-publish.mjs [--check] X.Y.Z [folder with the three files]');
        }
        const [version, dir = join('dist/winget', folderOf(version))] = positionals;
        const missing = await main({ version, dir, check: values.check, ...github });
        return missing.length ? 1 : 0;
    } catch (err) {
        // On the run's own page when it is a workflow's, and plain by hand.
        complain(`${actions ? '::error::' : ''}winget is not finished. ${err.message}`);
        complain('The GitHub release, Homebrew and Scoop do not depend on this step. The header of');
        complain('.github/scripts/winget-publish.mjs says how to finish winget by hand.');
        return 1;
    }
}

// Both sides through realpath, as in ship-it's wait-ci.mjs: from a checkout
// reached through a symlink or a Windows junction the two differ, so nothing
// would run and the exit code would say that all is well.
function realPath(path) {
    try {
        return realpathSync(path).toLowerCase();
    } catch {
        return path;
    }
}
if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
    process.exitCode = await run(process.argv.slice(2));
}
