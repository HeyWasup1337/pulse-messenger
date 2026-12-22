"""Uploads: photos (with a light preview), files and voice messages."""
import io
import json
import mimetypes
import os
import uuid

from django.conf import settings
from django.core.files.base import ContentFile
from django.utils.translation import gettext as _
from PIL import Image, ImageOps, UnidentifiedImageError

from . import services
from .models import Attachment, Message

PREVIEW_MAX = 1280
IMAGE_MIMES = {"image/jpeg", "image/png", "image/webp", "image/gif"}
Image.MAX_IMAGE_PIXELS = 60_000_000  # refuse decompression bombs


def _clean_name(name):
    name = os.path.basename(name or "file").strip().replace("\x00", "")
    return name[-120:] or "file"


def _parse_waveform(raw):
    try:
        data = json.loads(raw or "[]")
    except ValueError:
        return []
    if not isinstance(data, list):
        return []
    return [max(0, min(31, int(v))) for v in data[:64] if isinstance(v, (int, float))]


def _image_info(upload):
    """Returns (width, height, preview ContentFile or None). Raises ValueError if not an image."""
    try:
        upload.seek(0)
        img = Image.open(upload)
        img.load()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as e:
        raise ValueError("bad image") from e
    animated = getattr(img, "is_animated", False)
    img = ImageOps.exif_transpose(img)  # phones store rotation in EXIF
    width, height = img.size
    preview = None
    if not animated and (max(width, height) > PREVIEW_MAX or upload.size > 400_000):
        img.thumbnail((PREVIEW_MAX, PREVIEW_MAX), Image.Resampling.LANCZOS)
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGBA" if "A" in img.getbands() else "RGB")
        buf = io.BytesIO()
        img.save(buf, "WEBP", quality=82, method=4)
        preview = ContentFile(buf.getvalue(), name="preview.webp")
    upload.seek(0)
    return width, height, preview


def upload_message(user, conversation_id, upload, data):
    if upload is None:
        raise services.ChatError("no_file", _("No file selected"))
    if upload.size > settings.CHAT_UPLOAD_MAX_BYTES:
        mb = settings.CHAT_UPLOAD_MAX_BYTES // (1024 * 1024)
        raise services.ChatError("too_big", _("The file is larger than %(mb)s MB") % {"mb": mb})
    client_id = uuid.UUID(str(data.get("client_id")))
    name = _clean_name(upload.name)
    mime = (upload.content_type or mimetypes.guess_type(name)[0] or "application/octet-stream").split(";")[0].lower()

    kind = Message.FILE
    width = height = preview = duration = None
    waveform = []
    encrypted = data.get("encrypted") in ("1", "true")
    if encrypted:
        # Secret chat: the bytes are AES-GCM ciphertext and the real name, type, size and
        # dimensions live inside the encrypted body. The server stores an opaque blob.
        name, mime = "encrypted.bin", "application/octet-stream"
    elif data.get("kind") == "voice":
        if not mime.startswith("audio/"):
            raise services.ChatError("bad_voice", _("This isn’t an audio file"))
        kind = Message.VOICE
        duration = max(0.0, min(float(data.get("duration") or 0), 60 * 30))
        waveform = _parse_waveform(data.get("waveform"))
    elif mime in IMAGE_MIMES:
        try:
            width, height, preview = _image_info(upload)
            kind = Message.IMAGE
        except ValueError:
            kind = Message.FILE  # claims to be an image but isn't: keep it as a plain file

    def attach(msg):
        att = Attachment(
            message=msg, name=name, mime=mime, size=upload.size,
            width=width, height=height, duration=duration, waveform=waveform,
        )
        att.file.save(name, upload, save=False)
        if preview:
            att.preview.save("preview.webp", preview, save=False)
        att.save()

    reply_to = data.get("reply_to")
    return services.send_message(
        user.id, int(conversation_id), data.get("body", ""), client_id,
        reply_to=int(reply_to) if reply_to else None, kind=kind, allow_empty=not encrypted, on_create=attach,
        encrypted=encrypted,
    )


def copy_attachment(src, message):
    """Forwarding gets its own copy of the file, so deleting one message never breaks another."""
    att = Attachment(
        message=message, name=src.name, mime=src.mime, size=src.size, width=src.width,
        height=src.height, duration=src.duration, waveform=src.waveform,
    )
    with src.file.open("rb") as f:
        att.file.save(src.name, f, save=False)
    if src.preview:
        with src.preview.open("rb") as f:
            att.preview.save("preview.webp", f, save=False)
    att.save()
    return att
