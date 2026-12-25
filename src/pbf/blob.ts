import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { inflateSync, brotliDecompressSync, zstdDecompressSync } from 'node:zlib';
import { Reader, readU32BE } from './reader.ts';

export interface Blob {
  type: string;
  data: Uint8Array;
  offset: number;
}

function parseBlobHeader(buf: Uint8Array): { type: string; datasize: number } {
  const r = new Reader(buf);
  let type = '';
  let datasize = 0;
  while (!r.done) {
    const field = r.tag();
    if (field === 1) type = r.string();
    else if (field === 3) datasize = r.varint();
    else r.skip();
  }
  return { type, datasize };
}

function parseBlob(buf: Uint8Array): Uint8Array {
  const r = new Reader(buf);
  let raw: Uint8Array | null = null;
  let compressed: Uint8Array | null = null;
  let codec = '';

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: raw = r.bytes(); break;
      case 2: r.varint(); break;
      case 3: compressed = r.bytes(); codec = 'zlib'; break;
      case 4: r.bytes(); codec = 'lzma'; break;
      case 6: r.bytes(); codec = 'lz4'; break;
      case 7: compressed = r.bytes(); codec = 'zstd'; break;
      default: r.skip();
    }
  }

  if (raw) return raw;
  if (!compressed) throw new Error(`blob has no payload (codec=${codec || 'none'})`);

  switch (codec) {
    case 'zlib': return inflateSync(compressed);
    case 'zstd': return zstdDecompressSync(compressed);
    case 'brotli': return brotliDecompressSync(compressed);
    default: throw new Error(`unsupported blob compression: ${codec}`);
  }
}

export async function* readBlobs(path: string): AsyncGenerator<Blob> {
  const fh: FileHandle = await open(path, 'r');
  try {
    const stat = await fh.stat();
    const size = stat.size;
    if (!stat.isFile() || size === 0) throw new Error(`${path} is empty or not a file`);
    const lenBuf = new Uint8Array(4);
    let offset = 0;

    while (offset < size) {
      const startOffset = offset;

      const got = await fh.read(lenBuf, 0, 4, offset);
      if (got.bytesRead === 0) break;
      if (got.bytesRead < 4) throw new Error(`truncated blob length at ${offset}`);
      offset += 4;

      const headerLen = readU32BE(lenBuf, 0);
      // Blob headers are limited to 64 KiB.
      if (headerLen > 64 * 1024) {
        throw new Error(`implausible BlobHeader length ${headerLen} at ${offset - 4}`);
      }

      if (offset + headerLen > size) throw new Error(`${path} is cut off at ${size} bytes`);

      const headerBuf = new Uint8Array(headerLen);
      await fh.read(headerBuf, 0, headerLen, offset);
      offset += headerLen;

      const { type, datasize } = parseBlobHeader(headerBuf);

      if (offset + datasize > size) throw new Error(`${path} is cut off at ${size} bytes`);

      const blobBuf = new Uint8Array(datasize);
      await fh.read(blobBuf, 0, datasize, offset);
      offset += datasize;

      yield { type, data: parseBlob(blobBuf), offset: startOffset };
    }
  } finally {
    await fh.close();
  }
}
