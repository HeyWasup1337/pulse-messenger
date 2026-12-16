"""Renders the PWA icons (run once; the PNGs are committed)."""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "chat" / "static" / "chat" / "icons"
A, B = (99, 102, 241), (6, 182, 212)


def gradient(size):
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * size - 2)
            px[x, y] = tuple(round(a + (b - a) * t) for a, b in zip(A, B))
    return img


def icon(size, maskable=False):
    scale = 4  # draw big, downsample for smooth edges
    s = size * scale
    bg = gradient(s)
    mask = Image.new("L", (s, s), 0)
    if maskable:
        mask.paste(255, (0, 0, s, s))
    else:
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, s - 1, s - 1), radius=int(s * 0.28), fill=255)
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    img.paste(bg, (0, 0), mask)
    d = ImageDraw.Draw(img)
    # Pulse line from the 24x24 logo: M6 17h5l3-7 4 13 3-6h5 (viewBox 32)
    pad = 0.18 if maskable else 0.0
    k = s * (1 - 2 * pad) / 32
    pts = [(6, 17), (11, 17), (14, 10), (18, 23), (21, 17), (26, 17)]
    pts = [(s * pad + x * k, s * pad + y * k) for x, y in pts]
    w = int(2.6 * k)
    d.line(pts, fill="white", width=w, joint="curve")
    for p in (pts[0], pts[-1]):
        d.ellipse((p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2), fill="white")
    return img.resize((size, size), Image.Resampling.LANCZOS)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    icon(192).save(OUT / "icon-192.png")
    icon(512).save(OUT / "icon-512.png")
    icon(512, maskable=True).save(OUT / "maskable-512.png")
    icon(180, maskable=True).convert("RGB").save(OUT / "apple-touch-icon.png")
    print("icons written to", OUT)
