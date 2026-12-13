import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePng, dither, dither16, fit, hasTones, pngBitmap, strips } from "./image.ts";
import { encodeGreyPng, strokesToPng } from "./png.ts";

test("a PNG round-trips, dithers by tone, and is cut into row strips", () => {
  const [w, h] = [16, 10];
  const px = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = x < 4 ? 0 : x < 8 ? 255 : 128;
  const grey = decodePng(encodeGreyPng(px, w, h));
  assert.deepEqual([grey.w, grey.h, grey.px[0], grey.px[5], grey.px[12]], [16, 10, 0, 255, 128]);
  const bm = dither(grey);
  const ink = (x0: number, x1: number) => [...bm.px].filter((v, i) => v === 1 && i % w >= x0 && i % w < x1).length;
  assert.equal(ink(0, 4), 40); // black stays black
  assert.equal(ink(4, 8), 0); // white stays white
  assert.ok(ink(8, 16) > 25 && ink(8, 16) < 55); // mid grey: about half the 80 dots
  const cut = strips(bm, 4);
  assert.equal(cut.length, 3);
  const first = Buffer.from(cut[0]!.data, "base64");
  assert.equal(first.length, 2 * 4);
  assert.equal(first[0]! & 0xf0, 0xf0);
  // A small picture is enlarged a whole number of times; a big one shrunk to fit.
  assert.deepEqual([fit(grey, 40, 40).w, fit(grey, 40, 40).h], [32, 20]);
  assert.deepEqual([fit(grey, 8, 100).w, fit(grey, 8, 100).h], [8, 5]);
});

test("strokes become a bitmap that keeps thin lines when shrunk", () => {
  const bm = pngBitmap(strokesToPng([[0, 0, 1000, 0], [0, 0, 0, 400]])!, 300, 300, true)!;
  assert.ok(bm.w <= 300 && bm.h <= 300);
  const rowsWithInk = new Set([...bm.px].map((v, i) => (v ? Math.floor(i / bm.w) : -1)).filter((r) => r >= 0));
  assert.ok(rowsWithInk.size > bm.h / 2); // the vertical stroke is still there
  assert.equal(pngBitmap(Buffer.from("not a png at all"), 10, 10), null);
});

test("pictures with mid-tones go to sixteen greys, packed two pixels a byte", () => {
  const [w, h] = [5, 4];
  const ramp = { w, h, px: Uint8Array.from({ length: w * h }, (_, i) => [0, 68, 136, 204, 255][i % w]!) };
  assert.equal(hasTones(ramp), true);
  assert.equal(hasTones({ w, h, px: new Uint8Array(w * h).fill(255) }), false);
  const bm = dither16(ramp);
  assert.equal(bm.grey, true);
  assert.deepEqual([...bm.px.slice(0, 5)], [0, 4, 8, 12, 15]); // exact levels need no diffusion
  const [first, second] = strips(bm, 3, 7);
  assert.deepEqual([first!.x, first!.w, first!.depth], [7, 5, 4]);
  const bytes = Buffer.from(first!.data, "base64");
  assert.deepEqual([...bytes.subarray(0, 3)], [0x04, 0x8c, 0xff]); // 0,4 | 8,12 | 15,(pad white)
  // The second strip holds the last line and two lines of white padding.
  assert.deepEqual([...Buffer.from(second!.data, "base64").subarray(3)], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
});
