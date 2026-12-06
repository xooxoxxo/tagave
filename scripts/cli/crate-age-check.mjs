#!/usr/bin/env node
// Fails when cli/Cargo.lock holds a crates.io crate published less than
// 5 days ago. Fresh releases are where supply-chain attacks land; most bad
// versions are pulled within days.
//
//   node scripts/cli/crate-age-check.mjs [--lock <path>] [--allow <path>] [--min-days <n>]
//
// Exit 0: every crate is old enough. Exit 1: names each crate that is not.
// Exit 2: the lockfile, the allow file or crates.io could not be read, or the
// lockfile holds no crates.io packages at all.
//
// Security-fix exceptions live in scripts/cli/crate-age-allow.json: an array
// of { name, version, advisory, until }. A crate matching name and version is
// skipped while today (UTC) is on or before `until` (YYYY-MM-DD). Every entry
// must name its advisory. Remove the entry once the version is 5 days old.
//
// Plain Node (22+, global fetch), no npm dependencies. One request a second,
// as the crates.io crawler policy asks.
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DAY_MS = 86_400_000;
const API = 'https://crates.io/api/v1/crates';
const USER_AGENT = 'tagave-ci';
const TIMEOUT_MS = 15_000;
const DEFAULT_LOCK = fileURLToPath(new URL('../../cli/Cargo.lock', import.meta.url));
const DEFAULT_ALLOW = fileURLToPath(new URL('./crate-age-allow.json', import.meta.url));

class CratesIoError extends Error {}
class InputError extends Error {}

/** The crates.io packages of a Cargo.lock: [{ name, version }]. */
export function parseLock(text) {
  const packages = [];
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const field = (key) => block.match(new RegExp(`^${key} = "([^"]*)"`, 'm'))?.[1];
    const source = field('source');
    // Workspace crates have no source; git and path sources are not crates.io.
    if (!source || !/^registry\+.*crates\.io/.test(source)) continue;
    packages.push({ name: field('name'), version: field('version') });
  }
  return packages;
}

/** The allow entries still in force at `now`. Throws InputError on a bad file. */
export function activeAllows(entries, now) {
  if (!Array.isArray(entries)) throw new InputError('the allow file must hold a JSON array');
  const active = [];
  for (const [i, e] of entries.entries()) {
    const where = `allow entry ${i} (${e?.name ?? '?'} ${e?.version ?? '?'})`;
    for (const key of ['name', 'version', 'advisory', 'until']) {
      if (typeof e?.[key] !== 'string' || e[key].trim() === '') throw new InputError(`${where} has no ${key}`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.until) || Number.isNaN(Date.parse(`${e.until}T00:00:00Z`))) {
      throw new InputError(`${where}: until must be a date like 2026-12-31, got "${e.until}"`);
    }
    // Inclusive: the entry holds until the end of that UTC day.
    if (now < Date.parse(`${e.until}T00:00:00Z`) + DAY_MS) active.push(e);
  }
  return active;
}

async function publishedAt({ name, version }, fetchFn) {
  const url = `${API}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  let body;
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new CratesIoError(`crates.io answered ${res.status} for ${name} ${version} (${url})`);
    body = await res.json();
  } catch (e) {
    if (e instanceof CratesIoError) throw e;
    throw new CratesIoError(`crates.io request for ${name} ${version} failed: ${e.name}: ${e.message}`);
  }
  const created = Date.parse(body?.version?.created_at);
  if (Number.isNaN(created)) throw new CratesIoError(`crates.io gave no created_at for ${name} ${version}`);
  return created;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readInputs({ lockPath, allowPath, minDays, now }) {
  if (!Number.isFinite(minDays) || minDays < 0) {
    throw new InputError(`--min-days must be a number of days, 0 or more (got ${minDays})`);
  }
  let packages;
  try {
    packages = parseLock(await readFile(lockPath, 'utf8'));
  } catch (e) {
    throw new InputError(`cannot read ${lockPath}: ${e.message}`);
  }
  if (packages.length === 0) {
    throw new InputError(`${lockPath} holds no crates.io packages; nothing was checked`);
  }
  let allowJson;
  try {
    allowJson = JSON.parse(await readFile(allowPath, 'utf8'));
  } catch (e) {
    throw new InputError(`cannot read ${allowPath}: ${e.message}`);
  }
  return { packages, allows: activeAllows(allowJson, now) };
}

export async function main({
  lockPath = DEFAULT_LOCK,
  allowPath = DEFAULT_ALLOW,
  minDays = 5,
  fetchFn = globalThis.fetch,
  now = Date.now(),
  delayMs = 1000,
  log = console.log,
  error = console.error,
} = {}) {
  let packages;
  let allows;
  try {
    ({ packages, allows } = await readInputs({ lockPath, allowPath, minDays, now }));
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    error(`crate-age-check: ${e.message}`);
    return 2;
  }

  const offenders = [];
  let asked = 0;
  try {
    for (const pkg of packages) {
      const allow = allows.find((a) => a.name === pkg.name && a.version === pkg.version);
      if (allow) {
        log(`crate-age-check: ${pkg.name} ${pkg.version} allowed until ${allow.until} (${allow.advisory})`);
        continue;
      }
      if (asked++ > 0 && delayMs > 0) await sleep(delayMs);
      const ageDays = (now - (await publishedAt(pkg, fetchFn))) / DAY_MS;
      if (ageDays < minDays) offenders.push({ ...pkg, ageDays });
    }
  } catch (e) {
    if (!(e instanceof CratesIoError)) throw e;
    error(`crate-age-check: ${e.message}`);
    return 2;
  }

  if (offenders.length > 0) {
    error(`crate-age-check: ${offenders.length} crate(s) published less than ${minDays} days ago:`);
    for (const o of offenders) error(`  ${o.name} ${o.version}: ${o.ageDays.toFixed(1)} days`);
    return 1;
  }
  log(`crate-age-check: ${packages.length} crates, all at least ${minDays} days old`);
  return 0;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--lock') opts.lockPath = argv[++i];
    else if (argv[i] === '--allow') opts.allowPath = argv[++i];
    // Number('') is 0, so an empty or missing value becomes NaN and is refused.
    else if (argv[i] === '--min-days') opts.minDays = argv[i + 1] ? Number(argv[++i]) : Number.NaN;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`crate-age-check: ${e.message}`);
    process.exit(2);
  }
  process.exitCode = await main(opts);
}
