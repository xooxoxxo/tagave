import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function run(t, script, curl, args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'tagave-launcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'curl'), '#!/bin/sh\n' + curl, { mode: 0o755 });
  return spawnSync('sh', ['-s', '--', ...args], {
    input: readFileSync(new URL('../../site/' + script, import.meta.url)),
    env: { ...process.env, TMPDIR: dir, PATH: dir + ':' + process.env.PATH },
    encoding: 'utf8',
  });
}

const download = `
while [ "$1" != -o ]; do shift; done
printf '%s\\n' 'printf "<%s>\\n" "$@"' > "$2"
`;

test('the server runs the latest release installer with the original arguments', t => {
  const result = run(t, 'install.sh', download + '\n[ "$3" = https://github.com/xooxoxxo/tagave/releases/latest/download/install-tagave.sh ]', ['--music', '/my music']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '<--music>\n</my music>\n');
});

test('the player prefers the published installer and forwards its options', t => {
  const result = run(t, 'player.sh', download + '\nprintf 200', ['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '<--help>\n');
});

test('neither launcher executes a partial download', t => {
  for (const script of ['install.sh', 'player.sh']) {
    const result = run(t, script, download + '\nexit 18', ['--help']);
    assert.equal(result.status, 18);
    assert.equal(result.stdout, '');
  }
});

test('only a missing player release selects the source build', t => {
  const unavailable = run(t, 'player.sh', 'printf 503');
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /HTTP 503/);
  const missing = run(t, 'player.sh', 'printf 404', ['--help']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Package installer options/);
});
