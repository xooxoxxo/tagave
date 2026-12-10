#!/usr/bin/env node
// The parts of a tagave CLI release that are not building or signing.
// .github/workflows/cli-release.yml and cli-publish.yml run it.
//
//   release.mjs version                     version and tag, for $GITHUB_OUTPUT
//   release.mjs assemble <archives> <out>   installer, formula and checksums for the four archives
//   release.mjs check <folder> <tag>        is the folder a complete release
//   release.mjs draft <folder>              a draft release with the folder's files
//   release.mjs preview <tag> <sums>        what publish would publish, for the run's summary
//   release.mjs publish <tag> <sums> <folder>
//                                           download the draft, check it, publish it
//   release.mjs tap-check <tag>             can the tap be reached (not for a pre-release)
//   release.mjs tap <tag> <folder>          put the folder's formula into the tap
//
// <sums> is the SHA-256 of the tested build's sha256.sum. That file lists every
// other file of the release, so one value stands for all of them.
//
// draft, preview, publish and tap need GITHUB_TOKEN, the tap commands
// HOMEBREW_TAP_TOKEN.
// publish and tap first check every file's attestation with gh.
// Both repositories come from GITHUB_REPOSITORY and TAP below.
//
// Plain Node (22+, global fetch), no npm dependencies.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CLI = fileURLToPath(new URL('../../cli/', import.meta.url));
const INSTALLER_END = fileURLToPath(new URL('./installer-end.sh', import.meta.url));
const DIST_LAST_LINE = 'download_binary_and_run_installer "$@" || exit 1\n';
const TAP = 'xooxoxxo/homebrew-tap';
const FORMULA = 'Formula/tagave.rb';
/** In the body of every draft that this script made. */
export const MARK = '<!-- made by cli-release.yml -->';

export const ARCHIVES = [
  'tagave-aarch64-apple-darwin.tar.xz',
  'tagave-aarch64-unknown-linux-gnu.tar.xz',
  'tagave-x86_64-apple-darwin.tar.xz',
  'tagave-x86_64-unknown-linux-gnu.tar.xz',
];
const SUMMED = [...ARCHIVES, 'release.json', 'tagave-installer.sh', 'tagave.rb'];
export const FILES = [...SUMMED, 'sha256.sum'];

export class ReleaseError extends Error {}
const must = (ok, message) => {
  if (!ok) throw new ReleaseError(message);
};

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const sumOf = (folder, name) => sha256(readFileSync(join(folder, name)));
const downloads = (tag) => `https://github.com/xooxoxxo/tagave/releases/download/${tag}`;

/** cli-v1.2.3 or cli-v1.2.3-rc.1 → the version. */
export function versionOf(tag) {
  const version = /^cli-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)$/.exec(tag ?? '')?.[1];
  must(version, `not a CLI tag: ${JSON.stringify(tag)} (it looks like cli-v0.1.0)`);
  return version;
}

const mustBeSums = (sums) => must(/^[0-9a-f]{64}$/.test(sums ?? ''),
  `not a checksum: ${JSON.stringify(sums)} (64 lowercase hex characters, from the summary of the CLI release run)`);

/** The branches that releases are built from. sign-macos.sh has the same rule. */
export const isReleaseRef = (ref) => /^refs\/heads\/(main|cli-build\/.+)$/.test(ref ?? '');

/** The version in cli/Cargo.toml. A stable one must be the one cli/README.md installs. */
export function workspaceVersion(cargo, readme) {
  const section = cargo.split(/^\[workspace\.package\]$/m)[1]?.split(/^\[/m)[0] ?? '';
  const version = /^version = "([^"]+)"$/m.exec(section)?.[1];
  const tag = `cli-v${version}`;
  versionOf(tag);
  must(version.includes('-') || readme.includes(`${downloads(tag)}/tagave-installer.sh`),
    `cli/README.md does not install ${tag}: update its curl line`);
  return { version, tag };
}

// -- files -------------------------------------------------------------------

/** dist's manifest, with our tag in the addresses and the final checksums. */
export function finalManifest(manifest, tag, sums) {
  const out = structuredClone(manifest);
  must(out.releases?.length === 1 && out.releases[0].app_version === versionOf(tag), `dist does not plan ${tag}`);
  out.releases[0].hosting.github.artifact_download_path = new URL(downloads(tag)).pathname;
  for (const name of ARCHIVES) {
    must(out.artifacts[name], `dist does not plan ${name}`);
    out.artifacts[name].checksums = { sha256: sums[name] };
  }
  return out;
}

/** Replaces text that must be there exactly once. */
function swap(text, from, to, what) {
  must(text.split(from).length === 2, `${what}: dist's output has changed, "${from.trim()}" is not there once`);
  return text.replace(from, () => to);
}

/** dist's installer with installer-end.sh in place of its last line. */
export function finishInstaller(text, end) {
  const trimmed = `${text.trimEnd()}\n`;
  must(trimmed.endsWith(DIST_LAST_LINE), 'installer: dist\'s last line has changed');
  return trimmed.slice(0, -DIST_LAST_LINE.length) + end;
}

/** dist's formula with the oldest macOS and, on Linux, ALSA. */
export function finishFormula(text) {
  const license = '  license "AGPL-3.0-only"\n';
  const aliases = '\n    install_binary_aliases!\n';
  const install = '  def install\n';
  // `:sonoma` also takes 14.0 and 14.1; the binary is built for 14.2, as
  // check-binary.sh and the shell installer say.
  const oldest = `${install}    if OS.mac? && MacOS.full_version < "14.2"
      odie "tagave needs macOS 14.2 or later. This is macOS #{MacOS.full_version}."
    end
`;
  return swap(swap(swap(text, install, oldest, 'formula'), license, `${license}
  on_macos do
    depends_on macos: :sonoma
  end

  on_linux do
    depends_on "patchelf" => :build
    depends_on "alsa-lib"
  end
`, 'formula'), aliases, `${aliases}
    # The system's libasound.so.2 knows PipeWire and PulseAudio, so it comes
    # first. Homebrew's is used where the system has none.
    if OS.linux? && !quiet_system(bin/"tagave", "--version")
      system "patchelf", "--set-rpath", Formula["alsa-lib"].opt_lib.to_s, bin/"tagave"
    end
`, 'formula');
}

function assemble(archives, out, { commit, run }) {
  const { tag } = workspaceVersion(readFileSync(join(CLI, 'Cargo.toml'), 'utf8'), readFileSync(join(CLI, 'README.md'), 'utf8'));
  must(/^[0-9a-f]{40}$/.test(commit ?? ''), 'GITHUB_SHA is not a commit');
  const dist = (...args) => execFileSync('dist', args, { cwd: CLI, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'inherit'] });
  const built = join(CLI, 'target/distrib');
  mkdirSync(built, { recursive: true });
  mkdirSync(out, { recursive: true });
  must(readdirSync(out).length === 0, `${out} is not empty`);

  const sums = {};
  for (const name of ARCHIVES) {
    copyFileSync(join(archives, name), join(out, name));
    sums[name] = sumOf(out, name);
  }
  const planned = JSON.parse(dist('manifest', '--artifacts=all', '--output-format=json', '--no-local-paths'));
  // dist reads every *-dist-manifest.json in this folder before it builds.
  writeFileSync(join(built, 'signed-dist-manifest.json'), JSON.stringify(finalManifest(planned, tag, sums)));
  dist('build', '--artifacts=global', '--output-format=json');

  writeFileSync(join(out, 'tagave-installer.sh'),
    finishInstaller(readFileSync(join(built, 'tagave-installer.sh'), 'utf8'), readFileSync(INSTALLER_END, 'utf8')));
  writeFileSync(join(out, 'tagave.rb'), finishFormula(readFileSync(join(built, 'tagave.rb'), 'utf8')));
  writeFileSync(join(out, 'release.json'), `${JSON.stringify({ tag, commit, run }, null, 2)}\n`);
  writeFileSync(join(out, 'sha256.sum'), SUMMED.map((name) => `${sumOf(out, name)}  ${name}\n`).join(''));
  check(out, tag);
  console.log(readFileSync(join(out, 'sha256.sum'), 'utf8').trimEnd());
}

/** Throws unless the folder holds exactly the files of `tag`, and they agree. Returns release.json. */
export function check(folder, tag) {
  const version = versionOf(tag);
  const found = readdirSync(folder).sort();
  const missing = FILES.filter((name) => !found.includes(name));
  const extra = found.filter((name) => !FILES.includes(name));
  must(!missing.length, `missing: ${missing.join(', ')}`);
  must(!extra.length, `does not belong there: ${extra.join(', ')}`);

  const read = (name) => readFileSync(join(folder, name), 'utf8');
  const sums = new Map(read('sha256.sum').trimEnd().split('\n').map((line) => {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    must(m, `sha256.sum: unreadable line ${JSON.stringify(line)}`);
    return [m[2], m[1]];
  }));
  must(sums.size === SUMMED.length && SUMMED.every((name) => sums.has(name)), 'sha256.sum does not list every file');
  for (const name of SUMMED) must(sumOf(folder, name) === sums.get(name), `${name} does not match sha256.sum`);

  const formula = read('tagave.rb');
  const installer = read('tagave-installer.sh');
  must(formula.includes(`  version "${version}"\n`), `tagave.rb is not for ${version}`);
  for (const name of ARCHIVES) {
    must(formula.includes(`url "${downloads(tag)}/${name}"\n      sha256 "${sums.get(name)}"\n`), `tagave.rb has another address or checksum for ${name}`);
    must(installer.includes(`_checksum_value="${sums.get(name)}"`), `tagave-installer.sh has another checksum for ${name}`);
  }
  must(installer.includes(`ARTIFACT_DOWNLOAD_URLS="${downloads(tag)}"\n`), 'tagave-installer.sh downloads from another address');

  const release = JSON.parse(read('release.json'));
  must(release.tag === tag, `release.json is for ${release.tag}`);
  must(/^[0-9a-f]{40}$/.test(release.commit ?? ''), 'release.json names no commit');
  return release;
}

/** gh without the tap token. */
function runGh(args) {
  const { HOMEBREW_TAP_TOKEN, GITHUB_TOKEN, ...env } = process.env;
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, GH_TOKEN: GITHUB_TOKEN } });
}

/**
 * Throws unless cli-release.yml in this repository made every file, from
 * `commit`, on main or cli-build/**. It is the workflow as it was at `commit`.
 * publish() wants that commit on main, but a merge commit brings every commit
 * of its branch to main. So this does not show that the last state of the
 * branch was built, or which of two builds was tested. The checksum typed in
 * to publish does that.
 */
export function verifyAttestations(repo, folder, commit, run = runGh) {
  for (const name of FILES) {
    let found;
    try {
      found = JSON.parse(run(['attestation', 'verify', join(folder, name),
        '--repo', repo, '--signer-workflow', `${repo}/.github/workflows/cli-release.yml`,
        '--source-digest', commit, '--signer-digest', commit, '--deny-self-hosted-runners', '--format', 'json']));
    } catch (error) {
      throw new ReleaseError(`${name} has no valid attestation from cli-release.yml at ${commit}\n${error.stderr || error.message}`);
    }
    // gh takes only one exact --source-ref.
    must(found.some((a) => isReleaseRef(a.verificationResult?.signature?.certificate?.sourceRepositoryRef)),
      `${name} was not built from main or cli-build/**`);
  }
}

// -- GitHub ------------------------------------------------------------------

/** A small GitHub client. `get` answers null for 404. */
export function github(token, { fetch = globalThis.fetch, api = 'https://api.github.com' } = {}) {
  must(token, 'no token');
  async function call(method, path, { body, raw, type = 'application/json', accept = 'application/vnd.github+json' } = {}) {
    const url = path.startsWith('https://') ? path : `${api}${path}`;
    const res = await fetch(url, {
      method,
      headers: { Accept: accept, Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tagave-ci', ...(body || raw ? { 'Content-Type': type } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    if (method === 'GET' && res.status === 404) return null;
    if (!res.ok) {
      const error = new ReleaseError(`${method} ${new URL(url).pathname}: ${res.status} ${(await res.text()).slice(0, 300)}`);
      error.status = res.status;
      throw error;
    }
    if (accept === 'application/octet-stream') return Buffer.from(await res.arrayBuffer());
    return res.status === 204 ? null : res.json();
  }
  return {
    get: (path, options) => call('GET', path, options),
    post: (path, options) => call('POST', path, options),
    patch: (path, options) => call('PATCH', path, options),
    put: (path, options) => call('PUT', path, options),
    delete: (path) => call('DELETE', path),
  };
}

/** Every release with this tag name, drafts included. */
async function releasesOf(gh, repo, tag) {
  const found = [];
  for (let page = 1; ; page++) {
    const list = await gh.get(`/repos/${repo}/releases?per_page=100&page=${page}`);
    must(Array.isArray(list), `cannot list the releases of ${repo}`);
    found.push(...list.filter((r) => r.tag_name === tag));
    if (list.length < 100) return found;
  }
}

/** The commit a tag points at, or null when there is no such tag. */
async function commitOfTag(gh, repo, tag) {
  let object = (await gh.get(`/repos/${repo}/git/ref/tags/${tag}`))?.object;
  while (object?.type === 'tag') object = (await gh.get(`/repos/${repo}/git/tags/${object.sha}`))?.object;
  return object?.sha ?? null;
}

/** The uploaded files are the folder's, by GitHub's own checksums. */
function checkAssets(release, folder) {
  const assets = new Map(release.assets.map((a) => [a.name, a]));
  must(assets.size === FILES.length && FILES.every((name) => assets.has(name)), `the release holds ${[...assets.keys()].join(', ') || 'no files'}`);
  for (const [name, asset] of assets) {
    must(asset.state === 'uploaded', `${name} is not fully uploaded`);
    must(asset.digest === `sha256:${sumOf(folder, name)}`, `${name}: GitHub has another checksum`);
  }
}

export function releaseBody({ tag, commit }) {
  const brew = tag.includes('-', 'cli-v'.length) ? '' : 'brew install xooxoxxo/tap/tagave\n# or\n';
  return `${MARK}
The tagave command line player. macOS 14.2 or later; Linux with glibc 2.35 or later and \`libasound.so.2\`.

\`\`\`sh
${brew}curl -fsSL ${downloads(tag)}/tagave-installer.sh | sh
\`\`\`

Built from ${commit}. CLI releases are marked as pre-releases so that "latest" is always the tagave server.
`;
}

/** Makes the draft for the folder, then removes the older drafts this script made. */
export async function draft(gh, repo, folder, tag) {
  const info = check(folder, tag);
  const existing = await releasesOf(gh, repo, tag);
  must(existing.every((r) => r.draft), `${tag} is already published: raise the version in cli/Cargo.toml`);
  must(existing.every((r) => r.body?.includes(MARK)), `there is a draft for ${tag} that this workflow did not make`);
  must(!(await commitOfTag(gh, repo, tag)), `the tag ${tag} already exists`);

  // Without target_commitish: the workflow's token may not name a commit whose
  // workflow files differ from the default branch. publish() sets it.
  const made = await gh.post(`/repos/${repo}/releases`, {
    body: { tag_name: tag, name: `tagave CLI ${versionOf(tag)}`, body: releaseBody(info), draft: true, prerelease: true, make_latest: 'false' },
  });
  try {
    for (const name of FILES) {
      await gh.post(`${made.upload_url.replace(/\{.*$/, '')}?name=${name}`, { raw: readFileSync(join(folder, name)), type: 'application/octet-stream' });
    }
    checkAssets(await gh.get(`/repos/${repo}/releases/${made.id}`), folder);
  } catch (error) {
    await gh.delete(`/repos/${repo}/releases/${made.id}`).catch((also) => {
      console.error(`release: the incomplete draft ${made.id} is still there: ${also.message}`);
    });
    throw error;
  }
  for (const old of existing) await gh.delete(`/repos/${repo}/releases/${old.id}`);
  return made;
}

/**
 * Tag, commit and checksum as Markdown, for the owner to read before approving.
 * The commit is looked up by the checksum in GitHub's attestations, which needs
 * no write access (reading a draft does). Only for reading: publish() verifies.
 */
export async function preview(gh, repo, tag, sums) {
  versionOf(tag);
  mustBeSums(sums);
  const found = (await gh.get(`/repos/${repo}/attestations/sha256:${sums}`))?.attestations ?? [];
  const commits = new Set(found
    .map((a) => JSON.parse(Buffer.from(a.bundle?.dsseEnvelope?.payload ?? 'e30=', 'base64').toString('utf8')))
    .filter((s) => s.predicate?.buildDefinition?.externalParameters?.workflow?.path === '.github/workflows/cli-release.yml'
      && s.subject.some((file) => file.name === 'sha256.sum' && file.digest.sha256 === sums))
    .map((s) => s.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit));
  must(commits.size > 0, `no build has the checksum ${sums}`);
  return [`tag=${tag}`, ...[...commits].map((commit) => `commit=${commit}`), `sha256.sum=${sums}`].map((line) => `    ${line}`).join('\n');
}

/**
 * Publishes the draft as it is, if it is the build that `sums` stands for. On a
 * published release it makes the same checks and changes nothing.
 */
export async function publish(gh, repo, tag, sums, folder, verify = verifyAttestations) {
  versionOf(tag);
  mustBeSums(sums);
  const found = await releasesOf(gh, repo, tag);
  must(found.length > 0, `there is no draft for ${tag}: run the CLI release workflow first`);
  must(found.length === 1, `there are ${found.length} releases for ${tag}: delete the wrong ones`);
  let [release] = found;
  must(release.body?.includes(MARK), `the release for ${tag} was not made by the CLI release workflow`);

  mkdirSync(folder, { recursive: true });
  must(readdirSync(folder).length === 0, `${folder} is not empty`);
  for (const asset of release.assets) {
    must(FILES.includes(asset.name), `does not belong in the release: ${asset.name}`);
    writeFileSync(join(folder, asset.name), await gh.get(`/repos/${repo}/releases/assets/${asset.id}`, { accept: 'application/octet-stream' }) ?? '');
  }
  // check() compares every other file with sha256.sum.
  const { commit } = check(folder, tag);
  must(sumOf(folder, 'sha256.sum') === sums, `the release for ${tag} is not the build that was tested:
  its sha256.sum: ${sumOf(folder, 'sha256.sum')}
  typed in:       ${sums}`);
  checkAssets(release, folder);

  const tagged = await commitOfTag(gh, repo, tag);
  must(!tagged || tagged === commit, `the tag ${tag} is at ${tagged}, the files were built from ${commit}`);
  const main = (await gh.get(`/repos/${repo}`)).default_branch;
  const compared = await gh.get(`/repos/${repo}/compare/${main}...${commit}`);
  must(['behind', 'identical'].includes(compared?.status), `${commit} is not on ${main}: merge it first, or build again from ${main}`);
  verify(repo, folder, commit);

  if (release.draft) {
    try {
      release = await gh.patch(`/repos/${repo}/releases/${release.id}`, {
        body: { tag_name: tag, draft: false, prerelease: true, make_latest: 'false', ...(tagged ? {} : { target_commitish: commit }) },
      });
    } catch (error) {
      if (![403, 404].includes(error.status) || tagged) throw error;
      throw new ReleaseError(`${error.message}
GitHub does not let a workflow tag a commit whose workflow files differ from ${main}.
Push the tag by hand, then run this workflow again:
  git push origin ${commit}:refs/tags/${tag}`);
    }
  } else {
    console.log(`${tag} is already published`);
  }

  must(release.draft === false && release.prerelease === true, `${tag} is not published as a pre-release`);
  // Nobody swapped a file between the checks and the publishing.
  checkAssets(release, folder);
  must(await commitOfTag(gh, repo, tag) === commit, `the tag ${tag} is not at ${commit}`);
  const latest = await gh.get(`/repos/${repo}/releases/latest`);
  must(!latest?.tag_name.startsWith('cli-'), `${latest?.tag_name} is now the latest release: set the newest server release as latest`);
  return release;
}

/** Puts the formula into the tap. Never replaces a newer one, or another one for the same version. */
export async function tap(gh, repo, folder, tag, verify = verifyAttestations) {
  verify(repo, folder, check(folder, tag).commit);
  const version = versionOf(tag);
  if (version.includes('-')) return `${version} is a pre-release: the tap stays as it is`;
  const formula = readFileSync(join(folder, 'tagave.rb'));
  const path = `/repos/${TAP}/contents/${FORMULA}`;
  const current = await gh.get(path);
  if (current) {
    const text = Buffer.from(current.content, 'base64').toString('utf8');
    if (text === formula.toString('utf8')) return `the tap already has ${version}`;
    const there = /^ {2}version "(\d+\.\d+\.\d+)"$/m.exec(text)?.[1];
    must(there, `${FORMULA} in the tap has no version`);
    must(there !== version, `the tap has another formula for ${version}, perhaps changed by hand: it stays as it is`);
    must(version.localeCompare(there, 'en', { numeric: true }) > 0, `the tap has ${there}, newer than ${version}`);
  }
  try {
    await gh.put(path, { body: { message: `tagave ${version}`, content: formula.toString('base64'), ...(current ? { sha: current.sha } : {}) } });
  } catch (error) {
    throw new ReleaseError(`${error.message}
${tag} is published, but the tap does not have it yet. HOMEBREW_TAP_TOKEN needs "Contents: write" on ${TAP}.
Then run CLI publish again with the same tag and checksum.`);
  }
  return `the tap has ${version}`;
}

// -- command line ------------------------------------------------------------

async function main([command, ...args]) {
  const { env } = process;
  const repo = env.GITHUB_REPOSITORY;
  const usage = (n) => must(args.length === n && args.every(Boolean), 'wrong arguments, see the top of release.mjs');
  switch (command) {
    case 'version': {
      usage(0);
      must(!env.GITHUB_REF || isReleaseRef(env.GITHUB_REF), `releases are built from main and cli-build/**, not from ${env.GITHUB_REF}`);
      const { version, tag } = workspaceVersion(readFileSync(join(CLI, 'Cargo.toml'), 'utf8'), readFileSync(join(CLI, 'README.md'), 'utf8'));
      return `version=${version}\ntag=${tag}`;
    }
    case 'assemble':
      usage(2);
      return assemble(args[0], args[1], {
        commit: env.GITHUB_SHA,
        run: env.GITHUB_RUN_ID ? `https://github.com/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : null,
      });
    case 'check':
      usage(2);
      return `${args[1]} is complete, built from ${check(args[0], args[1]).commit}`;
    case 'draft': {
      usage(1);
      const { tag } = JSON.parse(readFileSync(join(args[0], 'release.json'), 'utf8'));
      return `draft: ${(await draft(github(env.GITHUB_TOKEN), repo, args[0], tag)).html_url}`;
    }
    case 'preview':
      usage(2);
      return preview(github(env.GITHUB_TOKEN), repo, args[0], args[1]);
    case 'publish':
      usage(3);
      return `published: ${(await publish(github(env.GITHUB_TOKEN), repo, args[0], args[1], args[2])).html_url}`;
    // Shows that there is a valid token, no more: the tap is public, and the
    // API does not say reliably whether a fine-grained token may write.
    case 'tap-check':
      usage(1);
      if (versionOf(args[0]).includes('-')) return `${args[0]} is a pre-release: the tap is not used`;
      must(env.HOMEBREW_TAP_TOKEN, 'missing secret in the environment cli-publish: HOMEBREW_TAP_TOKEN');
      must(await github(env.HOMEBREW_TAP_TOKEN).get(`/repos/${TAP}`), `${TAP} cannot be reached with HOMEBREW_TAP_TOKEN`);
      return `${TAP} can be reached`;
    case 'tap':
      usage(2);
      // a pre-release does not reach the tap, so it needs no token
      return tap(versionOf(args[0]).includes('-') ? null : github(env.HOMEBREW_TAP_TOKEN), repo, args[1], args[0]);
    default:
      throw new ReleaseError('unknown command, see the top of release.mjs');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const said = await main(process.argv.slice(2));
    if (said) console.log(said);
  } catch (error) {
    console.error(error instanceof ReleaseError ? `release: ${error.message}` : error);
    process.exit(1);
  }
}
