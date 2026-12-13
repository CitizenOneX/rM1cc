#!/usr/bin/env python3
"""Framebuffer dump (1404x1872 RGB565, stride 2816) -> half-size grey PNG.
usage: shot.py in.raw out.png [x,y,w,h ...]   rectangles (screen pixels) are pixellated."""
import struct, sys, zlib
W, H, STRIDE, K = 1404, 1872, 2816, 2
raw = open(sys.argv[1], "rb").read()
assert len(raw) >= STRIDE * H, len(raw)
g = [bytearray(W) for _ in range(H)]
for y in range(H):
    row = raw[y * STRIDE : y * STRIDE + W * 2]
    px = struct.unpack("<%dH" % W, row)
    g[y][:] = bytes(((p >> 5) & 63) * 255 // 63 for p in px)
for spec in sys.argv[3:]:
    x0, y0, w, h = map(int, spec.split(","))
    B = 28
    for by in range(y0, y0 + h, B):
        for bx in range(x0, x0 + w, B * 2):
            ys = range(by, min(by + B, y0 + h, H)); xs = range(bx, min(bx + B * 2, x0 + w, W))
            n = len(ys) * len(xs)
            if n == 0: continue
            avg = sum(g[y][x] for y in ys for x in xs) // n
            for y in ys:
                for x in xs: g[y][x] = avg
ow, oh = W // K, H // K
rows = []
for y in range(oh):
    r = bytearray([0])
    for x in range(ow):
        r.append((g[2*y][2*x] + g[2*y][2*x+1] + g[2*y+1][2*x] + g[2*y+1][2*x+1]) // 4)
    rows.append(bytes(r))
def ch(t, b): return struct.pack(">I", len(b)) + t + b + struct.pack(">I", zlib.crc32(t + b))
open(sys.argv[2], "wb").write(b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", ow, oh, 8, 0, 0, 0, 0)) + ch(b"IDAT", zlib.compress(b"".join(rows), 9)) + ch(b"IEND", b""))
