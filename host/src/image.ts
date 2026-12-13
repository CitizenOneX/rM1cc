// Pictures for the tablet: anything becomes a black-and-white bitmap, cut
// into strips one text row tall, so a picture is just more rows of the
// page and turns, scrolls and updates like text.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

/**
 * One byte per pixel. Black and white: 1 is ink. With `grey`, a level from
 * 0 (black) to 15 (white), for a tablet that can show sixteen greys.
 */
export type Bitmap = { w: number; h: number; px: Uint8Array; grey?: boolean };
/** A strip of a picture `w` pixels wide and one row tall, packed as the protocol's `Bits`. */
export type Strip = { x: number; w: number; data: string; depth?: 4 };

type Grey = { w: number; h: number; px: Uint8Array };

/** Decode a PNG (8 or 16 bits a channel, or a palette; not interlaced) to greyscale on white. */
export function decodePng(file: Buffer): Grey {
  if (file.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8;
  let w = 0;
  let h = 0;
  let depth = 0;
  let colour = 0;
  let palette: Buffer | null = null;
  let alpha: Buffer | null = null;
  const data: Buffer[] = [];
  while (pos + 8 <= file.length) {
    const len = file.readUInt32BE(pos);
    const type = file.toString("latin1", pos + 4, pos + 8);
    const body = file.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      depth = body[8]!;
      colour = body[9]!;
      if (body[12] !== 0) throw new Error("interlaced PNG");
    } else if (type === "PLTE") palette = Buffer.from(body);
    else if (type === "tRNS") alpha = Buffer.from(body);
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const channels = [1, 0, 3, 1, 2, 0, 4][colour]!;
  if (!channels || (depth !== 8 && depth !== 16 && colour !== 3 && colour !== 0)) throw new Error(`unsupported PNG (type ${colour}, depth ${depth})`);
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const stride = Math.ceil((w * bitsPerPixel) / 8);
  const raw = inflateSync(Buffer.concat(data));
  const out = new Uint8Array(w * h);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = new Uint8Array(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[i] = (line[i]! + add) & 255;
    }
    const step = depth === 16 ? 2 : 1;
    for (let x = 0; x < w; x++) {
      let grey = 255;
      let a = 255;
      if (colour === 3 || (colour === 0 && depth < 8)) {
        const shift = 8 - depth - ((x * depth) & 7);
        const v = (line[(x * depth) >> 3]! >> shift) & ((1 << depth) - 1);
        if (colour === 3) {
          grey = palette ? (palette[v * 3]! * 299 + palette[v * 3 + 1]! * 587 + palette[v * 3 + 2]! * 114) / 1000 : 255;
          a = alpha && v < alpha.length ? alpha[v]! : 255;
        } else grey = (v * 255) / ((1 << depth) - 1);
      } else {
        const at = x * channels * step;
        if (colour === 0 || colour === 4) grey = line[at]!;
        else grey = (line[at]! * 299 + line[at + step]! * 587 + line[at + 2 * step]! * 114) / 1000;
        if (colour === 4) a = line[at + step]!;
        if (colour === 6) a = line[at + 3 * step]!;
      }
      out[y * w + x] = Math.round((grey * a + 255 * (255 - a)) / 255);
    }
    prev = line;
  }
  return { w, h, px: out };
}

/** Resize by an exact factor: whole-number enlargement, or averaging when shrinking. */
function resize(src: Grey, w: number, h: number): Grey {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * src.h) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * src.h) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * src.w) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * src.w) / w));
      let sum = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) sum += src.px[yy * src.w + xx]!;
      out[y * w + x] = sum / ((y1 - y0) * (x1 - x0));
    }
  }
  return { w, h, px: out };
}

/** Greys to black and white by error diffusion, so photographs and shading keep their tones. */
export function dither(src: Grey): Bitmap {
  const err = Float32Array.from(src.px);
  const px = new Uint8Array(src.w * src.h);
  for (let y = 0; y < src.h; y++) {
    for (let x = 0; x < src.w; x++) {
      const i = y * src.w + x;
      const old = err[i]!;
      const ink = old < 128;
      px[i] = ink ? 1 : 0;
      const e = old - (ink ? 0 : 255);
      if (x + 1 < src.w) err[i + 1]! += (e * 7) / 16;
      if (y + 1 < src.h) {
        if (x > 0) err[i + src.w - 1]! += (e * 3) / 16;
        err[i + src.w]! += (e * 5) / 16;
        if (x + 1 < src.w) err[i + src.w + 1]! += e / 16;
      }
    }
  }
  return { w: src.w, h: src.h, px };
}

/** Greys to the sixteen levels the screen has, by error diffusion, so gradients stay smooth. */
export function dither16(src: Grey): Bitmap {
  const err = Float32Array.from(src.px);
  const px = new Uint8Array(src.w * src.h);
  for (let y = 0; y < src.h; y++) {
    for (let x = 0; x < src.w; x++) {
      const i = y * src.w + x;
      const old = err[i]!;
      const level = Math.max(0, Math.min(15, Math.round(old / 17)));
      px[i] = level;
      const e = old - level * 17;
      if (x + 1 < src.w) err[i + 1]! += (e * 7) / 16;
      if (y + 1 < src.h) {
        if (x > 0) err[i + src.w - 1]! += (e * 3) / 16;
        err[i + src.w]! += (e * 5) / 16;
        if (x + 1 < src.w) err[i + src.w + 1]! += e / 16;
      }
    }
  }
  return { w: src.w, h: src.h, px, grey: true };
}

/**
 * Whether a picture has enough mid-tones to be worth showing in greys (a
 * photograph, a shaded or coloured diagram). Black-on-white line work is
 * better left black and white: it refreshes faster and without a flash.
 */
export function hasTones(src: Grey): boolean {
  let mid = 0;
  for (const v of src.px) if (v > 48 && v < 208) mid++;
  return mid > src.px.length * 0.04;
}

/** Fit a greyscale picture to the page: shrunk to fit, or a small one enlarged up to three times. */
export function fit(src: Grey, maxW: number, maxH: number): Grey {
  const up = Math.min(3, Math.floor(maxW / src.w), Math.floor(maxH / src.h));
  if (up >= 2) return resize(src, src.w * up, src.h * up);
  const down = Math.min(1, maxW / src.w, maxH / src.h);
  return down < 1 ? resize(src, Math.max(1, Math.floor(src.w * down)), Math.max(1, Math.floor(src.h * down))) : src;
}

/** Cut a bitmap into strips `rowH` pixels tall (the last padded with white). */
export function strips(bm: Bitmap, rowH: number, x = 0): Strip[] {
  const out: Strip[] = [];
  const bytes = bm.grey ? Math.ceil(bm.w / 2) : Math.ceil(bm.w / 8);
  for (let top = 0; top < bm.h; top += rowH) {
    // Grey padding is white (15); black-and-white padding is no ink (0).
    const buf = Buffer.alloc(bytes * rowH, bm.grey ? 0xff : 0);
    for (let y = 0; y < rowH && top + y < bm.h; y++) {
      for (let x = 0; x < bm.w; x++) {
        const v = bm.px[(top + y) * bm.w + x]!;
        const at = y * bytes + (bm.grey ? x >> 1 : x >> 3);
        if (bm.grey) buf[at] = x & 1 ? (buf[at]! & 0xf0) | v : (buf[at]! & 0x0f) | (v << 4);
        else if (v) buf[at]! |= 0x80 >> (x & 7);
      }
    }
    out.push({ x, w: bm.w, data: buf.toString("base64"), ...(bm.grey ? { depth: 4 as const } : {}) });
  }
  return out;
}

const cache = new Map<string, Bitmap | null>();

/** Images fetched from the web this session, by address ("" for one that could not be fetched). */
const fetched = new Map<string, string>();
let fetchDir = "";

/** Download an image to a temporary file; "" if that fails. One try per address. */
function fetchImage(url: string): string {
  const known = fetched.get(url);
  if (known !== undefined) return known;
  let file = "";
  try {
    fetchDir ||= mkdtempSync(join(tmpdir(), "rm1cc-web-"));
    file = join(fetchDir, `image-${fetched.size}`);
    execFileSync("curl", ["-fsSL", "--max-time", "12", "--max-filesize", String(32 * 1024 * 1024), "-A", "rm1cc", "-o", file, url], { stdio: "ignore", timeout: 15_000 });
  } catch {
    file = "";
  }
  fetched.set(url, file);
  return file;
}

/**
 * An image (a file, or an http(s) address) as a bitmap that fits `maxW` x
 * `maxH`, or null if it cannot be read. PNG, JPEG and anything else macOS
 * can read. With `grey`, a picture with mid-tones comes back in sixteen
 * greys; line work stays black and white. Results are remembered until
 * the file changes.
 */
export function loadImage(src: string, maxW: number, maxH: number, grey = false): Bitmap | null {
  const path = /^https?:\/\//i.test(src) ? fetchImage(src) : src;
  let key: string;
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 64 * 1024 * 1024) return null;
    key = `${path}:${st.size}:${st.mtimeMs}:${maxW}x${maxH}:${grey}`;
  } catch {
    return null;
  }
  if (cache.has(key)) return cache.get(key)!;
  let result: Bitmap | null = null;
  const dir = mkdtempSync(join(tmpdir(), "rm1cc-img-"));
  try {
    // sips (part of macOS) reads most formats and shrinks big pictures cheaply.
    const png = join(dir, "image.png");
    execFileSync("sips", ["-s", "format", "png", "-Z", String(Math.max(maxW, maxH)), path, "--out", png], { stdio: "ignore", timeout: 15_000 });
    const fitted = fit(decodePng(readFileSync(png)), maxW, maxH);
    result = grey && hasTones(fitted) ? dither16(fitted) : dither(fitted);
  } catch {
    result = null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  cache.set(key, result);
  return result;
}

/**
 * A PNG already in memory as a bitmap that fits `maxW` x `maxH`. With
 * `lineArt` (pen drawings) it is only ever shrunk, and anything ink has
 * touched stays ink, so thin lines survive. Null if it cannot be read.
 */
export function pngBitmap(png: Buffer, maxW: number, maxH: number, lineArt = false): Bitmap | null {
  try {
    const grey = decodePng(png);
    if (!lineArt) return dither(fit(grey, maxW, maxH));
    const down = Math.min(1, maxW / grey.w, maxH / grey.h);
    const sized = down < 1 ? resize(grey, Math.max(1, Math.floor(grey.w * down)), Math.max(1, Math.floor(grey.h * down))) : grey;
    return { w: sized.w, h: sized.h, px: Uint8Array.from(sized.px, (v) => (v < 200 ? 1 : 0)) };
  } catch {
    return null;
  }
}
