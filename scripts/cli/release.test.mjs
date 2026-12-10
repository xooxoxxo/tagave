import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as script from './release.mjs';
import {
  ARCHIVES, FILES, MARK, check, draft, finalManifest, finishFormula, finishInstaller, github, publish, releaseBody, tap, versionOf, workspaceVersion,
} from './release.mjs';

const REPO = 'xooxoxxo/tagave';
const TAG = 'cli-v0.1.0';
const COMMIT = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const temp = () => mkdtempSync(join(tmpdir(), 'cli-release-'));

/** A folder with a complete release. */
function release(tag = TAG, salt = '') {
  const folder = temp();
  const url = `https://github.com/${REPO}/releases/download/${tag}`;
  const files = Object.fromEntries(ARCHIVES.map((name) => [name, `${name}${salt}`]));
  files['release.json'] = JSON.stringify({ tag, commit: COMMIT });
  files['tagave.rb'] = `  version "${versionOf(tag)}"\n${ARCHIVES.map((name) => `      url "${url}/${name}"\n      sha256 "${sha256(files[name])}"\n`).join('')}`;
  files['tagave-installer.sh'] = `ARTIFACT_DOWNLOAD_URLS="${url}"\n${ARCHIVES.map((name) => `_checksum_value="${sha256(files[name])}"\n`).join('')}`;
  files['sha256.sum'] = Object.entries(files).map(([name, text]) => `${sha256(text)}  ${name}\n`).join('');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  return folder;
}

/** The checksum that is typed in to publish a folder. */
const sumsOf = (folder) => sha256(readFileSync(join(folder, 'sha256.sum')));
const SUMS = sumsOf(release());

/** What a run of one of the scripts says, with nothing but `env` set. */
function run(file, args, env) {
  const command = file.endsWith('.sh') ? 'bash' : process.execPath;
  const { status, stdout, stderr } = spawnSync(command, [fileURLToPath(new URL(file, import.meta.url)), ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  return { status, said: stdout + stderr };
}

/** Stands in for verify(): records what was asked for. */
function verifier(error) {
  const calls = [];
  const verify = (repo, folder, commit) => {
    calls.push([repo, commit]);
    if (error) throw new Error(error);
  };
  return { verify, calls };
}
const { verify } = verifier();

/** GitHub with releases, tags, one branch and the tap, as far as release.mjs uses it. */
function fakeGithub(options = {}) {
  const { refuseTarget = false, failUpload = null, failDelete = false, failTap = false, onPublish, attestations = {} } = options;
  const state = { releases: [], tags: {}, latest: 'v0.43.0', tap: null, changes: [], next: 1 };
  const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
  async function fetch(url, { method, body, headers }) {
    assert.equal(headers.Authorization, 'Bearer t');
    const { pathname, searchParams } = new URL(url);
    if (method !== 'GET') state.changes.push(`${method} ${pathname}`);
    const path = pathname.replace(`/repos/${REPO}`, '');
    const byId = (id) => state.releases.find((r) => r.id === Number(id));
    let m;
    if (pathname === '/repos/xooxoxxo/homebrew-tap/contents/Formula/tagave.rb') {
      if (method === 'GET') return state.tap === null ? json({}, 404) : json({ sha: 'old', content: Buffer.from(state.tap).toString('base64') });
      if (failTap) return json({ message: 'Resource not accessible' }, 403);
      const sent = JSON.parse(body);
      assert.equal(sent.sha, state.tap === null ? undefined : 'old');
      state.tap = Buffer.from(sent.content, 'base64').toString();
      return json({});
    }
    if (path === '') return json({ default_branch: 'main' });
    if (path === '/releases' && method === 'GET') return json(searchParams.get('page') === '1' ? state.releases : []);
    if (path === '/releases') {
      const made = { assets: [], ...JSON.parse(body), id: state.next++, html_url: 'https://example.test' };
      made.upload_url = `https://uploads.example.test/repos/${REPO}/releases/${made.id}/assets{?name,label}`;
      state.releases.push(made);
      return json(made, 201);
    }
    if (path === '/releases/latest') return json({ tag_name: state.latest });
    if ((m = /^\/releases\/assets\/(\d+)$/.exec(path))) return new Response(state.releases.flatMap((r) => r.assets).find((a) => a.id === Number(m[1])).data);
    if ((m = /^\/releases\/(\d+)\/assets$/.exec(path))) {
      const name = searchParams.get('name');
      if (name === failUpload) return json({}, 502);
      byId(m[1]).assets.push({ id: state.next++, name, state: 'uploaded', data: body, digest: `sha256:${sha256(body)}` });
      return json({}, 201);
    }
    if ((m = /^\/releases\/(\d+)$/.exec(path))) {
      if (method === 'DELETE' && failDelete) return json({}, 503);
      if (method === 'DELETE') {
        state.releases = state.releases.filter((r) => r.id !== Number(m[1]));
        return json(null, 204);
      }
      if (method === 'PATCH') {
        const sent = JSON.parse(body);
        if (refuseTarget && sent.target_commitish) return json({ message: 'Not Found' }, 404);
        Object.assign(byId(m[1]), sent);
        state.tags[sent.tag_name] ??= sent.target_commitish;
        onPublish?.(byId(m[1]));
      }
      return json(byId(m[1]));
    }
    if ((m = /^\/git\/ref\/tags\/(.+)$/.exec(path))) return state.tags[m[1]] ? json({ object: { type: 'commit', sha: state.tags[m[1]] } }) : json({}, 404);
    if ((m = /^\/attestations\/sha256:(.+)$/.exec(path))) {
      if (!attestations[m[1]]) return json({}, 404);
      return json({ attestations: attestations[m[1]].map((s) => ({ bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(s)).toString('base64') } } })) });
    }
    if (path === `/compare/main...${COMMIT}`) return json({ status: options.onMain ?? true ? 'behind' : 'diverged' });
    throw new Error(`unexpected ${method} ${url}`);
  }
  return { state, gh: github('t', { fetch }) };
}

test('tags', () => {
  assert.equal(versionOf(TAG), '0.1.0');
  assert.equal(versionOf('cli-v0.1.0-rc.1'), '0.1.0-rc.1');
  for (const bad of ['v0.1.0', '0.1.0', 'cli-v0.1', 'cli-v0.1.0 ', 'cli-v0.1.0/../x', 'cli-v0.1.0\n', '', undefined]) {
    assert.throws(() => versionOf(bad), /not a CLI tag/, JSON.stringify(bad));
  }
});

test('the version comes from Cargo.toml, and the README installs it', () => {
  const cargo = '[workspace]\nversion = "9.9.9"\n[workspace.package]\nversion = "0.2.0"\n\n[profile.dist]\n';
  const readme = `https://github.com/${REPO}/releases/download/cli-v0.2.0/tagave-installer.sh`;
  assert.deepEqual(workspaceVersion(cargo, readme), { version: '0.2.0', tag: 'cli-v0.2.0' });
  assert.throws(() => workspaceVersion(cargo, readme.replace('0.2.0', '0.1.0')), /README/);
  assert.equal(workspaceVersion(cargo.replace('0.2.0', '0.2.0-rc.1'), '').tag, 'cli-v0.2.0-rc.1');
  workspaceVersion(readFileSync(new URL('../../cli/Cargo.toml', import.meta.url), 'utf8'), readFileSync(new URL('../../cli/README.md', import.meta.url), 'utf8'));
});

test('the release profile unwinds and has no debug assertions', () => {
  const cargo = readFileSync(new URL('../../cli/Cargo.toml', import.meta.url), 'utf8');
  assert.match(cargo, /^\[profile\.dist\]$/m);
  assert.doesNotMatch(cargo, /^\s*(panic|debug-assertions)\s*=/m);
});

test('dist gets our tag and the final checksums', () => {
  const plan = {
    releases: [{ app_version: '0.1.0', hosting: { github: { artifact_download_path: '/xooxoxxo/tagave/releases/download/v0.1.0' } } }],
    artifacts: Object.fromEntries(ARCHIVES.map((name) => [name, {}])),
  };
  const sums = Object.fromEntries(ARCHIVES.map((name) => [name, sha256(name)]));
  const out = finalManifest(plan, TAG, sums);
  assert.equal(out.releases[0].hosting.github.artifact_download_path, `/${REPO}/releases/download/${TAG}`);
  assert.equal(out.artifacts[ARCHIVES[0]].checksums.sha256, sums[ARCHIVES[0]]);
  assert.throws(() => finalManifest(plan, 'cli-v0.2.0', sums), /does not plan/);
});

test('installer and formula: a changed dist output is an error', () => {
  assert.equal(finishInstaller('x\ndownload_binary_and_run_installer "$@" || exit 1\n\n', 'END\n'), 'x\nEND\n');
  assert.throws(() => finishInstaller('x\n', 'END\n'), /last line/);
  const formula = '  license "AGPL-3.0-only"\n\n  def install\n\n    install_binary_aliases!\n  end\n';
  assert.match(finishFormula(formula), /depends_on "alsa-lib"[^]*--set-rpath/);
  // :sonoma also takes 14.0 and 14.1: the formula stops before installing there
  assert.match(finishFormula(formula), /def install\n {4}if OS\.mac\? && MacOS\.full_version < "14\.2"\n {6}odie "tagave needs macOS 14\.2 or later[^"]*"\n {4}end\n/);
  assert.throws(() => finishFormula(formula.replace('def install', 'def install!')), /has changed/);
  assert.throws(() => finishFormula(formula.replace('AGPL', 'GPL')), /has changed/);
});

test('check: complete, and every kind of mismatch', () => {
  assert.equal(check(release(), TAG).commit, COMMIT);
  const broken = (change) => {
    const folder = release();
    change(folder);
    return () => check(folder, TAG);
  };
  assert.throws(() => check(release(), 'cli-v0.2.0'), /not for 0\.2\.0/);
  assert.throws(broken((f) => unlinkSync(join(f, ARCHIVES[2]))), /missing: tagave-x86_64-apple/);
  assert.throws(broken((f) => writeFileSync(join(f, 'more.txt'), '')), /does not belong there: more\.txt/);
  assert.throws(broken((f) => writeFileSync(join(f, ARCHIVES[0]), 'other')), /does not match sha256\.sum/);
  assert.throws(broken((f) => writeFileSync(join(f, 'sha256.sum'), '')), /unreadable/);
  assert.throws(broken((f) => writeFileSync(join(f, 'sha256.sum'), `${sha256('')}  x\n`)), /does not list/);
  // Archives and sums that agree with each other, but not with the formula.
  assert.throws(broken((f) => {
    const old = sha256(readFileSync(join(f, ARCHIVES[0])));
    writeFileSync(join(f, ARCHIVES[0]), 'other');
    writeFileSync(join(f, 'sha256.sum'), readFileSync(join(f, 'sha256.sum'), 'utf8').replace(old, sha256('other')));
  }), /tagave\.rb has another/);
});

test('draft: a pre-release draft, never latest, with every file and no tag', async () => {
  const { gh, state } = fakeGithub();
  await draft(gh, REPO, release(), TAG);
  const [made] = state.releases;
  assert.deepEqual([made.draft, made.prerelease, made.make_latest, made.target_commitish], [true, true, 'false', undefined]);
  assert.deepEqual(made.assets.map((a) => a.name).sort(), [...FILES].sort());
  assert.deepEqual(state.tags, {});
  // The server's update page reads this phrase in release notes.
  assert.doesNotMatch(made.body, /requires[- ]attention/i);
});

test('draft: again replaces its own draft only', async () => {
  const { gh, state } = fakeGithub();
  state.releases.push({ id: 900, tag_name: 'v0.44.0', draft: true, body: '', assets: [] });
  await draft(gh, REPO, release(), TAG);
  await draft(gh, REPO, release(TAG, '2'), TAG);
  assert.deepEqual(state.releases.map((r) => r.tag_name), ['v0.44.0', TAG]);
  assert.equal(String(state.releases[1].assets.find((a) => a.name === ARCHIVES[0]).data), `${ARCHIVES[0]}2`);
});

test('draft: changes nothing when published, foreign or tagged', async () => {
  for (const [existing, tags, message] of [
    [{ draft: false, body: MARK }, {}, /already published/],
    [{ draft: true, body: 'by hand' }, {}, /did not make/],
    [null, { [TAG]: COMMIT }, /already exists/],
  ]) {
    const { gh, state } = fakeGithub();
    if (existing) state.releases.push({ id: 900, tag_name: TAG, assets: [], ...existing });
    state.tags = tags;
    await assert.rejects(draft(gh, REPO, release(), TAG), message);
    assert.deepEqual(state.changes, []);
  }
});

test('draft: a failed upload keeps the old draft', async () => {
  const { gh, state } = fakeGithub({ failUpload: 'tagave.rb' });
  state.releases.push({ id: 900, tag_name: TAG, draft: true, body: MARK, assets: [] });
  await assert.rejects(draft(gh, REPO, release(), TAG), /502/);
  assert.deepEqual(state.releases.map((r) => r.id), [900]);
});

test('draft: a failed clean-up does not hide the first error', async () => {
  const { gh } = fakeGithub({ failUpload: 'tagave.rb', failDelete: true });
  await assert.rejects(draft(gh, REPO, release(), TAG), /502/);
});

test('publish: a draft built again after the test is refused', async () => {
  const { gh, state } = fakeGithub();
  const tested = release();
  await draft(gh, REPO, tested, TAG);
  // Same commit, so it passes every other check.
  const rebuilt = release(TAG, '2');
  await draft(gh, REPO, rebuilt, TAG);
  state.changes = [];
  await assert.rejects(publish(gh, REPO, TAG, sumsOf(tested), temp(), verify), /not the build that was tested/);
  assert.deepEqual(state.changes, []);
  // A published release is compared too.
  await publish(gh, REPO, TAG, sumsOf(rebuilt), temp(), verify);
  await assert.rejects(publish(gh, REPO, TAG, sumsOf(tested), temp(), verify), /not the build that was tested/);
});

test('publish: the checksum is 64 lowercase hex characters', async () => {
  const { gh, state } = fakeGithub();
  await draft(gh, REPO, release(), TAG);
  state.changes = [];
  for (const bad of [SUMS.toUpperCase(), SUMS.slice(1), `${SUMS}0`, `${SUMS}\n`, ` ${SUMS}`, `sha256:${SUMS}`, 'g'.repeat(64), '', undefined]) {
    await assert.rejects(publish(gh, REPO, TAG, bad, temp(), verify), /64 lowercase hex/, JSON.stringify(bad));
    await assert.rejects(script.preview(gh, REPO, TAG, bad), /64 lowercase hex/, JSON.stringify(bad));
  }
  assert.deepEqual(state.changes, []);
});

test('preview: tag, commit and checksum before the approval', async () => {
  const statement = (workflow, commit, name = 'sha256.sum') => ({
    predicateType: 'https://slsa.dev/provenance/v1',
    subject: [{ name, digest: { sha256: SUMS } }],
    predicate: { buildDefinition: { externalParameters: { workflow: { path: `.github/workflows/${workflow}` } }, resolvedDependencies: [{ digest: { gitCommit: commit } }] } },
  });
  const other = { predicateType: 'https://in-toto.io/attestation/release/v0.2', subject: [{ digest: { sha1: OTHER } }] };
  const { gh, state } = fakeGithub({ attestations: { [SUMS]: [other, statement('ci.yml', OTHER), statement('cli-release.yml', OTHER, 'tagave.rb'), statement('cli-release.yml', COMMIT)] } });
  const said = await script.preview(gh, REPO, TAG, SUMS);
  for (const part of [TAG, COMMIT, SUMS]) assert.ok(said.includes(part), part);
  assert.ok(!said.includes(OTHER));
  await assert.rejects(script.preview(gh, REPO, TAG, sha256('typo')), /no build has the checksum/);
  await assert.rejects(script.preview(gh, REPO, 'v0.1.0', SUMS), /not a CLI tag/);
  assert.deepEqual(state.changes, []);
});

test('publish: the same files, tagged at the built commit; again only checks', async () => {
  const { gh, state } = fakeGithub();
  await draft(gh, REPO, release(), TAG);
  const assets = structuredClone(state.releases[0].assets);
  await publish(gh, REPO, TAG, SUMS, temp(), verify);
  const [done] = state.releases;
  assert.deepEqual([done.draft, done.prerelease, done.make_latest], [false, true, 'false']);
  assert.deepEqual(state.tags, { [TAG]: COMMIT });
  assert.deepEqual(done.assets.map((a) => a.digest), assets.map((a) => a.digest));
  state.changes = [];
  await publish(gh, REPO, TAG, SUMS, temp(), verify);
  assert.deepEqual(state.changes, []);
});

test('publish: refuses and changes nothing', async () => {
  const cases = [
    [/no draft/, (s) => { s.releases = []; }],
    [/2 releases/, (s) => { s.releases.push({ ...s.releases[0], id: 901 }); }],
    [/not made by/, (s) => { s.releases[0].body = ''; }],
    [/missing: tagave\.rb/, (s) => { s.releases[0].assets = s.releases[0].assets.filter((a) => a.name !== 'tagave.rb'); }],
    [/does not match sha256\.sum/, (s) => { s.releases[0].assets[0].data = 'other'; }],
    [/GitHub has another/, (s) => { s.releases[0].assets[0].digest = 'sha256:0'; }],
    [/the tag cli-v0\.1\.0 is at b/, (s) => { s.tags[TAG] = OTHER; }],
    [/is not on main/, () => {}, { onMain: false }],
  ];
  for (const [message, change, options] of cases) {
    const { gh, state } = fakeGithub(options);
    await draft(gh, REPO, release(), TAG);
    change(state);
    state.changes = [];
    await assert.rejects(publish(gh, REPO, TAG, SUMS, temp(), verify), message);
    assert.deepEqual(state.changes, [], String(message));
  }
});

test('publish: a refused tag names the command, and a pushed tag is used', async () => {
  const { gh, state } = fakeGithub({ refuseTarget: true });
  await draft(gh, REPO, release(), TAG);
  await assert.rejects(publish(gh, REPO, TAG, SUMS, temp(), verify), new RegExp(`git push origin ${COMMIT}:refs/tags/${TAG}`));
  assert.equal(state.releases[0].draft, true);
  state.tags[TAG] = COMMIT;
  await publish(gh, REPO, TAG, SUMS, temp(), verify);
  assert.equal(state.releases[0].draft, false);
});

test('publish: a CLI release as latest is an error', async () => {
  const { gh, state } = fakeGithub();
  await draft(gh, REPO, release(), TAG);
  state.latest = TAG;
  await assert.rejects(publish(gh, REPO, TAG, SUMS, temp(), verify), /now the latest release/);
});

test('tap: new, same, newer, older and pre-release', async () => {
  const { gh, state } = fakeGithub();
  await tap(gh, REPO, release('cli-v0.9.0'), 'cli-v0.9.0', verify);
  assert.match(state.tap, /version "0\.9\.0"/);
  state.changes = [];
  assert.match(await tap(gh, REPO, release('cli-v0.9.0'), 'cli-v0.9.0', verify), /already/);
  assert.match(await tap(gh, REPO, release('cli-v0.11.0-rc.1'), 'cli-v0.11.0-rc.1', verify), /stays/);
  assert.deepEqual(state.changes, []);
  await tap(gh, REPO, release('cli-v0.10.0'), 'cli-v0.10.0', verify);
  assert.match(state.tap, /version "0\.10\.0"/);
  await assert.rejects(tap(gh, REPO, release('cli-v0.9.0'), 'cli-v0.9.0', verify), /newer than 0\.9\.0/);
});

test('tap: a formula changed by hand stays', async () => {
  const { gh, state } = fakeGithub();
  await tap(gh, REPO, release(), TAG, verify);
  state.tap += '# fixed by hand\n';
  state.changes = [];
  await assert.rejects(tap(gh, REPO, release(), TAG, verify), /has another formula for 0\.1\.0/);
  assert.deepEqual(state.changes, []);
});

test('tap: a refused push says how to finish', async () => {
  const { gh } = fakeGithub({ failTap: true });
  await assert.rejects(tap(gh, REPO, release(), TAG, verify), /403[^]*run CLI publish again with the same tag and checksum/);
});

test('notes: Homebrew only where the tap has it', () => {
  assert.match(releaseBody({ tag: TAG, commit: COMMIT }), /brew install/);
  assert.doesNotMatch(releaseBody({ tag: 'cli-v0.1.0-rc.1', commit: COMMIT }), /brew install/);
});

test('refs: main and cli-build/** only', () => {
  for (const ref of ['refs/heads/main', 'refs/heads/cli-build/0.1.0', 'refs/heads/cli-build/a/b']) assert.equal(script.isReleaseRef(ref), true, ref);
  for (const ref of ['refs/heads/main2', 'refs/heads/feat/main', 'refs/heads/cli-build/', 'refs/heads/cli-builds/x', 'refs/tags/cli-build/x', 'refs/pull/1/merge', '', undefined]) {
    assert.equal(script.isReleaseRef(ref), false, String(ref));
  }
});

test('attestations: every file, this workflow, the commit, the ref', () => {
  const answer = (ref) => JSON.stringify([{ verificationResult: { signature: { certificate: { sourceRepositoryRef: ref } } } }]);
  const folder = release();
  const calls = [];
  script.verifyAttestations(REPO, folder, COMMIT, (args) => {
    calls.push(args);
    return answer('refs/heads/cli-build/x');
  });
  assert.deepEqual(calls.map((args) => args[2]), FILES.map((name) => join(folder, name)));
  for (const args of calls) {
    assert.deepEqual(args.slice(3), [
      '--repo', REPO, '--signer-workflow', `${REPO}/.github/workflows/cli-release.yml`,
      '--source-digest', COMMIT, '--signer-digest', COMMIT, '--deny-self-hosted-runners', '--format', 'json',
    ]);
  }
  assert.throws(() => script.verifyAttestations(REPO, folder, COMMIT, () => answer('refs/heads/feat/x')), /not built from main or cli-build/);
  assert.throws(() => script.verifyAttestations(REPO, folder, COMMIT, () => '[]'), /not built from main or cli-build/);
  assert.throws(() => script.verifyAttestations(REPO, folder, COMMIT, () => { throw new Error('gh: no attestations'); }), /no valid attestation[^]*no attestations/);
});

test('publish: no attestation, nothing published', async () => {
  const { gh, state } = fakeGithub();
  await draft(gh, REPO, release(), TAG);
  state.changes = [];
  const bad = verifier('not attested');
  await assert.rejects(publish(gh, REPO, TAG, SUMS, temp(), bad.verify), /not attested/);
  assert.deepEqual(bad.calls, [[REPO, COMMIT]]);
  assert.deepEqual(state.changes, []);
});

test('publish: a published release is checked the same way', async () => {
  const options = { onMain: true };
  const { gh, state } = fakeGithub(options);
  await draft(gh, REPO, release(), TAG);
  await publish(gh, REPO, TAG, SUMS, temp(), verify);
  await assert.rejects(publish(gh, REPO, TAG, SUMS, temp(), verifier('not attested').verify), /not attested/);
  options.onMain = false;
  await assert.rejects(publish(gh, REPO, TAG, SUMS, temp(), verify), /is not on main/);
  assert.equal(state.releases[0].draft, false);
});

test('publish: files swapped while it publishes are an error', async () => {
  const { gh, state } = fakeGithub({ onPublish: (r) => { r.assets[0].digest = 'sha256:0'; } });
  await draft(gh, REPO, release(), TAG);
  await assert.rejects(publish(gh, REPO, TAG, SUMS, temp(), verify), /GitHub has another/);
  assert.equal(state.tap, null);
});

test('tap: no attestation, no push', async () => {
  const { gh, state } = fakeGithub();
  const bad = verifier('not attested');
  await assert.rejects(tap(gh, REPO, release(), TAG, bad.verify), /not attested/);
  assert.deepEqual(bad.calls, [[REPO, COMMIT]]);
  assert.deepEqual(state.changes, []);
});

test('signing refuses other refs, and names the environment when secrets are missing', () => {
  const env = { RUNNER_TEMP: temp() };
  for (const command of [['secrets'], ['keychain'], ['sign', 'a', 'b']]) {
    for (const GITHUB_REF of ['refs/heads/feat/x', 'refs/heads/cli-build/', 'refs/tags/cli-build/x', '']) {
      const { status, said } = run('./sign-macos.sh', command, { ...env, GITHUB_REF });
      assert.equal(status, 1);
      assert.match(said, /signs only from main and cli-build/, `${command} ${GITHUB_REF}`);
    }
    const { status, said } = run('./sign-macos.sh', command, { ...env, GITHUB_REF: 'refs/heads/cli-build/x' });
    assert.equal(status, 1);
    assert.match(said, /Missing secrets in the environment cli-signing: APPLE_/);
  }
});

test('a missing tap token stops before publishing', () => {
  const { status, said } = run('./release.mjs', ['tap-check', TAG], { HOMEBREW_TAP_TOKEN: '' });
  assert.equal(status, 1);
  assert.match(said, /missing secret in the environment cli-publish: HOMEBREW_TAP_TOKEN/);
});

test('a pre-release needs no tap token: the tap stays as it is', () => {
  const pre = run('./release.mjs', ['tap-check', 'cli-v0.1.0-rc.1'], { HOMEBREW_TAP_TOKEN: '' });
  assert.equal(pre.status, 0, pre.said);
  assert.match(pre.said, /pre-release: the tap is not used/);
  // the tap command still checks the folder first, with no token
  const tap = run('./release.mjs', ['tap', 'cli-v0.1.0-rc.1', temp()], { HOMEBREW_TAP_TOKEN: '' });
  assert.equal(tap.status, 1);
  assert.doesNotMatch(tap.said, /no token/);
  assert.equal(run('./release.mjs', ['tap-check'], { HOMEBREW_TAP_TOKEN: 'x' }).status, 1);
});

test('the workflows: who has an environment, a secret and write access', () => {
  const jobs = (name) => {
    const text = readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8');
    const parts = text.split(/^jobs:\n/m)[1].split(/^ {2}([a-z]+):\n/m).slice(1);
    return Object.fromEntries(parts.flatMap((part, i) => (i % 2 ? [] : [[part, parts[i + 1]]])));
  };
  const having = (all, pattern) => Object.keys(all).filter((name) => pattern.test(all[name]));
  const build = jobs('cli-release.yml');
  assert.deepEqual(Object.keys(build), ['prepare', 'build', 'sign', 'assemble', 'attest', 'draft']);
  // The 5-day crate age gate runs on the release commit before any build.
  assert.match(build.prepare, /cargo fetch --locked[^]*crate-age-check\.mjs/);
  assert.match(build.build, /^ {4}needs: prepare$/m);
  assert.deepEqual(having(build, /\$\{\{[^}]*secrets/), ['sign']);
  assert.deepEqual(having(build, /^ {4}environment: cli-signing$/m), ['sign']);
  assert.deepEqual(having(build, /environment:/), ['sign']);
  assert.deepEqual(having(build, /id-token: write/), ['attest']);
  assert.deepEqual(having(build, /attestations: write/), ['attest']);
  assert.deepEqual(having(build, /contents: write/), ['draft']);
  // Only the jobs that write a release share the group, and none is cancelled.
  const group = /^ {4}concurrency:\n {6}group: cli-release\n {6}queue: max$/m;
  assert.deepEqual(having(build, group), ['draft']);
  const all = jobs('cli-publish.yml');
  assert.deepEqual(Object.keys(all), ['preview', 'publish']);
  assert.deepEqual(having(all, group), ['publish']);
  for (const name of ['cli-release.yml', 'cli-publish.yml']) {
    assert.doesNotMatch(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'), /^concurrency:/m);
  }
  assert.doesNotMatch(all.preview, /write|\$\{\{[^}]*secrets|environment:/);
  const { publish: job } = all;
  assert.match(job, /^ {4}environment: cli-publish$/m);
  // The check for the tap token comes before anything is public.
  assert.deepEqual([...job.matchAll(/release\.mjs (\S+)/g)].map((m) => m[1]), ['tap-check', 'publish', 'tap']);
  const steps = job.split(/^ {6}- /m);
  assert.deepEqual(steps.filter((step) => /\$\{\{[^}]*secrets/.test(step)).map((step) => /release\.mjs (\S+)/.exec(step)?.[1]), ['tap-check', 'tap']);
});
