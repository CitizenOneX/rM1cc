// Turns pen strokes into a PNG for Claude to look at: black ink on white,
// cropped to the ink with a margin. Written out by hand (8-bit greyscale,
// one zlib stream) so no image library is needed.

import { crc32, deflateSync } from "node:zlib";

/** Strokes are x0,y0,x1,y1,... in pixels. Returns null if there is no ink. */
export function strokesToPng(strokes: number[][], penWidth = 5, margin = 24): Buffer | null {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of strokes) {
    for (let i = 0; i + 1 < s.length; i += 2) {
      x0 = Math.min(x0, s[i]!);
      x1 = Math.max(x1, s[i]!);
      y0 = Math.min(y0, s[i + 1]!);
      y1 = Math.max(y1, s[i + 1]!);
    }
  }
  if (x0 === Infinity) return null;
  const w = Math.ceil(x1 - x0) + 2 * margin + 1;
  const h = Math.ceil(y1 - y0) + 2 * margin + 1;
  const pixels = Buffer.alloc(w * h, 255);
  const half = Math.floor(penWidth / 2);
  const dab = (cx: number, cy: number) => {
    for (let y = cy - half; y <= cy + half; y++) {
      for (let x = cx - half; x <= cx + half; x++) {
        if (x >= 0 && x < w && y >= 0 && y < h) pixels[y * w + x] = 0;
      }
    }
  };
  for (const s of strokes) {
    for (let i = 0; i + 1 < s.length; i += 2) {
      const j = Math.max(0, i - 2);
      const [ax, ay] = [s[j]! - x0 + margin, s[j + 1]! - y0 + margin];
      const [bx, by] = [s[i]! - x0 + margin, s[i + 1]! - y0 + margin];
      const steps = Math.max(1, Math.abs(bx - ax), Math.abs(by - ay));
      for (let k = 0; k <= steps; k++) dab(Math.round(ax + ((bx - ax) * k) / steps), Math.round(ay + ((by - ay) * k) / steps));
    }
  }
  return encodeGreyPng(pixels, w, h);
}

export function encodeGreyPng(pixels: Buffer, w: number, h: number): Buffer {
  // Each scanline is prefixed with filter type 0 (none).
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) pixels.copy(raw, y * (w + 1) + 1, y * w, (y + 1) * w);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8; // bit depth
  head[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
