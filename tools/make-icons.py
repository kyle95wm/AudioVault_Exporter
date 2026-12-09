#!/usr/bin/env python3
"""Draws the app icons in icons/: "ADV" followed by sound waves, after the audio
description symbol, in white on the accent blue.

Pure Python, no dependencies, so it runs anywhere:  python3 tools/make-icons.py
Not part of the site: _config.yml keeps tools/ off GitHub Pages.
"""
import math
import os
import struct
import zlib

BLUE = (0x1F, 0x5F, 0xBF)  # --accent in style.css
WHITE = (0xFF, 0xFF, 0xFF)
SS = 4  # samples per pixel along each axis, for smooth edges

# Everything is in unit coordinates and stays inside the maskable safe zone
# (a circle of radius 0.4 around the centre).
TOP, BOTTOM = 0.39, 0.61   # letter cap height
STROKE = 0.05              # letter stroke width
X = 0.15                   # left edge of the "A"; everything below follows it

# "A": two legs meeting at the apex, and a crossbar.
A_APEX = (X + 0.075, TOP)
A_LEFT = (X, BOTTOM)
A_RIGHT = (X + 0.15, BOTTOM)
A_BAR_Y = 0.545

# "D": a stem, and a bowl made of straight top/bottom strokes and a half ring.
D_X = X + 0.175
D_BOWL_X = D_X + 0.05
D_RADIUS = (BOTTOM - TOP) / 2

# "V": two strokes meeting at the bottom.
V_LEFT = (D_BOWL_X + D_RADIUS + 0.025, TOP)
V_RIGHT = (V_LEFT[0] + 0.14, TOP)
V_POINT = (V_LEFT[0] + 0.07, BOTTOM)

# Sound waves: three arcs to the right of the letters.
WAVE_CENTRE = (V_RIGHT[0], 0.5)
WAVE_RADII = (0.075, 0.125, 0.175)
WAVE_STROKE = 0.032
WAVE_ANGLE = math.radians(42)  # half the opening of each arc


def near_segment(x, y, a, b, half_width):
    (ax, ay), (bx, by) = a, b
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
    px, py = ax + t * dx, ay + t * dy
    return (x - px) ** 2 + (y - py) ** 2 <= half_width ** 2


def in_a(x, y):
    if not TOP <= y <= BOTTOM:  # flat feet and a flat apex
        return False
    h = STROKE / 2
    if near_segment(x, y, A_APEX, A_LEFT, h) or near_segment(x, y, A_APEX, A_RIGHT, h):
        return True
    if abs(y - A_BAR_Y) <= h * 0.85:
        # crossbar between the two legs at this height
        t = (A_BAR_Y - TOP) / (BOTTOM - TOP)
        left = A_APEX[0] + (A_LEFT[0] - A_APEX[0]) * t
        right = A_APEX[0] + (A_RIGHT[0] - A_APEX[0]) * t
        return left <= x <= right
    return False


def in_d(x, y):
    if not TOP <= y <= BOTTOM:
        return False
    if D_X <= x <= D_X + STROKE:  # stem
        return True
    if D_X <= x <= D_BOWL_X and (y <= TOP + STROKE or y >= BOTTOM - STROKE):
        return True
    if x >= D_BOWL_X:  # half ring
        r = math.hypot(x - D_BOWL_X, y - 0.5)
        return D_RADIUS - STROKE <= r <= D_RADIUS
    return False


def in_v(x, y):
    if not TOP <= y <= BOTTOM:  # flat tops and a flat point
        return False
    h = STROKE / 2
    return near_segment(x, y, V_LEFT, V_POINT, h) or near_segment(x, y, V_RIGHT, V_POINT, h)


def in_waves(x, y):
    cx, cy = WAVE_CENTRE
    if x <= cx:
        return False
    if abs(math.atan2(y - cy, x - cx)) > WAVE_ANGLE:
        return False
    r = math.hypot(x - cx, y - cy)
    return any(abs(r - radius) <= WAVE_STROKE / 2 for radius in WAVE_RADII)


def in_glyph(x, y):
    return in_a(x, y) or in_d(x, y) or in_v(x, y) or in_waves(x, y)


def in_rounded_square(x, y, inset, radius):
    lo, hi = inset, 1 - inset
    if x < lo or x > hi or y < lo or y > hi:
        return False
    cx = min(max(x, lo + radius), hi - radius)
    cy = min(max(y, lo + radius), hi - radius)
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2


def render(size, full_bleed):
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG filter type: none
        for px in range(size):
            bg = fg = 0
            for sy in range(SS):
                y = (py + (sy + 0.5) / SS) / size
                for sx in range(SS):
                    x = (px + (sx + 0.5) / SS) / size
                    if full_bleed or in_rounded_square(x, y, 0.08, 0.2):
                        bg += 1
                        if in_glyph(x, y):
                            fg += 1
            n = SS * SS
            if bg == 0:
                row += bytes((0, 0, 0, 0))
                continue
            # Colour among covered samples, alpha from coverage.
            t = fg / bg
            rgb = [round(BLUE[i] * (1 - t) + WHITE[i] * t) for i in range(3)]
            row += bytes(rgb + [round(255 * bg / n)])
        rows.append(bytes(row))
    return b''.join(rows)


def write_png(path, size, raw):
    def chunk(kind, data):
        body = kind + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


def main():
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')
    os.makedirs(out, exist_ok=True)
    for name, size, full in (
        ('icon-32.png', 32, False),
        ('icon-192.png', 192, False),
        ('icon-512.png', 512, False),
        ('maskable-192.png', 192, True),
        ('maskable-512.png', 512, True),
        ('apple-touch-icon.png', 180, True),
    ):
        write_png(os.path.join(out, name), size, render(size, full))
        print('wrote', name)


if __name__ == '__main__':
    main()
