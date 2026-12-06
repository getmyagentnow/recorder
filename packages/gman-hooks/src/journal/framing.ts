// Length-prefixed record framing. A frame is:
//
//   magic(4) | HEADER_LEN(4 BE) | PAYLOAD_LEN(4 BE) | CRC32(4 BE) | HEADER_JSON | payload
//
// The length prefixes + CRC let the reader detect a torn/interleaved append
// (from a crashed or terminated async hook) and skip it deterministically,
// rather than trusting O_APPEND atomicity for unbounded writes.

import type { JournalHeader } from "../types";

export const MAGIC = Buffer.from("GMJ1", "ascii");
const HEADER_OVERHEAD = 4 + 4 + 4 + 4; // magic + hlen + plen + crc

// Small, dependency-free CRC32.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Encode one frame. The whole thing is written in a single append. */
export function encodeFrame(header: JournalHeader, payload: Buffer): Buffer {
  const headerJson = Buffer.from(JSON.stringify(header), "utf8");
  const body = Buffer.concat([headerJson, payload]);
  const crc = crc32(body);
  const prefix = Buffer.alloc(HEADER_OVERHEAD);
  MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(headerJson.length, 4);
  prefix.writeUInt32BE(payload.length, 8);
  prefix.writeUInt32BE(crc, 12);
  return Buffer.concat([prefix, body]);
}

export interface DecodedFrame {
  header: JournalHeader;
  payload: Buffer;
  /** Total bytes consumed from `buf` at `offset`. */
  size: number;
  offset: number;
}

export type FrameScan =
  | { kind: "ok"; frame: DecodedFrame; next: number }
  | { kind: "incomplete" } // not enough bytes yet (tail still being written)
  | { kind: "corrupt"; skipTo: number }; // torn/interleaved — resync at next MAGIC

function indexOfMagic(buf: Buffer, from: number): number {
  return buf.indexOf(MAGIC, from);
}

/**
 * Try to decode one frame starting at `offset`. On corruption, return the next
 * Magic position so the reader can resync deterministically (skip torn bytes).
 *
 * Length fields are validated against `maxFrameBytes` before they are
 * trusted for buffer math. An impossible length is classified as corruption
 * (resync at next magic) rather than an eternal "incomplete tail" that would
 * block recovery of valid frames after it.
 */
export function decodeFrameAt(buf: Buffer, offset: number, maxFrameBytes = 256 * 1024): FrameScan {
  if (offset + HEADER_OVERHEAD > buf.length) return { kind: "incomplete" };
  if (!buf.subarray(offset, offset + 4).equals(MAGIC)) {
    const nextMagic = indexOfMagic(buf, offset + 1);
    return { kind: "corrupt", skipTo: nextMagic === -1 ? buf.length : nextMagic };
  }
  const hlen = buf.readUInt32BE(offset + 4);
  const plen = buf.readUInt32BE(offset + 8);
  const crc = buf.readUInt32BE(offset + 12);
  // Bound-check lengths before any allocation/slice.
  const claimed = HEADER_OVERHEAD + hlen + plen;
  if (hlen > maxFrameBytes || plen > maxFrameBytes || claimed > maxFrameBytes) {
    const nextMagic = indexOfMagic(buf, offset + 1);
    return { kind: "corrupt", skipTo: nextMagic === -1 ? buf.length : nextMagic };
  }
  const bodyStart = offset + HEADER_OVERHEAD;
  const bodyEnd = bodyStart + hlen + plen;
  if (bodyEnd > buf.length) return { kind: "incomplete" };
  const body = buf.subarray(bodyStart, bodyEnd);
  if (crc32(body) !== crc) {
    const nextMagic = indexOfMagic(buf, offset + 1);
    return { kind: "corrupt", skipTo: nextMagic === -1 ? buf.length : nextMagic };
  }
  let header: JournalHeader;
  try {
    header = JSON.parse(body.subarray(0, hlen).toString("utf8")) as JournalHeader;
  } catch {
    const nextMagic = indexOfMagic(buf, offset + 1);
    return { kind: "corrupt", skipTo: nextMagic === -1 ? buf.length : nextMagic };
  }
  return {
    kind: "ok",
    frame: { header, payload: Buffer.from(body.subarray(hlen)), size: bodyEnd - offset, offset },
    next: bodyEnd,
  };
}

export interface ScanResult {
  frames: DecodedFrame[];
  corruptRecords: number;
  /** Offset of the first byte not yet consumed (an incomplete tail). */
  consumed: number;
}

/** Scan a whole buffer into frames, resyncing past corruption. */
export function scanFrames(buf: Buffer, from = 0, maxFrameBytes = 256 * 1024): ScanResult {
  const frames: DecodedFrame[] = [];
  let corrupt = 0;
  let pos = from;
  while (pos < buf.length) {
    const r = decodeFrameAt(buf, pos, maxFrameBytes);
    if (r.kind === "ok") {
      frames.push(r.frame);
      pos = r.next;
    } else if (r.kind === "incomplete") {
      break;
    } else {
      corrupt += 1;
      pos = r.skipTo;
    }
  }
  return { frames, corruptRecords: corrupt, consumed: pos };
}
