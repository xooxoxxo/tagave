/**
 * Pure-TS AccurateRip rip log parser for EAC (Exact Audio Copy), XLD
 * (X Lossless Decoder), and Whipper `.log` sidecar files (Track 4 §4.1).
 *
 * - Enforces <= 512 KiB size limit when given raw bytes.
 * - Auto-detects UTF-8 (with or without BOM) and UTF-16LE / UTF-16BE
 *   (common for Windows EAC logs, both with BOM and BOM-less).
 * - Extracts ripper, AccurateRip verdict, confidence, verified/total track
 *   counts, checksum validity, and structured summary JSON.
 */

export const MAX_RIP_LOG_BYTES = 512 * 1024;

export type RipperKind = 'eac' | 'xld' | 'whipper' | 'unknown';
export type AccurateRipStatus = 'verified' | 'partial' | 'mismatch' | 'not_in_db' | 'none';

export interface RipLogTrackSummary {
  track: number;
  status: 'verified' | 'mismatch' | 'not_in_db' | 'unknown';
  confidence: number | null;
  crcMatch: boolean | null;
}

export interface RipLogSummary {
  ripperVersion: string | null;
  drive: string | null;
  readMode: string | null;
  errorsCount: number;
  crcErrors: number;
  tracks: RipLogTrackSummary[];
  logChecksumPresent: boolean;
  noErrorsReported: boolean;
}

export interface ParsedRipLog {
  ripper: RipperKind;
  accurateripStatus: AccurateRipStatus;
  accurateripConfidence: number | null;
  tracksVerified: number;
  tracksTotal: number;
  checksumValid: boolean | null;
  summary: RipLogSummary;
}

/** Decode raw `.log` bytes to UTF-8 string, auto-detecting UTF-16LE, UTF-16BE, and UTF-8 BOM. */
export function decodeRipLogBytes(input: Uint8Array | Buffer): string {
  if (input.byteLength > MAX_RIP_LOG_BYTES) {
    throw new Error(`Rip log exceeds maximum size of ${MAX_RIP_LOG_BYTES} bytes`);
  }
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length === 0) return '';

  // UTF-16LE BOM: FF FE
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  // UTF-16BE BOM: FE FF
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1]!;
      swapped[i - 1] = buf[i]!;
    }
    return swapped.toString('utf16le');
  }
  // UTF-8 BOM: EF BB BF
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }

  // Heuristic for BOM-less UTF-16LE (many EAC logs on Windows): >25% of odd bytes in first 256 bytes are NUL
  const sampleLen = Math.min(buf.length, 256);
  let oddNuls = 0;
  let evenNuls = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      if ((i & 1) === 1) oddNuls++;
      else evenNuls++;
    }
  }
  if (sampleLen >= 8 && oddNuls > sampleLen / 4 && evenNuls < oddNuls / 4) {
    return buf.toString('utf16le');
  }
  if (sampleLen >= 8 && evenNuls > sampleLen / 4 && oddNuls < evenNuls / 4) {
    const swapped = Buffer.allocUnsafe(buf.length - (buf.length % 2));
    for (let i = 0; i + 1 < buf.length; i += 2) {
      swapped[i] = buf[i + 1]!;
      swapped[i + 1] = buf[i]!;
    }
    return swapped.toString('utf16le');
  }

  return buf.toString('utf8');
}

function detectRipper(text: string): { ripper: RipperKind; version: string | null } {
  const eac = /Exact Audio Copy\s+([^\r\n]+)/i.exec(text);
  if (eac) return { ripper: 'eac', version: `EAC ${eac[1]!.trim()}`.slice(0, 80) };

  const xld = /X Lossless Decoder\s+(?:version\s+)?([^\r\n]+)/i.exec(text);
  if (xld) return { ripper: 'xld', version: `XLD ${xld[1]!.trim()}`.slice(0, 80) };

  const whipper = /(?:Log created by:\s*)?whipper\s+([0-9][^\r\n]*)/i.exec(text);
  if (whipper) return { ripper: 'whipper', version: `whipper ${whipper[1]!.trim()}`.slice(0, 80) };

  return { ripper: 'unknown', version: null };
}

function extractDrive(text: string): string | null {
  const m = /(?:Used drive|Drive)\s*:\s*([^\r\n]+)/i.exec(text);
  return m ? m[1]!.trim().slice(0, 120) : null;
}

function extractReadMode(text: string): string | null {
  const m = /(?:Read mode|Ripper mode)\s*:\s*([^\r\n]+)/i.exec(text);
  return m ? m[1]!.trim().slice(0, 80) : null;
}

/**
 * Parse an EAC, XLD, or Whipper rip log into structured AccurateRip and integrity metadata.
 */
export function parseAccurateRipLog(input: string | Uint8Array | Buffer): ParsedRipLog {
  const rawText = typeof input === 'string' ? input : decodeRipLogBytes(input);
  const text = rawText.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  const lines = text.split('\n');

  const { ripper, version: ripperVersion } = detectRipper(text);
  const drive = extractDrive(text);
  const readMode = extractReadMode(text);

  const trackMap = new Map<number, RipLogTrackSummary>();
  const ensureTrack = (num: number): RipLogTrackSummary => {
    let entry = trackMap.get(num);
    if (!entry) {
      entry = { track: num, status: 'unknown', confidence: null, crcMatch: null };
      trackMap.set(num, entry);
    }
    return entry;
  };

  let currentTrack: number | null = null;
  let errorsCount = 0;
  let crcErrors = 0;
  let sawAccurateRip = false;
  let summaryAllVerified = false;
  let summaryNoneInDb = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Track header detection:
    // EAC: "Track  1" / XLD: "Track 01" / Whipper: "Track 1:" or "  Track 01:"
    const trackHdr = /^Track\s+(\d{1,3})\b\s*:?\s*$/i.exec(line);
    if (trackHdr) {
      const n = Number.parseInt(trackHdr[1]!, 10);
      if (n > 0 && n <= 200) {
        currentTrack = n;
        ensureTrack(n);
      }
      continue;
    }

    // Whipper YAML-style track header: "01:" under Tracks: or "Track 1"
    const whipperTrack = /^(\d{1,2}):\s*$/.exec(line);
    if (whipperTrack && ripper === 'whipper') {
      const n = Number.parseInt(whipperTrack[1]!, 10);
      if (n > 0 && n <= 200) {
        currentTrack = n;
        ensureTrack(n);
      }
      continue;
    }

    // AccurateRip summary block lines (EAC / XLD):
    // "Track  1  accurately ripped (confidence 42)  [ABCD1234]  (AR v2)"
    // "Track  2  cannot be verified as accurate (confidence 10)  [11112222], AccurateRip returned [33334444]"
    // "Track  3  not present in database"
    const arTrackLine = /^Track\s+(\d{1,3})\s+(.+)$/i.exec(line);
    if (arTrackLine && /accurat|not present in database|cannot be verified|mismatch|not accurately/i.test(arTrackLine[2]!)) {
      sawAccurateRip = true;
      const n = Number.parseInt(arTrackLine[1]!, 10);
      const rest = arTrackLine[2]!;
      const t = ensureTrack(n);
      if (/cannot be verified|not accurately|mismatch|differs/i.test(rest)) {
        t.status = 'mismatch';
        const conf = /confidence\s+(\d+)/i.exec(rest);
        if (conf) t.confidence = Number.parseInt(conf[1]!, 10);
      } else if (/accurately ripped/i.test(rest)) {
        t.status = 'verified';
        const conf = /confidence\s+(\d+)/i.exec(rest);
        if (conf) t.confidence = Number.parseInt(conf[1]!, 10);
      } else if (/not present in database|not in accuraterip/i.test(rest)) {
        t.status = 'not_in_db';
      }
      continue;
    }

    // XLD AccurateRip summary table: "Track 01 : OK (v1+v2, confidence 12/20, ...)" or "Track 01 : NG ..."
    const xldSummaryLine = /^Track\s+(\d{1,3})\s*:\s*(OK|NG|Not Found|No match)(.*)$/i.exec(line);
    if (xldSummaryLine) {
      sawAccurateRip = true;
      const n = Number.parseInt(xldSummaryLine[1]!, 10);
      const verdict = xldSummaryLine[2]!.toLowerCase();
      const rest = xldSummaryLine[3] ?? '';
      const t = ensureTrack(n);
      if (verdict === 'ok') {
        t.status = 'verified';
        const conf = /confidence\s+(\d+)(?:\s*\+\s*(\d+))?/i.exec(rest);
        if (conf) {
          t.confidence = Number.parseInt(conf[1]!, 10) + (conf[2] ? Number.parseInt(conf[2], 10) : 0);
        }
      } else if (verdict === 'ng' || verdict === 'no match') {
        t.status = 'mismatch';
      } else {
        t.status = 'not_in_db';
      }
      continue;
    }

    // Per-track AccurateRip lines inside track sections (EAC / XLD / Whipper)
    if (currentTrack != null) {
      const t = ensureTrack(currentTrack);

      // EAC / XLD: "Accurately ripped (confidence 42)" / "AccurateRip signature : ... (OK, confidence 15)"
      if (/Accurately ripped|AccurateRip.*(?:OK|accurately ripped|verified)/i.test(line) && !/not accurately|cannot be verified|mismatch|failed|NG/i.test(line)) {
        sawAccurateRip = true;
        t.status = 'verified';
        const conf = /confidence\s*[:=]?\s*(\d+)(?:\s*\+\s*(\d+))?/i.exec(line);
        if (conf) {
          const val = Number.parseInt(conf[1]!, 10) + (conf[2] ? Number.parseInt(conf[2], 10) : 0);
          t.confidence = t.confidence == null ? val : Math.max(t.confidence, val);
        }
      } else if (/Cannot be verified as accurate|Track not accurately ripped|AccurateRip.*(?:NG|mismatch|differs|not accurately|failed)/i.test(line)) {
        sawAccurateRip = true;
        t.status = 'mismatch';
        const conf = /confidence\s*[:=]?\s*(\d+)/i.exec(line);
        if (conf) t.confidence = Number.parseInt(conf[1]!, 10);
      } else if (/Track not present in AccurateRip|Not in AccurateRip|AccurateRip.*not found|Not found in AccurateRip/i.test(line)) {
        sawAccurateRip = true;
        if (t.status === 'unknown') t.status = 'not_in_db';
      }

      // Whipper per-track YAML fields:
      // "AccurateRip Status: Accurately ripped (confidence 23)" or "Confidence: 23"
      const whipperConf = /^Confidence\s*:\s*(\d+)\b/i.exec(line);
      if (whipperConf && ripper === 'whipper') {
        const val = Number.parseInt(whipperConf[1]!, 10);
        t.confidence = t.confidence == null ? val : Math.max(t.confidence, val);
      }

      // XLD per-track error counters: "Read error : 0" (clean) vs "Read error : 2" (error)
      const xldErr = /^(?:Read error|Skipped \(damaged sector\)|Damaged sector count|Inconsistent in damaged sector)\s*:\s*(\d+)/i.exec(line);
      if (xldErr) {
        const n = Number.parseInt(xldErr[1]!, 10);
        if (n > 0) {
          errorsCount += n;
          crcErrors += n;
          t.crcMatch = false;
        }
        continue;
      }

      // CRC match lines: EAC "Copy OK" / "Copy finished", XLD "CRC32 hash (test run)" match, Whipper "CRC: OK"
      if (/^Copy OK$/i.test(line) || /Test & Copy\s*:\s*OK/i.test(line) || /^CRC\s*:\s*OK/i.test(line)) {
        t.crcMatch = true;
      } else if (/Copy aborted|Suspicious position|Timing problem|Sync error|Read error|Track quality.*mismatch|CRC.*mismatch|Test CRC.*does not match/i.test(line)) {
        t.crcMatch = false;
        crcErrors++;
        errorsCount++;
      }
    }

    // Global AccurateRip summary banners
    if (/All tracks accurately ripped/i.test(line)) {
      sawAccurateRip = true;
      summaryAllVerified = true;
    }
    if (/None of the tracks are present in the AccurateRip database/i.test(line)) {
      sawAccurateRip = true;
      summaryNoneInDb = true;
    }
    if (/There were errors/i.test(line)) {
      if (errorsCount === 0) errorsCount = 1;
    }
  }

  // Check for log checksum / signature validity
  const checksumMatch = /(?:Log checksum|BEGIN XLD SIGNATURE|Log signature|SHA-256 hash)\s*[:=]?\s*([0-9A-Fa-f]{16,}|-+)/i.exec(text);
  const logChecksumPresent = checksumMatch !== null;
  const checksumExplicitFail = /checksum.*(?:invalid|mismatch|corrupt|failed)/i.test(text);
  const noErrorsReported = /No errors occurred/i.test(text) && errorsCount === 0;

  let checksumValid: boolean | null = null;
  if (checksumExplicitFail) {
    checksumValid = false;
  } else if (logChecksumPresent) {
    checksumValid = errorsCount === 0;
  } else if (noErrorsReported) {
    checksumValid = true;
  }

  // Sort tracks chronologically
  const tracks = [...trackMap.values()].sort((a, b) => a.track - b.track);

  // Also parse "N track(s) accurately ripped" summary when individual tracks weren't parsed
  const eacSumAcc = /(\d+)\s+track\(s\)\s+accurately ripped/i.exec(text);
  const eacSumNotInDb = /(\d+)\s+track\(s\)\s+not present in the AccurateRip database/i.exec(text);
  const eacSumMismatch = /(\d+)\s+track\(s\)\s+could not be verified as accurate/i.exec(text);

  let tracksTotal = tracks.length;
  let tracksVerified = tracks.filter((t) => t.status === 'verified').length;
  let tracksMismatch = tracks.filter((t) => t.status === 'mismatch').length;
  let tracksNotInDb = tracks.filter((t) => t.status === 'not_in_db').length;

  if (tracksTotal === 0 && (eacSumAcc || eacSumNotInDb || eacSumMismatch)) {
    sawAccurateRip = true;
    tracksVerified = eacSumAcc ? Number.parseInt(eacSumAcc[1]!, 10) : 0;
    tracksNotInDb = eacSumNotInDb ? Number.parseInt(eacSumNotInDb[1]!, 10) : 0;
    tracksMismatch = eacSumMismatch ? Number.parseInt(eacSumMismatch[1]!, 10) : 0;
    tracksTotal = tracksVerified + tracksNotInDb + tracksMismatch;
  }

  // Minimum confidence across verified tracks (weakest-link confidence)
  const verifiedConfidences = tracks
    .filter((t) => t.status === 'verified' && t.confidence != null)
    .map((t) => t.confidence!);
  const accurateripConfidence = verifiedConfidences.length > 0 ? Math.min(...verifiedConfidences) : null;

  let accurateripStatus: AccurateRipStatus;
  if (!sawAccurateRip) {
    accurateripStatus = 'none';
  } else if (tracksMismatch > 0) {
    accurateripStatus = 'mismatch';
  } else if (tracksVerified > 0 && (tracksTotal === 0 || tracksVerified >= tracksTotal || summaryAllVerified)) {
    accurateripStatus = 'verified';
  } else if (tracksVerified > 0) {
    accurateripStatus = 'partial';
  } else if (tracksNotInDb > 0 || summaryNoneInDb) {
    accurateripStatus = 'not_in_db';
  } else {
    accurateripStatus = 'none';
  }

  return {
    ripper,
    accurateripStatus,
    accurateripConfidence,
    tracksVerified,
    tracksTotal,
    checksumValid,
    summary: {
      ripperVersion,
      drive,
      readMode,
      errorsCount,
      crcErrors,
      tracks,
      logChecksumPresent,
      noErrorsReported,
    },
  };
}
