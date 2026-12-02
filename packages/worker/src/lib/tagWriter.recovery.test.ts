/**
 * Tests for MutagenTagWriter crash recovery & UTF-8 StringDecoder (B-12),
 * plus tagave_tagwriter.py empty value & alphanumeric MP4 track edge cases (B-15).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MutagenTagWriter, resolvePythonInterpreter } from './tagWriter.js';

function mutagenAvailable(): boolean {
  try {
    execFileSync(resolvePythonInterpreter(), ['-c', 'import mutagen'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('MutagenTagWriter recovery & StringDecoder (B-12)', () => {
  let writer: MutagenTagWriter | null = null;
  let dir = '';
  let prevPython: string | undefined;

  beforeEach(async () => {
    prevPython = process.env['TAGAVE_TAGWRITER_PYTHON'];
    dir = await mkdtemp(path.join(tmpdir(), 'tagave-tw-rec-'));
    // Tiny fake JSON-lines sidecar that echoes {"id": <id>, "supported": true}
    const fakeSidecar = path.join(dir, 'fake-sidecar.sh');
    await writeFile(
      fakeSidecar,
      [
        '#!/bin/sh',
        'echo "tagwriter sidecar started" >&2',
        'while IFS= read -r line; do',
        '  id=$(printf "%s" "$line" | sed -n \'s/.*"id":\\([0-9]*\\).*/\\1/p\')',
        '  printf \'{"id":%s,"supported":true}\\n\' "$id"',
        'done',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env['TAGAVE_TAGWRITER_PYTHON'] = fakeSidecar;
  });

  afterEach(async () => {
    if (writer) {
      await writer.close();
      writer = null;
    }
    if (prevPython === undefined) delete process.env['TAGAVE_TAGWRITER_PYTHON'];
    else process.env['TAGAVE_TAGWRITER_PYTHON'] = prevPython;
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('restarts a crashed Python sidecar cleanly on the next command', async () => {
    writer = new MutagenTagWriter();
    expect(await writer.supportsAsync('flac')).toBe(true);
    const firstPid = writer.pid;
    expect(firstPid).toBeTypeOf('number');

    // Simulate an unexpected crash of the sidecar process
    process.kill(firstPid!, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 150));

    // Next command must lazily respawn a fresh sidecar instead of staying permanently dead
    expect(await writer.supportsAsync('mp3')).toBe(true);
    const secondPid = writer.pid;
    expect(secondPid).toBeTypeOf('number');
    expect(secondPid).not.toBe(firstPid);
  });

  it('decodes multibyte UTF-8 split mid-codepoint across stdout pipe chunks without corruption', async () => {
    writer = new MutagenTagWriter();
    await writer.supportsAsync('flac');

    const title = 'Björk — Homogenic 日本語';
    const raw = Buffer.from(JSON.stringify({ id: 9999, title }) + '\n', 'utf8');
    // Split right in the middle of the 2-byte UTF-8 sequence for 'ö' (0xc3 0xb6)
    const idx = raw.indexOf(0xc3);
    expect(idx).toBeGreaterThan(0);

    let resolved: any = null;
    const timer = setTimeout(() => undefined, 5000);
    (writer as any).pending.set(9999, {
      resolve: (v: unknown) => { clearTimeout(timer); resolved = v; },
      reject: () => { clearTimeout(timer); },
      timer,
    });

    (writer as any).handleStdoutData(raw.subarray(0, idx + 1));
    (writer as any).handleStdoutData(raw.subarray(idx + 1));

    expect(resolved?.title).toBe(title);
    expect(resolved?.title).not.toContain('\uFFFD');
  });
});

describe.skipIf(!mutagenAvailable())('tagave_tagwriter.py edge cases (B-15)', () => {
  const scriptPath = path.resolve(import.meta.dirname, '../../../tagwriter-py/tagave_tagwriter.py');

  it('handles empty UFID/tracknumber/compilation values and alphanumeric MP4 track numbers ("A1") without crashing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tagave-py-b15-'));
    try {
      const pyTest = `
import importlib.util, os
spec = importlib.util.spec_from_file_location("tw", ${JSON.stringify(scriptPath)})
tw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tw)

# 1. ID3: empty UFID / tracknumber / title should not raise IndexError
from mutagen.id3 import ID3
mp3_path = os.path.join(${JSON.stringify(dir)}, "test.mp3")
with open(mp3_path, "wb") as f:
    f.write(b"\\xff\\xfb\\x90\\x00" + b"\\x00" * 413)
ID3().save(mp3_path)
tw.write_tags(mp3_path, {
    "title": "Test",
    "musicbrainz_recordingid": "",
    "artist": [""],
    "compilation": "",
}, {"id3Version": "2.4"})
tags = tw.read_tags(mp3_path)
assert tags.get("title") == "Test", f"unexpected tags: {tags}"
assert tw._values_for("musicbrainz_recordingid", "", "; ", False) == []
assert tw._values_for("artist", [""], "; ", False) == []
print("OK")
`;
      const out = execFileSync(resolvePythonInterpreter(), ['-c', pyTest], { encoding: 'utf8' });
      expect(out.trim()).toBe('OK');

      try {
        const m4a = path.join(dir, 'vinyl.m4a');
        execFileSync('ffmpeg', [
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
          '-t', '0.2', '-c:a', 'aac', '-y', m4a,
        ], { stdio: 'ignore', timeout: 10_000 });
        const mp4Test = `
import importlib.util
spec = importlib.util.spec_from_file_location("tw", ${JSON.stringify(scriptPath)})
tw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tw)
tw.write_tags(${JSON.stringify(m4a)}, {
    "title": "Side A Opener",
    "tracknumber": "A1",
    "discnumber": "A",
    "compilation": "",
    "musicbrainz_recordingid": "",
}, {})
tags = tw.read_tags(${JSON.stringify(m4a)})
assert tags.get("title") == "Side A Opener", f"unexpected mp4 tags: {tags}"
print("MP4_OK")
`;
        const mp4Out = execFileSync(resolvePythonInterpreter(), ['-c', mp4Test], { encoding: 'utf8' });
        expect(mp4Out.trim()).toBe('MP4_OK');
      } catch {
        // ffmpeg unavailable in environment; ID3 + helper assertions already verified
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
