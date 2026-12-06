#!/usr/bin/env node
// Fails when cli/Cargo.lock holds a crates.io crate published less than
// 5 days ago. Fresh releases are where supply-chain attacks land; most bad
// versions are pulled within days.
//
//   node scripts/cli/crate-age-check.mjs [--lock <path>] [--min-days <n>]
//
// Exit 0: every crate is old enough. Exit 1: names each crate that is not.
// Exit 2: the lockfile or crates.io could not be read.
// Plain Node (22+, global fetch), no npm dependencies. One request a second,
// as the crates.io crawler policy asks.
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DAY_MS = 86_400_000;
const API = 'https://crates.io/api/v1/crates';
const USER_AGENT = 'tagave-ci';
const DEFAULT_LOCK = fileURLToPath(new URL('../../cli/Cargo.lock', import.meta.url));

class CratesIoError extends Error {}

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

async function publishedAt({ name, version }, fetchFn) {
  const url = `${API}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  let res;
  try {
    res = await fetchFn(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
  } catch (e) {
    throw new CratesIoError(`crates.io request for ${name} ${version} failed: ${e.message}`);
  }
  if (!res.ok) throw new CratesIoError(`crates.io answered ${res.status} for ${name} ${version} (${url})`);
  const created = Date.parse((await res.json())?.version?.created_at);
  if (Number.isNaN(created)) throw new CratesIoError(`crates.io gave no created_at for ${name} ${version}`);
  return created;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function main({
  lockPath = DEFAULT_LOCK,
  minDays = 5,
  fetchFn = globalThis.fetch,
  now = Date.now(),
  delayMs = 1000,
  log = console.log,
  error = console.error,
} = {}) {
  let packages;
  try {
    packages = parseLock(await readFile(lockPath, 'utf8'));
  } catch (e) {
    error(`crate-age-check: cannot read ${lockPath}: ${e.message}`);
    return 2;
  }

  const offenders = [];
  try {
    for (const [i, pkg] of packages.entries()) {
      if (i > 0 && delayMs > 0) await sleep(delayMs);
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
    else if (argv[i] === '--min-days') opts.minDays = Number(argv[++i]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(parseArgs(process.argv.slice(2)));
}
