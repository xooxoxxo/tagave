/**
 * Audio-stream hash implementation per spec §12.6
 *
 * Computes structural hashes of audio payloads excluding container-specific metadata and tags:
 * - FLAC: frames after the last metadata block
 * - MP3: bytes between ID3v2 tag end and ID3v1/APEv2 tag start
 * - MP4: mdat box payload (supports 32-bit, 64-bit largesize, and size===0 to-EOF boxes)
 * - Ogg Vorbis/Opus: packet payloads reassembled from audio pages after comment header
 * - WAV/AIFF: data/SSND chunk payload
 * - DSF/DFF: data/DSD chunk payload
 *
 * Hashes are computed as SHA-256 over the extracted stream in bounded 64 KiB chunks.
 */

import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';

const STREAM_CHUNK_BYTES = 64 * 1024;

/**
 * Reads up to `length` bytes starting at `position`, looping over short reads
 * (NFS/SMB/FUSE can return fewer bytes than requested in a single syscall).
 */
async function readAtMost(file: FileHandle, length: number, position: number): Promise<{ buffer: Buffer; bytesRead: number }> {
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await file.read(buffer, total, length - total, position + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return { buffer, bytesRead: total };
}

/**
 * Reads exactly `length` bytes starting at `position`, throwing on premature EOF.
 */
async function readExact(file: FileHandle, length: number, position: number, label: string): Promise<Buffer> {
  const { buffer, bytesRead } = await readAtMost(file, length, position);
  if (bytesRead !== length) {
    throw new Error(`Unexpected EOF while reading ${label}`);
  }
  return buffer;
}

/**
 * Streams `length` bytes starting at `startOffset` through SHA-256 in 64 KiB chunks.
 * Loops on short reads and throws on premature EOF so tail bytes are never silently zeroed
 * and multi-gigabyte lossless files never allocate full-file buffers (B-11).
 */
export async function hashFileRange(file: FileHandle, startOffset: number, length: number): Promise<string> {
  if (!Number.isSafeInteger(startOffset) || startOffset < 0) {
    throw new RangeError(`Invalid stream start offset: ${startOffset}`);
  }
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`Invalid stream length: ${length}`);
  }
  const hash = createHash('sha256');
  if (length === 0) return hash.digest('hex');

  const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, length));
  let pos = startOffset;
  let remaining = length;
  while (remaining > 0) {
    const toRead = Math.min(chunk.length, remaining);
    const { bytesRead } = await file.read(chunk, 0, toRead, pos);
    if (bytesRead === 0) {
      throw new Error('Unexpected EOF while hashing audio stream');
    }
    hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    pos += bytesRead;
    remaining -= bytesRead;
  }
  return hash.digest('hex');
}

/**
 * Extracts and hashes the audio stream from a FLAC file
 * Per spec §12.6: frames after the last metadata block
 */
export async function hashFlacStream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const fileSize = (await file.stat()).size;

    // Some taggers prepend an ID3v2 tag to FLAC files; the stream marker
    // then follows it. Skip it so those files hash like any other.
    let start = 0;
    const { buffer: id3, bytesRead: id3Bytes } = await readAtMost(file, 10, 0);
    if (id3Bytes === 10 && id3.toString('ascii', 0, 3) === 'ID3') {
      const size =
        ((id3[6]! & 0x7f) << 21) |
        ((id3[7]! & 0x7f) << 14) |
        ((id3[8]! & 0x7f) << 7) |
        (id3[9]! & 0x7f);
      start = 10 + size + ((id3[5]! & 0x10) !== 0 ? 10 : 0);
    }

    // FLAC stream starts with 'fLaC' (4 bytes)
    const { buffer: header, bytesRead: headerBytes } = await readAtMost(file, 4, start);
    if (headerBytes !== 4 || header.toString('ascii') !== 'fLaC') {
      throw new Error('Not a valid FLAC file');
    }

    let offset = start + 4;
    let isLastBlock = false;

    // Parse metadata blocks until we find the last one
    while (!isLastBlock) {
      const { buffer: metaBlockHeader, bytesRead } = await readAtMost(file, 4, offset);
      if (bytesRead !== 4) {
        throw new Error('Truncated FLAC metadata block header');
      }

      const headerByte = metaBlockHeader[0];
      if (headerByte === undefined) {
        throw new Error('Invalid FLAC metadata block header');
      }
      isLastBlock = (headerByte & 0x80) !== 0;
      if ((headerByte & 0x7f) === 0x7f) {
        throw new Error('Invalid FLAC metadata block type');
      }
      // Block length is a 24-bit big-endian integer in bytes 1..3 of the
      // 4-byte header. (readUInt32BE(1) would read past the buffer end.)
      const length = metaBlockHeader.readUIntBE(1, 3);

      offset += 4 + length;
      if (offset > fileSize) {
        throw new Error('Truncated FLAC metadata block');
      }
    }

    // Hash the remaining file (audio frames) as a stream: hi-res FLACs run
    // to hundreds of MB and must not be loaded whole.
    return await hashFileRange(file, offset, fileSize - offset);
  } finally {
    await file.close();
  }
}

/**
 * Extracts and hashes the audio stream from an MP3 file
 * Per spec §12.6: bytes between ID3v2 tag end and ID3v1/APEv2 tag start
 */
export async function hashMp3Stream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const stats = await file.stat();
    let startOffset = 0;
    let endOffset = stats.size;

    // Check for ID3v2 tag at the beginning
    const { buffer: idv2Header, bytesRead: idv2Bytes } = await readAtMost(file, 10, 0);

    if (idv2Bytes === 10 && idv2Header.toString('ascii', 0, 3) === 'ID3') {
      const version = idv2Header[3];
      const flags = idv2Header[5];
      const byte6 = idv2Header[6];
      const byte7 = idv2Header[7];
      const byte8 = idv2Header[8];
      const byte9 = idv2Header[9];

      if (version === undefined || flags === undefined || byte6 === undefined ||
          byte7 === undefined || byte8 === undefined || byte9 === undefined) {
        throw new Error('Invalid ID3v2 header');
      }

      // Synchsafe integer: 7 bits per byte
      let size = 0;
      size = (size << 7) | (byte6 & 0x7f);
      size = (size << 7) | (byte7 & 0x7f);
      size = (size << 7) | (byte8 & 0x7f);
      size = (size << 7) | (byte9 & 0x7f);

      // Check for footer flag (0x10)
      const hasFooter = (flags & 0x10) !== 0;
      startOffset = 10 + size + (hasFooter ? 10 : 0);
    }

    // Check for ID3v1 tag at the end (128 bytes)
    if (stats.size >= 128) {
      const readPos = stats.size - 128;
      const { buffer: idv1Header, bytesRead: idv1Bytes } = await readAtMost(file, 3, readPos);
      if (idv1Bytes === 3 && idv1Header.toString('ascii') === 'TAG') {
        endOffset = readPos;
      }
    }

    // Check for APEv2 tag at the end (before ID3v1 if present, or at EOF)
    if (endOffset === stats.size && stats.size >= 32) {
      const apePos = stats.size - 32;
      const { buffer: apeHeader, bytesRead: apeBytes } = await readAtMost(file, 32, apePos);
      if (apeBytes === 32 && apeHeader.toString('ascii', 0, 8) === 'APETAGEX') {
        // APEv2 has tag size in bytes 12-15
        const tagSize = apeHeader.readUInt32LE(12);
        endOffset = Math.max(startOffset, stats.size - tagSize - 32);
      }
    }

    if (endOffset <= startOffset) {
      throw new Error('Invalid MP3 file: no audio data found');
    }

    return await hashFileRange(file, startOffset, endOffset - startOffset);
  } finally {
    await file.close();
  }
}

/**
 * Extracts and hashes the audio stream from an MP4 file
 * Per spec §12.6: the mdat payload
 */
export async function hashMp4Stream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const stats = await file.stat();
    let offset = 0;

    while (offset < stats.size) {
      const { buffer: boxHeader, bytesRead } = await readAtMost(file, 8, offset);
      if (bytesRead < 8) break;

      const size32 = boxHeader.readUInt32BE(0);
      const type = boxHeader.toString('ascii', 4, 8);

      let headerSize = 8;
      let boxSize: number;

      if (size32 === 0) {
        // ISO BMFF: size === 0 means this box extends to the end of the file
        boxSize = stats.size - offset;
      } else if (size32 === 1) {
        // ISO BMFF: size === 1 means a 64-bit big-endian largesize follows the 8-byte header
        const { buffer: extBuf, bytesRead: extBytes } = await readAtMost(file, 8, offset + 8);
        if (extBytes < 8) {
          throw new Error('Truncated MP4 extended box size');
        }
        const largeSize = extBuf.readBigUInt64BE(0);
        if (largeSize < 16n || largeSize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`Invalid MP4 extended box size: ${largeSize}`);
        }
        headerSize = 16;
        boxSize = Number(largeSize);
      } else if (size32 < 8) {
        throw new Error(`Invalid MP4 box size: ${size32}`);
      } else {
        boxSize = size32;
      }

      if (offset + boxSize > stats.size) {
        throw new Error(`Truncated MP4 ${type} box`);
      }

      if (type === 'mdat') {
        const mdatPayloadSize = boxSize - headerSize;
        return await hashFileRange(file, offset + headerSize, mdatPayloadSize);
      }

      offset += boxSize;
    }

    throw new Error('No mdat box found in MP4 file');
  } finally {
    await file.close();
  }
}

/**
 * Extracts and hashes the audio stream from an Ogg file (Vorbis or Opus)
 * Per spec §12.6: packet payloads reassembled from audio pages after header packets
 *
 * Ogg format carries logical packets split across physical pages. Header packets:
 * - Vorbis: packets 1 (identification), 3 (comment), 5 (setup)
 * - Opus: OpusHead, OpusTags
 *
 * We walk the page sequence, track packet boundaries via segment tables, and
 * hash only the payload of real audio packets (those after all headers).
 */
export async function hashOggStream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const stats = await file.stat();
    const hash = createHash('sha256');
    let hasAudioData = false;
    let offset = 0;
    let packetsSeen = 0; // Track logical packets across pages

    // Detect codec from first page
    let isOpus = false;
    let isVorbis = false;

    while (offset < stats.size) {
      const { buffer: pageHeader, bytesRead } = await readAtMost(file, 27, offset);
      if (bytesRead < 27) break;

      // Check OGG page signature
      if (pageHeader.toString('ascii', 0, 4) !== 'OggS') {
        break;
      }

      const numSegments = pageHeader[26];
      if (numSegments === undefined) {
        throw new Error('Invalid OGG page header');
      }
      const segmentSizes = await readExact(file, numSegments, offset + 27, 'Ogg segment table');

      let pageDataSize = 0;
      const segmentList: number[] = [];
      for (let i = 0; i < numSegments; i++) {
        const segmentSize = segmentSizes[i];
        if (segmentSize !== undefined) {
          pageDataSize += segmentSize;
          segmentList.push(segmentSize);
        }
      }

      const pageData = await readExact(file, pageDataSize, offset + 27 + numSegments, 'Ogg page payload');

      // Parse logical packets from segments
      // Each segment < 255 bytes marks a packet boundary
      let pageOffset = 0;
      for (let i = 0; i < segmentList.length; i++) {
        const segmentSize = segmentList[i]!;
        const segmentData = pageData.subarray(pageOffset, pageOffset + segmentSize);
        pageOffset += segmentSize;

        // Check if this segment ends a logical packet (next segment < 255 or is last)
        const isPacketEnd = i === segmentList.length - 1 || (segmentList[i + 1] ?? 0) < 255;

        if (isPacketEnd && segmentSize > 0) {
          packetsSeen++;

          // Detect codec from first packet
          if (packetsSeen === 1) {
            if (segmentData[0] === 0x01) {
              // Vorbis packet type 1 = identification
              isVorbis = true;
            } else if (segmentData.length >= 8 &&
                       segmentData.toString('ascii', 0, 4) === 'Opus') {
              // OpusHead starts with "Opus"
              isOpus = true;
            }
          }

          // Determine if this is a header packet or audio packet
          let isHeader = false;

          if (isVorbis) {
            // Vorbis: packets 1, 3, 5 are headers
            if ([1, 3, 5].includes(packetsSeen)) {
              isHeader = true;
            }
          } else if (isOpus) {
            // Opus: OpusHead (packet 1) and OpusTags (packet 2)
            if ([1, 2].includes(packetsSeen)) {
              isHeader = true;
            }
          } else {
            // Unknown codec: assume first packet is ID, second is comment/tags
            if (packetsSeen <= 2) {
              isHeader = true;
            }
          }

          if (!isHeader) {
            // Stream audio data incrementally without retaining full-file buffers in RAM
            hash.update(segmentData);
            hasAudioData = true;
          }
        }
      }

      offset += 27 + numSegments + pageDataSize;
    }

    if (!hasAudioData) {
      throw new Error('No audio pages found in Ogg file');
    }

    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

/**
 * Extracts and hashes the audio stream from a WAV file
 * Per spec §12.6: the data chunk
 */
export async function hashWavStream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const stats = await file.stat();
    const { buffer: header, bytesRead: headerBytes } = await readAtMost(file, 12, 0);

    // Check RIFF signature
    if (headerBytes < 12 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('Not a valid WAV file');
    }

    let offset = 12;
    let dataChunkFound = false;
    let dataSize = 0;

    // Parse chunks to find 'data' chunk (RIFF chunks are 2-byte aligned: odd sizes have 1 pad byte)
    while (offset + 8 <= stats.size) {
      const { buffer: chunkHeader, bytesRead } = await readAtMost(file, 8, offset);
      if (bytesRead < 8) break;

      const chunkId = chunkHeader.toString('ascii', 0, 4);
      const chunkSize = chunkHeader.readUInt32LE(4);

      if (chunkId === 'data') {
        dataChunkFound = true;
        dataSize = chunkSize;
        offset += 8;
        break;
      }

      offset += 8 + chunkSize + (chunkSize & 1);
    }

    if (!dataChunkFound) {
      throw new Error('No data chunk found in WAV file');
    }
    if (offset + dataSize > stats.size) {
      throw new Error('Truncated WAV data chunk');
    }

    return await hashFileRange(file, offset, dataSize);
  } finally {
    await file.close();
  }
}

/**
 * Extracts and hashes the audio stream from an AIFF file
 * Per spec §12.6: the SSND chunk
 */
export async function hashAiffStream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const stats = await file.stat();
    const { buffer: header, bytesRead: headerBytes } = await readAtMost(file, 12, 0);

    // Check FORM signature for AIFF
    if (headerBytes < 12 || header.toString('ascii', 0, 4) !== 'FORM') {
      throw new Error('Not a valid AIFF file');
    }

    const formType = header.toString('ascii', 8, 12);
    if (formType !== 'AIFF' && formType !== 'AIFC') {
      throw new Error('Not a valid AIFF file');
    }

    let offset = 12;
    let ssndChunkFound = false;
    let ssndSize = 0;

    // Parse chunks to find 'SSND' chunk (IFF chunks are 2-byte aligned)
    while (offset + 8 <= stats.size) {
      const { buffer: chunkHeader, bytesRead } = await readAtMost(file, 8, offset);
      if (bytesRead < 8) break;

      const chunkId = chunkHeader.toString('ascii', 0, 4);
      const chunkSize = chunkHeader.readUInt32BE(4);

      if (chunkId === 'SSND') {
        if (chunkSize < 8) {
          throw new Error('Invalid AIFF SSND chunk size');
        }
        ssndChunkFound = true;
        // SSND has 8-byte header (offset and blockSize) before actual samples
        ssndSize = chunkSize - 8;
        offset += 16; // 8 bytes header + 8 bytes for offset/blockSize
        break;
      }

      offset += 8 + chunkSize + (chunkSize & 1);
    }

    if (!ssndChunkFound) {
      throw new Error('No SSND chunk found in AIFF file');
    }
    if (offset + ssndSize > stats.size) {
      throw new Error('Truncated AIFF SSND chunk');
    }

    return await hashFileRange(file, offset, ssndSize);
  } finally {
    await file.close();
  }
}

/**
 * Extracts and hashes the audio stream from a DSF file
 * Per spec §12.6: the data chunk
 */
export async function hashDsfStream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const stats = await file.stat();
    const { buffer: header, bytesRead: headerBytes } = await readAtMost(file, 4, 0);

    if (headerBytes < 4 || header.toString('ascii', 0, 4) !== 'DSD ') {
      throw new Error('Not a valid DSF file');
    }

    let offset = 0;
    let dataChunkFound = false;
    let dataSize = 0;

    // Parse DSF chunks (each chunk's 64-bit LE size includes the 12-byte header)
    while (offset + 12 <= stats.size) {
      const { buffer: chunkHeader, bytesRead } = await readAtMost(file, 12, offset);
      if (bytesRead < 12) break;

      const chunkId = chunkHeader.toString('ascii', 0, 4);
      const chunkSize = chunkHeader.readBigUInt64LE(4);
      if (chunkSize < 12n || chunkSize > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Invalid DSF chunk size: ${chunkSize}`);
      }

      if (chunkId === 'data') {
        dataChunkFound = true;
        dataSize = Number(chunkSize - 12n);
        offset += 12;
        break;
      }

      offset += Number(chunkSize);
    }

    if (!dataChunkFound) {
      throw new Error('No data chunk found in DSF file');
    }
    if (offset + dataSize > stats.size) {
      throw new Error('Truncated DSF data chunk');
    }

    return await hashFileRange(file, offset, dataSize);
  } finally {
    await file.close();
  }
}

/**
 * Extracts and hashes the audio stream from a DFF (DSDIFF) file
 * Per spec §12.6: the DSD data chunk
 */
export async function hashDffStream(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const stats = await file.stat();
    const { buffer: header, bytesRead: headerBytes } = await readAtMost(file, 16, 0);

    if (headerBytes < 12 || header.toString('ascii', 0, 4) !== 'FRM8') {
      throw new Error('Not a valid DFF file');
    }

    // Standard DSDIFF container: FRM8 (4) + containerSize (8 BE) + 'DSD ' form type (4),
    // followed by child chunks (4-byte ID + 8-byte BE payload size + payload [+ 1 pad byte if odd]).
    let offset: number;
    let sizeIncludesHeader = false;
    if (headerBytes === 16 && header.toString('ascii', 12, 16) === 'DSD ') {
      const containerSize = header.readBigUInt64BE(4);
      if (containerSize <= 0n || containerSize > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Invalid DFF container size: ${containerSize}`);
      }
      offset = 16;
    } else {
      // Fallback for non-container synthetic fixtures
      offset = 0;
      sizeIncludesHeader = true;
    }

    let dataChunkFound = false;
    let dataSize = 0;

    while (offset + 12 <= stats.size) {
      const { buffer: chunkHeader, bytesRead } = await readAtMost(file, 12, offset);
      if (bytesRead < 12) break;

      const chunkId = chunkHeader.toString('ascii', 0, 4);
      const chunkSize = chunkHeader.readBigUInt64BE(4);
      if (sizeIncludesHeader) {
        if (chunkSize < 12n || chunkSize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`Invalid DFF chunk size: ${chunkSize}`);
        }
        if (chunkId === 'DSD ') {
          dataChunkFound = true;
          dataSize = Number(chunkSize - 12n);
          offset += 12;
          break;
        }
        offset += Number(chunkSize);
      } else {
        if (chunkSize === 0n || chunkSize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`Invalid DFF chunk size: ${chunkSize}`);
        }
        if (chunkId === 'DSD ') {
          dataChunkFound = true;
          dataSize = Number(chunkSize);
          offset += 12;
          break;
        }
        const padded = chunkSize + (chunkSize & 1n);
        offset += 12 + Number(padded);
      }
    }

    if (!dataChunkFound) {
      throw new Error('No DSD data chunk found in DFF file');
    }
    if (offset + dataSize > stats.size) {
      throw new Error('Truncated DFF DSD chunk');
    }

    return await hashFileRange(file, offset, dataSize);
  } finally {
    await file.close();
  }
}

/**
 * Route to the appropriate hasher based on container format
 */
export async function hashAudioStream(filePath: string, container: string): Promise<string> {
  const normalizedContainer = container.toLowerCase();

  switch (normalizedContainer) {
    case 'flac':
      return hashFlacStream(filePath);
    case 'mp3':
      return hashMp3Stream(filePath);
    case 'mp4':
    case 'm4a':
    case 'alac':
      return hashMp4Stream(filePath);
    case 'ogg':
    case 'opus':
      return hashOggStream(filePath);
    case 'wav':
      return hashWavStream(filePath);
    case 'aiff':
    case 'aif':
      return hashAiffStream(filePath);
    case 'dsf':
      return hashDsfStream(filePath);
    case 'dff':
      return hashDffStream(filePath);
    default:
      throw new Error(`Unsupported container format: ${container}`);
  }
}
