"""Sticker packs shipped with the app (static SVG files plus a pack.json manifest)."""
import json
from functools import lru_cache
from pathlib import Path

PACK_DIR = Path(__file__).resolve().parent / "static" / "chat" / "stickers"


@lru_cache(maxsize=1)
def pack():
    return json.loads((PACK_DIR / "pack.json").read_text(encoding="utf-8"))


@lru_cache(maxsize=1)
def names():
    return frozenset(s["name"] for s in pack()["stickers"])


def is_valid(name):
    return isinstance(name, str) and name in names()
