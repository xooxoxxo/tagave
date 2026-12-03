/**
 * tagave_tagwriter.py and ReplayGain 2.0 (Track 4 §4.1, PR 3B): existing
 * lowercase ID3 / MP4 ReplayGain tags are replaced, not duplicated, and an
 * Opus stream in an .ogg file gets R128 gains. Needs mutagen and ffmpeg.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolvePythonInterpreter } from './tagWriter.js';

function available(): boolean {
  try {
    execFileSync(resolvePythonInterpreter(), ['-c', 'import mutagen'], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const scriptPath = path.resolve(import.meta.dirname, '../../../tagwriter-py/tagave_tagwriter.py');
const header = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("tw", ${JSON.stringify(scriptPath)})
tw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tw)
`;

const python = (code: string) => execFileSync(resolvePythonInterpreter(), ['-c', header + code], { encoding: 'utf8' }).trim();
const encode = (out: string, codec: string[]) => execFileSync('ffmpeg', [
  '-nostdin', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '0.3', ...codec, '-y', out,
], { stdio: 'ignore', timeout: 20_000 });

describe.skipIf(!available())('tagave_tagwriter.py ReplayGain', () => {
  it('replaces a lowercase ID3 TXXX:replaygain_* frame instead of adding a second one, and removes it on revert', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tagave-rg-id3-'));
    try {
      const mp3 = path.join(dir, 'a.mp3');
      encode(mp3, ['-c:a', 'libmp3lame', '-b:a', '128k']);
      const out = python(`
from mutagen.id3 import ID3, TXXX
p = ${JSON.stringify(mp3)}
t = ID3(p)
t.add(TXXX(encoding=3, desc="replaygain_track_gain", text=["-1.00 dB"]))
t.save(p)
assert tw.read_tags(p)["replaygain_track_gain"] == "-1.00 dB"
tw.write_tags(p, {"replaygain_track_gain": "-6.54 dB"}, {"id3Version": "2.4"})
descs = [f.desc for f in ID3(p).getall("TXXX")]
assert descs == ["REPLAYGAIN_TRACK_GAIN"], descs
assert tw.read_tags(p)["replaygain_track_gain"] == "-6.54 dB"
t = ID3(p)
t.add(TXXX(encoding=3, desc="replaygain_track_gain", text=["-1.00 dB"]))
t.save(p)
tw.write_tags(p, {"__delete__": ["replaygain_track_gain"]}, {"id3Version": "2.4"})
assert ID3(p).getall("TXXX") == [], ID3(p).getall("TXXX")
print("OK")
`);
      expect(out).toBe('OK');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes R128 gains, not REPLAYGAIN_* comments, for an Opus stream in an .ogg file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tagave-rg-opus-'));
    try {
      const ogg = path.join(dir, 'a.ogg');
      encode(ogg, ['-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg']);
      const out = python(`
from mutagen import File
p = ${JSON.stringify(ogg)}
assert type(File(p)).__name__ == "OggOpus"
tw.write_tags(p, {"replaygain_track_gain": "-6.54 dB", "replaygain_track_peak": "0.988547"}, {})
tags = File(p).tags
assert tags.get("R128_TRACK_GAIN") == [str(round((-6.54 - 5) * 256))], dict(tags)
assert "REPLAYGAIN_TRACK_GAIN" not in tags and "REPLAYGAIN_TRACK_PEAK" not in tags, dict(tags)
assert tw.read_tags(p)["replaygain_track_gain"] == "-6.54 dB"
print("OK")
`);
      expect(out).toBe('OK');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('Undo restores an Opus gain two decimals cannot hold, and reads R128 alone over a legacy comment', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tagave-rg-opus-undo-'));
    try {
      const ogg = path.join(dir, 'a.ogg');
      encode(ogg, ['-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg']);
      const out = python(`
from mutagen import File
p = ${JSON.stringify(ogg)}
f = File(p)
f.tags["R128_TRACK_GAIN"] = ["1"]
f.tags["REPLAYGAIN_TRACK_GAIN"] = ["-2.00 dB"]
f.save()
# the journal value: lossless (1/256 dB), and R128, not the legacy comment
before = tw.read_tags(p)["replaygain_track_gain"]
assert before == "5.00390625 dB", before
tw.write_tags(p, {"replaygain_track_gain": "-6.54 dB"}, {})
# Undo writes the journal value back; reading it again verifies
tw.write_tags(p, {"replaygain_track_gain": before}, {})
assert File(p).tags.get("R128_TRACK_GAIN") == ["1"], dict(File(p).tags)
assert tw.read_tags(p)["replaygain_track_gain"] == before
# no R128 tag: no gain, whatever the legacy comment says
f = File(p)
del f.tags["R128_TRACK_GAIN"]
f.save()
assert "replaygain_track_gain" not in tw.read_tags(p), tw.read_tags(p)
print("OK")
`);
      expect(out).toBe('OK');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
