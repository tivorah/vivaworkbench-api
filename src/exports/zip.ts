/**
 * A ZIP file written as it goes, so an export of any size never has to sit in memory or on disk.
 *
 * Generated text (the CSV files) is deflated while it streams, with its checksum and sizes written after the data
 * (a "data descriptor"). Uploaded files are already in memory one at a time, so their sizes are known up front; files
 * that are already compressed (PDF, pictures, audio, Office documents) are stored as they are.
 *
 * Every entry must be under 4 GiB; the archive as a whole may be larger (ZIP64 end records are written when needed).
 */
import { Readable } from "node:stream";
import { pipeline } from "node:stream";
import { createDeflateRaw, crc32, deflateRawSync } from "node:zlib";

const MAX_32 = 0xffffffff;
const MAX_16 = 0xffff;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;

interface Written { name: Buffer; flags: number; method: number; crc: number; compressed: number; size: number; offset: number }

function dosDateTime(when: Date) {
  const year = Math.max(1980, when.getFullYear());
  return {
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
  };
}

/** Names inside the archive: forward slashes, no leading slash, no "..", nothing a file system would choke on. */
export function safeEntryName(name: string) {
  const parts = name.split("/").map((part) => part.replace(/[\u0000-\u001f\u007f\\:*?"<>|]/g, "_").replace(/^\.+/, "_").trim().slice(0, 150)).filter(Boolean);
  if (!parts.length) throw new Error("ZIP entry needs a name");
  return parts.join("/");
}

export class ZipWriter {
  private offset = 0;
  private readonly entries: Written[] = [];
  private readonly stamp: { time: number; date: number };
  private finished = false;

  constructor(when = new Date()) { this.stamp = dosDateTime(when); }

  /** How many bytes have been produced so far. */
  get bytesWritten() { return this.offset; }

  private emit(chunk: Buffer) { this.offset += chunk.length; return chunk; }

  private localHeader(name: Buffer, flags: number, method: number, crc: number, compressed: number, size: number) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(this.stamp.time, 10);
    header.writeUInt16LE(this.stamp.date, 12);
    header.writeUInt32LE(crc >>> 0, 14);
    header.writeUInt32LE(compressed, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    return Buffer.concat([header, name]);
  }

  /** A file whose bytes are all in hand. Already-compressed formats are stored; anything else is deflated. */
  *file(name: string, content: Buffer, options: { compress?: boolean } = {}): Generator<Buffer> {
    if (this.finished) throw new Error("ZIP already finished");
    if (content.length >= MAX_32) throw new Error("ZIP entry too large");
    const encoded = Buffer.from(safeEntryName(name), "utf8");
    const compress = options.compress ?? true;
    const body = compress ? deflateRawSync(content, { level: 6 }) : content;
    const crc = crc32(content);
    const entry: Written = { name: encoded, flags: FLAG_UTF8, method: compress ? 8 : 0, crc, compressed: body.length, size: content.length, offset: this.offset };
    yield this.emit(this.localHeader(encoded, entry.flags, entry.method, crc, body.length, content.length));
    yield this.emit(body);
    this.entries.push(entry);
  }

  /** A file produced piece by piece (a CSV being written), deflated as it streams. */
  async *stream(name: string, source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    if (this.finished) throw new Error("ZIP already finished");
    const encoded = Buffer.from(safeEntryName(name), "utf8");
    const entry: Written = { name: encoded, flags: FLAG_UTF8 | FLAG_DESCRIPTOR, method: 8, crc: 0, compressed: 0, size: 0, offset: this.offset };
    yield this.emit(this.localHeader(encoded, entry.flags, 8, 0, 0, 0));
    let crc = 0;
    let size = 0;
    async function* counted() {
      for await (const chunk of source) { crc = crc32(chunk, crc); size += chunk.length; yield chunk; }
    }
    const deflate = createDeflateRaw({ level: 6 });
    // pipeline passes a failure in the source on to the deflate stream, so the loop below throws it.
    pipeline(Readable.from(counted()), deflate, () => undefined);
    for await (const chunk of deflate as AsyncIterable<Buffer>) { entry.compressed += chunk.length; yield this.emit(chunk); }
    if (size >= MAX_32 || entry.compressed >= MAX_32) throw new Error("ZIP entry too large");
    entry.crc = crc;
    entry.size = size;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(entry.compressed, 8);
    descriptor.writeUInt32LE(size, 12);
    yield this.emit(descriptor);
    this.entries.push(entry);
  }

  /** The central directory and end records. Nothing may be added after this. */
  *finish(): Generator<Buffer> {
    if (this.finished) throw new Error("ZIP already finished");
    this.finished = true;
    const directoryStart = this.offset;
    for (const entry of this.entries) {
      const far = entry.offset >= MAX_32;
      const extra = far ? Buffer.alloc(12) : Buffer.alloc(0);
      if (far) { extra.writeUInt16LE(0x0001, 0); extra.writeUInt16LE(8, 2); extra.writeBigUInt64LE(BigInt(entry.offset), 4); }
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE((3 << 8) | 45, 4); // made on Unix, so the permissions below are read
      header.writeUInt16LE(far ? 45 : 20, 6);
      header.writeUInt16LE(entry.flags, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(this.stamp.time, 12);
      header.writeUInt16LE(this.stamp.date, 14);
      header.writeUInt32LE(entry.crc >>> 0, 16);
      header.writeUInt32LE(entry.compressed, 20);
      header.writeUInt32LE(entry.size, 24);
      header.writeUInt16LE(entry.name.length, 28);
      header.writeUInt16LE(extra.length, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(((0o100644 << 16) >>> 0), 38); // a regular file, rw-r--r--
      header.writeUInt32LE(far ? MAX_32 : entry.offset, 42);
      yield this.emit(Buffer.concat([header, entry.name, extra]));
    }
    const directorySize = this.offset - directoryStart;
    const needs64 = this.entries.length >= MAX_16 || directoryStart >= MAX_32 || directorySize >= MAX_32;
    if (needs64) {
      const record = Buffer.alloc(56);
      const recordOffset = this.offset;
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE((3 << 8) | 45, 12);
      record.writeUInt16LE(45, 14);
      record.writeUInt32LE(0, 16);
      record.writeUInt32LE(0, 20);
      record.writeBigUInt64LE(BigInt(this.entries.length), 24);
      record.writeBigUInt64LE(BigInt(this.entries.length), 32);
      record.writeBigUInt64LE(BigInt(directorySize), 40);
      record.writeBigUInt64LE(BigInt(directoryStart), 48);
      yield this.emit(record);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeUInt32LE(0, 4);
      locator.writeBigUInt64LE(BigInt(recordOffset), 8);
      locator.writeUInt32LE(1, 16);
      yield this.emit(locator);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(Math.min(this.entries.length, MAX_16), 8);
    end.writeUInt16LE(Math.min(this.entries.length, MAX_16), 10);
    end.writeUInt32LE(Math.min(directorySize, MAX_32), 12);
    end.writeUInt32LE(Math.min(directoryStart, MAX_32), 16);
    end.writeUInt16LE(0, 20);
    yield this.emit(end);
  }
}
