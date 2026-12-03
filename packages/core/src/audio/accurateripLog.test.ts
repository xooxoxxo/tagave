import { describe, expect, it } from 'vitest';
import { MAX_RIP_LOG_BYTES, decodeRipLogBytes, parseAccurateRipLog } from './accurateripLog.js';

const EAC_VERIFIED_LOG = `Exact Audio Copy V1.6 from 23. October 2020

EAC extraction logfile from 12. January 2026, 14:22

Miles Davis / Kind of Blue

Used drive  : HL-DT-ST BD-RE  BH16NS40   Adapter: 1  ID: 0
Read mode   : Secure

Track  1
     Filename C:\\Rips\\01 So What.wav
     Test CRC A1B2C3D4
     Copy CRC A1B2C3D4
     Accurately ripped (confidence 85)  [11223344]  (AR v2)
     Copy OK

Track  2
     Filename C:\\Rips\\02 Freddie Freeloader.wav
     Test CRC B2C3D4E5
     Copy CRC B2C3D4E5
     Accurately ripped (confidence 42)  [55667788]  (AR v2)
     Copy OK

All tracks accurately ripped

No errors occurred

End of status report

==== Log checksum 9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08 ====
`;

const XLD_PARTIAL_LOG = `X Lossless Decoder version 20240505 (157.0)

XLD extraction logfile from 2026-02-01 18:10:00 +0000

Used drive : MATSHITA DVD-R UJ-8A8
Ripper mode : XLD Secure Ripper

AccurateRip Summary
    Disc not found in AccurateRip DB.
    Track 01 : OK (v1+v2, confidence 12+8, with different offset)
    Track 02 : OK (v2, confidence 19)
    Track 03 : Not Found

Track 01
    Read error : 0
    CRC32 hash (test run) : 1234ABCD

Track 02
    Read error : 0

Track 03
    Read error : 0

No errors occurred
-----BEGIN XLD SIGNATURE-----
ABCDEF0123456789ABCDEF0123456789
-----END XLD SIGNATURE-----
`;

const WHIPPER_MISMATCH_LOG = `Log created by: whipper 0.10.0 (internal logger)
Drive: PIONEER - BD-RW BDR-209D
Read mode: Secure

Tracks:
  01:
    AccurateRip Status: Accurately ripped (confidence 14)
    CRC: OK
  02:
    AccurateRip Status: Track not accurately ripped (confidence 10)
    Test CRC does not match Copy CRC

Log checksum: deadbeef0123456789abcdef01234567
`;

describe('AccurateRip rip log parser (EAC / XLD / Whipper)', () => {
  it('parses UTF-8 EAC verified log with min confidence, tracks, and checksum', () => {
    const parsed = parseAccurateRipLog(EAC_VERIFIED_LOG);
    expect(parsed.ripper).toBe('eac');
    expect(parsed.accurateripStatus).toBe('verified');
    expect(parsed.accurateripConfidence).toBe(42);
    expect(parsed.tracksVerified).toBe(2);
    expect(parsed.tracksTotal).toBe(2);
    expect(parsed.checksumValid).toBe(true);
    expect(parsed.summary.drive).toContain('HL-DT-ST');
    expect(parsed.summary.readMode).toBe('Secure');
    expect(parsed.summary.errorsCount).toBe(0);
    expect(parsed.summary.logChecksumPresent).toBe(true);
  });

  it('auto-detects UTF-16LE Windows EAC logs (with BOM and BOM-less)', () => {
    const utf16WithBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(EAC_VERIFIED_LOG, 'utf16le')]);
    const parsedBom = parseAccurateRipLog(utf16WithBom);
    expect(parsedBom.ripper).toBe('eac');
    expect(parsedBom.accurateripStatus).toBe('verified');
    expect(parsedBom.accurateripConfidence).toBe(42);
    expect(parsedBom.tracksVerified).toBe(2);

    const utf16NoBom = Buffer.from(EAC_VERIFIED_LOG, 'utf16le');
    const parsedNoBom = parseAccurateRipLog(utf16NoBom);
    expect(parsedNoBom.ripper).toBe('eac');
    expect(parsedNoBom.accurateripStatus).toBe('verified');
    expect(parsedNoBom.tracksTotal).toBe(2);
  });

  it('parses XLD log with partial AccurateRip coverage and v1+v2 summed confidence', () => {
    const parsed = parseAccurateRipLog(XLD_PARTIAL_LOG);
    expect(parsed.ripper).toBe('xld');
    expect(parsed.accurateripStatus).toBe('partial');
    // Track 01 = 12+8 = 20, Track 02 = 19 -> min verified confidence is 19
    expect(parsed.accurateripConfidence).toBe(19);
    expect(parsed.tracksVerified).toBe(2);
    expect(parsed.tracksTotal).toBe(3);
    expect(parsed.checksumValid).toBe(true);
  });

  it('parses Whipper log with AccurateRip mismatch and CRC error', () => {
    const parsed = parseAccurateRipLog(WHIPPER_MISMATCH_LOG);
    expect(parsed.ripper).toBe('whipper');
    expect(parsed.accurateripStatus).toBe('mismatch');
    expect(parsed.tracksVerified).toBe(1);
    expect(parsed.tracksTotal).toBe(2);
    expect(parsed.summary.crcErrors).toBeGreaterThanOrEqual(1);
    expect(parsed.checksumValid).toBe(false);
  });

  it('handles not_in_db and unknown logs cleanly and enforces 512 KiB size limit', () => {
    const notInDb = `Exact Audio Copy V1.3
Track  1
     Track not present in AccurateRip database
     Copy OK
None of the tracks are present in the AccurateRip database
No errors occurred`;
    const r1 = parseAccurateRipLog(notInDb);
    expect(r1.accurateripStatus).toBe('not_in_db');
    expect(r1.accurateripConfidence).toBeNull();

    const r2 = parseAccurateRipLog('Random notes with no ripper header');
    expect(r2.ripper).toBe('unknown');
    expect(r2.accurateripStatus).toBe('none');

    const oversized = Buffer.alloc(MAX_RIP_LOG_BYTES + 1, 0x20);
    expect(() => decodeRipLogBytes(oversized)).toThrow(/exceeds maximum size/i);
  });
});
