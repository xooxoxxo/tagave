import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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

/** GitHub with releases, tags, one branch and the tap, as far as release.mjs uses it. */
function fakeGithub({ onMain = true, refuseTarget = false, failUpload = null } = {}) {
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
      if (method === 'DELETE') {
        state.releases = state.releases.filter((r) => r.id !== Number(m[1]));
        return json(null, 204);
      }
      if (method === 'PATCH') {
        const sent = JSON.parse(body);
        if (refuseTarget && sent.target_commitish) return json({ message: 'Not Found' }, 404);
        Object.assign(byId(m[1]), sent);
        state.tags[sent.tag_name] ??= sent.target_commitish;
      }
      return json(byId(m[1]));
    }
    if ((m = /^\/git\/ref\/tags\/(.+)$/.exec(path))) return state.tags[m[1]] ? json({ object: { type: 'commit', sha: state.tags[m[1]] } }) : json({}, 404);
    if (path === `/compare/main...${COMMIT}`) return json({ status: onMain ? 'behind' : 'diverged' });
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

test('publish: the same files, tagged at the built commit; again only checks', async () => {
  const { gh, state } = fakeGithub();
  await draft(gh, REPO, release(), TAG);
  const assets = structuredClone(state.releases[0].assets);
  await publish(gh, REPO, TAG, temp());
  const [done] = state.releases;
  assert.deepEqual([done.draft, done.prerelease, done.make_latest], [false, true, 'false']);
  assert.deepEqual(state.tags, { [TAG]: COMMIT });
  assert.deepEqual(done.assets.map((a) => a.digest), assets.map((a) => a.digest));
  state.changes = [];
  await publish(gh, REPO, TAG, temp());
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
    await assert.rejects(publish(gh, REPO, TAG, temp()), message);
    assert.deepEqual(state.changes, [], String(message));
  }
});

test('publish: a refused tag names the command, and a pushed tag is used', async () => {
  const { gh, state } = fakeGithub({ refuseTarget: true });
  await draft(gh, REPO, release(), TAG);
  await assert.rejects(publish(gh, REPO, TAG, temp()), new RegExp(`git push origin ${COMMIT}:refs/tags/${TAG}`));
  assert.equal(state.releases[0].draft, true);
  state.tags[TAG] = COMMIT;
  await publish(gh, REPO, TAG, temp());
  assert.equal(state.releases[0].draft, false);
});

test('publish: a CLI release as latest is an error', async () => {
  const { gh, state } = fakeGithub();
  await draft(gh, REPO, release(), TAG);
  state.latest = TAG;
  await assert.rejects(publish(gh, REPO, TAG, temp()), /now the latest release/);
});

test('tap: new, same, newer, older and pre-release', async () => {
  const { gh, state } = fakeGithub();
  await tap(gh, release('cli-v0.9.0'), 'cli-v0.9.0');
  assert.match(state.tap, /version "0\.9\.0"/);
  state.changes = [];
  assert.match(await tap(gh, release('cli-v0.9.0'), 'cli-v0.9.0'), /already/);
  assert.match(await tap(gh, release('cli-v0.11.0-rc.1'), 'cli-v0.11.0-rc.1'), /stays/);
  assert.deepEqual(state.changes, []);
  await tap(gh, release('cli-v0.10.0'), 'cli-v0.10.0');
  assert.match(state.tap, /version "0\.10\.0"/);
  await assert.rejects(tap(gh, release('cli-v0.9.0'), 'cli-v0.9.0'), /newer than 0\.9\.0/);
});

test('notes: Homebrew only where the tap has it', () => {
  assert.match(releaseBody({ tag: TAG, commit: COMMIT }), /brew install/);
  assert.doesNotMatch(releaseBody({ tag: 'cli-v0.1.0-rc.1', commit: COMMIT }), /brew install/);
});
