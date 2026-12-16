"""Generates Pulse's own sticker pack: "Pip", a round little mascot, in 20 moods.

Plain SVG (small, crisp at any size, no build step). Run: python scripts/make_stickers.py
"""
import json
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "chat" / "static" / "chat" / "stickers"

BODY = {
    "violet": ("#8b8cf8", "#5b5ff0"), "teal": ("#5eead4", "#0ea5a4"), "sun": ("#fde68a", "#f59e0b"),
    "rose": ("#fda4af", "#e11d48"), "sky": ("#93c5fd", "#3b82f6"), "lime": ("#bef264", "#65a30d"),
}
INK = "#1f2040"


def eyes(kind):
    if kind == "dots":
        return f'<circle cx="100" cy="118" r="11" fill="{INK}"/><circle cx="156" cy="118" r="11" fill="{INK}"/>' \
               '<circle cx="104" cy="114" r="3.5" fill="#fff"/><circle cx="160" cy="114" r="3.5" fill="#fff"/>'
    if kind == "happy":
        return f'<path d="M88 122q12-16 24 0M144 122q12-16 24 0" stroke="{INK}" stroke-width="8" fill="none" stroke-linecap="round"/>'
    if kind == "closed":
        return f'<path d="M88 120q12 10 24 0M144 120q12 10 24 0" stroke="{INK}" stroke-width="7" fill="none" stroke-linecap="round"/>'
    if kind == "hearts":
        h = lambda x: f'<path transform="translate({x} 104)" d="M0 8c0-9 13-11 14-2 1-9 14-7 14 2 0 9-14 18-14 18S0 17 0 8z" fill="#ef4444"/>'
        return h(86) + h(142)
    if kind == "stars":
        s = lambda x: f'<path transform="translate({x} 102)" d="M14 0l4 9 10 1-7 7 2 10-9-5-9 5 2-10-7-7 10-1z" fill="#facc15" stroke="#b45309" stroke-width="2"/>'
        return s(86) + s(142)
    if kind == "wide":
        return f'<circle cx="100" cy="116" r="15" fill="#fff" stroke="{INK}" stroke-width="5"/><circle cx="156" cy="116" r="15" fill="#fff" stroke="{INK}" stroke-width="5"/>' \
               f'<circle cx="100" cy="118" r="6" fill="{INK}"/><circle cx="156" cy="118" r="6" fill="{INK}"/>'
    if kind == "angry":
        return f'<path d="M84 100l30 12M172 100l-30 12" stroke="{INK}" stroke-width="8" stroke-linecap="round"/>' \
               f'<circle cx="102" cy="124" r="9" fill="{INK}"/><circle cx="154" cy="124" r="9" fill="{INK}"/>'
    if kind == "wink":
        return f'<circle cx="100" cy="118" r="11" fill="{INK}"/><circle cx="104" cy="114" r="3.5" fill="#fff"/>' \
               f'<path d="M144 120q12-12 24 0" stroke="{INK}" stroke-width="7" fill="none" stroke-linecap="round"/>'
    if kind == "shades":
        return f'<path d="M76 106h104v8c0 14-10 22-22 22s-20-8-22-18h-16c-2 10-10 18-22 18s-22-8-22-22z" fill="{INK}"/>' \
               '<path d="M86 112h22M148 112h22" stroke="#6b7280" stroke-width="4" stroke-linecap="round"/>'
    if kind == "sad":
        return f'<circle cx="100" cy="122" r="10" fill="{INK}"/><circle cx="156" cy="122" r="10" fill="{INK}"/>' \
               f'<path d="M86 104l22-6M170 104l-22-6" stroke="{INK}" stroke-width="6" stroke-linecap="round"/>' \
               '<path d="M160 134c0 0-8 12-8 18a8 8 0 0 0 16 0c0-6-8-18-8-18z" fill="#60a5fa"/>'
    return ""


def mouth(kind):
    m = {
        "smile": f'<path d="M108 150q20 18 40 0" stroke="{INK}" stroke-width="7" fill="none" stroke-linecap="round"/>',
        "grin": f'<path d="M102 146h52q-4 28-26 28t-26-28z" fill="{INK}"/><path d="M112 162q16 10 32 0" fill="#f87171"/>',
        "o": f'<ellipse cx="128" cy="160" rx="12" ry="15" fill="{INK}"/>',
        "flat": f'<path d="M112 158h32" stroke="{INK}" stroke-width="7" stroke-linecap="round"/>',
        "frown": f'<path d="M110 166q18-16 36 0" stroke="{INK}" stroke-width="7" fill="none" stroke-linecap="round"/>',
        "kiss": f'<path d="M122 150q12 4 0 10q12 4 0 10" stroke="{INK}" stroke-width="6" fill="none" stroke-linecap="round"/>',
        "zigzag": f'<path d="M106 162l8-8 7 8 7-8 7 8 7-8 8 8" stroke="{INK}" stroke-width="6" fill="none" stroke-linejoin="round" stroke-linecap="round"/>',
        "tongue": f'<path d="M106 148q22 20 44 0" stroke="{INK}" stroke-width="7" fill="none" stroke-linecap="round"/><path d="M130 156h14v8a7 7 0 0 1-14 0z" fill="#f87171"/>',
    }
    return m.get(kind, "")


def cheeks():
    return '<ellipse cx="82" cy="146" rx="12" ry="7" fill="#fff" opacity=".35"/><ellipse cx="174" cy="146" rx="12" ry="7" fill="#fff" opacity=".35"/>'


EXTRAS = {
    "heart": '<path transform="translate(176 36) rotate(12)" d="M0 14c0-16 22-19 24-4 2-15 24-12 24 4 0 16-24 30-24 30S0 30 0 14z" fill="#ef4444" stroke="#fff" stroke-width="4"/>',
    "zzz": f'<text x="168" y="70" font-family="Arial Black,Arial" font-weight="900" font-size="34" fill="{INK}" stroke="#fff" stroke-width="5" paint-order="stroke">z</text>'
           f'<text x="196" y="44" font-family="Arial Black,Arial" font-weight="900" font-size="24" fill="{INK}" stroke="#fff" stroke-width="5" paint-order="stroke">z</text>',
    "wave": '<g transform="translate(196 112) rotate(-20)"><rect x="-14" y="-30" width="28" height="44" rx="14" fill="#fde68a" stroke="#b45309" stroke-width="4"/><path d="M-26 -40q-6 10 0 20M26 -40q6 10 0 20" stroke="#b45309" stroke-width="4" fill="none" stroke-linecap="round"/></g>',
    "thumb": '<g transform="translate(200 148)"><rect x="-22" y="-8" width="40" height="34" rx="10" fill="#fde68a" stroke="#b45309" stroke-width="4"/><path d="M-6 -8v-22a8 8 0 0 1 16 0v22" fill="#fde68a" stroke="#b45309" stroke-width="4"/></g>',
    "party": '<path d="M92 66l36-58 36 58z" fill="#f472b6" stroke="#fff" stroke-width="4"/><circle cx="128" cy="8" r="9" fill="#facc15"/>'
             '<g fill="#22d3ee"><rect x="40" y="40" width="10" height="10" transform="rotate(20 45 45)"/><rect x="206" y="58" width="10" height="10" transform="rotate(-30 211 63)"/></g>'
             '<g fill="#facc15"><circle cx="58" cy="80" r="5"/><circle cx="214" cy="32" r="5"/></g>',
    "coffee": '<g transform="translate(176 150)"><path d="M0 0h44v30a14 14 0 0 1-14 14H14A14 14 0 0 1 0 30z" fill="#fff" stroke="#78350f" stroke-width="4"/><path d="M44 8h6a9 9 0 0 1 0 18h-6" fill="none" stroke="#78350f" stroke-width="4"/><path d="M12 -8q4-8 0-14M28 -8q4-8 0-14" stroke="#9ca3af" stroke-width="4" fill="none" stroke-linecap="round"/></g>',
    "fire": '<path d="M200 64c10 14 22 22 22 42a26 26 0 0 1-52 0c0-12 8-18 12-28 4 8 8 10 10 10-2-10 2-18 8-24z" fill="#f97316" stroke="#fff" stroke-width="4"/><path d="M196 116a10 10 0 0 0 20 0c0-8-6-12-10-18-2 8-10 10-10 18z" fill="#fde047"/>',
    "question": f'<text x="182" y="78" font-family="Arial Black,Arial" font-weight="900" font-size="64" fill="#f59e0b" stroke="#fff" stroke-width="6" paint-order="stroke">?</text>',
    "sweat": '<path d="M186 76c0 0-10 14-10 22a10 10 0 0 0 20 0c0-8-10-22-10-22z" fill="#93c5fd" stroke="#fff" stroke-width="3"/>',
    "sparkles": '<g fill="#facc15" stroke="#fff" stroke-width="3"><path d="M44 52l6 14 14 6-14 6-6 14-6-14-14-6 14-6z"/><path d="M206 40l4 10 10 4-10 4-4 10-4-10-10-4 10-4z"/></g>',
    "gift": '<g transform="translate(168 146)"><rect x="0" y="12" width="56" height="44" rx="6" fill="#f43f5e" stroke="#fff" stroke-width="4"/><rect x="-4" y="0" width="64" height="16" rx="5" fill="#fb7185" stroke="#fff" stroke-width="4"/><path d="M28 0v56" stroke="#facc15" stroke-width="8"/></g>',
    "rocket": '<g transform="translate(196 92) rotate(40)"><path d="M0-44c14 12 18 30 14 52H-14C-18-14-14-32 0-44z" fill="#e5e7eb" stroke="#fff" stroke-width="4"/><circle cx="0" cy="-12" r="7" fill="#60a5fa"/><path d="M-10 10l-6 16h32l-6-16" fill="#f97316"/></g>',
    "ok": '<g transform="translate(200 150)" fill="#fde68a" stroke="#b45309" stroke-width="4"><circle cx="0" cy="0" r="14" fill="none" stroke-width="8"/><rect x="10" y="-36" width="12" height="30" rx="6"/></g>',
}

STICKERS = [
    ("hi", "violet", "dots", "smile", "wave", "Привет"),
    ("love", "rose", "hearts", "smile", "heart", "Люблю"),
    ("lol", "sun", "happy", "grin", "sweat", "Ха-ха"),
    ("wow", "sky", "wide", "o", "sparkles", "Ого"),
    ("cool", "teal", "shades", "smile", None, "Круто"),
    ("sad", "sky", "sad", "frown", None, "Грустно"),
    ("angry", "rose", "angry", "zigzag", None, "Злюсь"),
    ("sleepy", "violet", "closed", "flat", "zzz", "Сплю"),
    ("thinking", "lime", "dots", "flat", "question", "Хм"),
    ("wink", "sun", "wink", "tongue", None, "Подмигнул"),
    ("party", "violet", "happy", "grin", "party", "Ура"),
    ("like", "teal", "happy", "smile", "thumb", "Класс"),
    ("coffee", "sun", "closed", "smile", "coffee", "Кофе"),
    ("fire", "rose", "stars", "grin", "fire", "Огонь"),
    ("kiss", "rose", "closed", "kiss", "heart", "Чмок"),
    ("gift", "lime", "stars", "grin", "gift", "Подарок"),
    ("rocket", "sky", "wide", "grin", "rocket", "Поехали"),
    ("ok", "lime", "dots", "smile", "ok", "Окей"),
    ("shock", "sun", "wide", "o", "sweat", "Шок"),
    ("star", "violet", "stars", "o", "sparkles", "Восторг"),
]


def sticker(name, color, eye, mouth_kind, extra):
    light, dark = BODY[color]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
<defs><radialGradient id="g" cx="38%" cy="30%" r="75%"><stop offset="0" stop-color="{light}"/><stop offset="1" stop-color="{dark}"/></radialGradient></defs>
<ellipse cx="128" cy="236" rx="70" ry="10" fill="#000" opacity=".12"/>
<path d="M128 40c58 0 92 40 92 96s-30 92-92 92-92-36-92-92 34-96 92-96z" fill="url(#g)" stroke="#fff" stroke-width="8"/>
<ellipse cx="96" cy="74" rx="22" ry="12" fill="#fff" opacity=".35" transform="rotate(-20 96 74)"/>
{cheeks()}{eyes(eye)}{mouth(mouth_kind)}{EXTRAS.get(extra, "")}
</svg>
'''


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for name, color, eye, m, extra, _ in STICKERS:
        (OUT / f"{name}.svg").write_text(sticker(name, color, eye, m, extra), encoding="utf-8")
    pack = {"id": "pip", "title": "Пип", "stickers": [{"name": n, "label": label} for n, *_, label in STICKERS]}
    (OUT / "pack.json").write_text(json.dumps(pack, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{len(STICKERS)} stickers -> {OUT}")


if __name__ == "__main__":
    main()
