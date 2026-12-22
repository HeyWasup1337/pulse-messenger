"""Renders the PWA icons (run once; the PNGs are committed)."""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "chat" / "static" / "chat" / "icons"
PAPER, INK, LIVE = (251, 221, 214), (20, 32, 63), (224, 40, 14)


def icon(size, maskable=False):
    """The mark: a time axis with your message on the right (it makes a P) and a live reply on the left."""
    scale = 4  # draw big, downsample for smooth edges
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if maskable:
        d.rectangle((0, 0, s, s), fill=PAPER)
    else:
        d.rounded_rectangle((0, 0, s - 1, s - 1), radius=int(s * 0.24), fill=PAPER)
    pad = 0.12 if maskable else 0.0
    k = s * (1 - 2 * pad) / 32
    box = lambda *v: tuple(s * pad + x * k for x in v)
    d.rectangle(box(14, 5, 17, 27), fill=INK)
    d.pieslice(box(11, 5, 25, 19), -90, 90, fill=INK)
    d.pieslice(box(7.5, 15, 17.5, 25), 90, 270, fill=LIVE)
    d.rectangle(box(12.4, 15, 13, 25), fill=LIVE)
    return img.resize((size, size), Image.Resampling.LANCZOS)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    icon(192).save(OUT / "icon-192.png")
    icon(512).save(OUT / "icon-512.png")
    icon(512, maskable=True).save(OUT / "maskable-512.png")
    icon(180, maskable=True).convert("RGB").save(OUT / "apple-touch-icon.png")
    print("icons written to", OUT)
