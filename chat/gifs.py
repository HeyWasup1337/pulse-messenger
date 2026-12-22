"""GIF search through Tenor (optional: set TENOR_API_KEY).

Search results are shown straight from Tenor's CDN; when someone sends one, the server downloads
the GIF and stores it like any uploaded animated image, so the chat never depends on a third party
and receivers' browsers never contact Tenor.
"""
import json
import logging
import urllib.parse
import urllib.request

from django.conf import settings
from django.core.cache import cache
from django.core.files.uploadedfile import SimpleUploadedFile
from django.utils.translation import gettext as _

from . import services

log = logging.getLogger(__name__)
API = "https://tenor.googleapis.com/v2/"
MAX_GIF_BYTES = 8 * 1024 * 1024


def enabled():
    return bool(settings.TENOR_API_KEY)


def _get(path, params, timeout=6):
    query = urllib.parse.urlencode({**params, "key": settings.TENOR_API_KEY, "client_key": "pulse"})
    with urllib.request.urlopen(API + path + "?" + query, timeout=timeout) as r:  # noqa: S310 (fixed https host)
        return json.loads(r.read())


def _card(item):
    media = item.get("media_formats") or {}
    tiny = media.get("tinygif") or media.get("gif") or {}
    dims = tiny.get("dims") or [0, 0]
    return {"id": item["id"], "preview": tiny.get("url"), "width": dims[0], "height": dims[1],
            "title": (item.get("content_description") or "")[:80]}


def search(query, limit=24):
    if not enabled():
        raise services.ChatError("gifs_off", _("GIF search isn’t set up on this server (TENOR_API_KEY)"))
    query = (query or "").strip()[:60]
    key = f"gifs:{query.lower()}"
    cached = cache.get(key)
    if cached is not None:
        return cached
    params = {"limit": limit, "media_filter": "tinygif,gif", "contentfilter": "medium", "locale": "ru_RU"}
    try:
        data = _get("search", {**params, "q": query}) if query else _get("featured", params)
    except Exception as e:  # network or quota: show a friendly error, never a 500
        log.warning("tenor search failed: %s", e)
        raise services.ChatError("gifs_unavailable", _("GIFs are unavailable right now"))
    results = [_card(i) for i in data.get("results", []) if i.get("media_formats")]
    cache.set(key, results, 600)
    return results


def _download(url):
    if not url.startswith("https://media.tenor.com/") and not url.startswith("https://media1.tenor.com/"):
        raise services.ChatError("bad_gif", _("Invalid GIF"))
    with urllib.request.urlopen(url, timeout=10) as r:  # noqa: S310
        data = r.read(MAX_GIF_BYTES + 1)
    if len(data) > MAX_GIF_BYTES:
        raise services.ChatError("too_big", _("The GIF is too large"))
    return data


def send(user, conversation_id, gif_id, client_id, reply_to=None):
    from .attachments import upload_message

    if not enabled():
        raise services.ChatError("gifs_off", _("GIF search isn’t set up on this server"))
    try:
        item = (_get("posts", {"ids": str(gif_id)[:40], "media_filter": "gif"}).get("results") or [None])[0]
    except Exception:
        raise services.ChatError("gifs_unavailable", _("GIFs are unavailable right now"))
    url = ((item or {}).get("media_formats") or {}).get("gif", {}).get("url")
    if not url:
        raise services.ChatError("not_found", _("GIF not found"))
    upload = SimpleUploadedFile("animation.gif", _download(url), content_type="image/gif")
    return upload_message(user, conversation_id, upload, {"client_id": client_id, "body": "", "reply_to": reply_to})
