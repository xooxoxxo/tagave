/**
 * Tests for artFetch bounded remote image download & sharp pixel cap (O-09).
 */
import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { readBoundedBuffer } from './artFetch.js';
import { MAX_COVER_INPUT_PIXELS, toThumb } from '../../lib/coverThumbs.js';

describe('artFetch bounded remote download (O-09)', () => {
  it('reads a response within maxBytes', async () => {
    const resp = new Response('hello-image-bytes', { status: 200, headers: { 'content-length': '17' } });
    const buf = await readBoundedBuffer(resp, 64);
    expect(buf.toString('utf8')).toBe('hello-image-bytes');
  });

  it('rejects responses whose Content-Length exceeds maxBytes', async () => {
    const resp = new Response('x'.repeat(100), { status: 200, headers: { 'content-length': '100' } });
    await expect(readBoundedBuffer(resp, 50)).rejects.toThrow(/exceeds 50 bytes/);
  });

  it('rejects streamed responses without Content-Length that exceed maxBytes', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(30));
        controller.enqueue(new Uint8Array(30));
        controller.close();
      },
    });
    const resp = new Response(stream, { status: 200 });
    await expect(readBoundedBuffer(resp, 50)).rejects.toThrow(/exceeds 50 bytes/);
  });
});

describe('coverThumbs decompression-bomb pixel cap (O-09)', () => {
  it('sets MAX_COVER_INPUT_PIXELS to 50 MP and thumbnails normal images', async () => {
    expect(MAX_COVER_INPUT_PIXELS).toBe(50_000_000);
    const png = await sharp({
      create: { width: 400, height: 400, channels: 3, background: { r: 20, g: 40, b: 80 } },
    }).png().toBuffer();

    const { thumb, width, height } = await toThumb(png);
    expect(width).toBe(400);
    expect(height).toBe(400);
    expect(thumb.length).toBeGreaterThan(0);
  });
});
