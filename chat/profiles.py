"""Display name and avatar."""
import io

from django.core.files.base import ContentFile
from django.utils.translation import gettext as _
from PIL import Image, ImageOps, UnidentifiedImageError

from . import realtime, services
from .models import Profile

AVATAR_SIZE = 256


def _announce(user):
    data = services.user_dict(user)
    realtime.broadcast(services.contact_ids(user.id) + [user.id], {"type": "user.update", "user": data})
    return data


def update_profile(user, data):
    if "name" in data:
        name = " ".join((data.get("name") or "").split())
        if not name:
            raise services.ChatError("name", _("Enter a name"))
        if len(name) > 60:
            raise services.ChatError("name", _("The name is longer than 60 characters"))
        user.first_name, user.last_name = name, ""
        user.save(update_fields=["first_name", "last_name"])
    if "bio" in data:
        bio = " ".join((data.get("bio") or "").split())[:140]
        profile, _created = Profile.objects.get_or_create(user=user)
        profile.bio = bio
        profile.save(update_fields=["bio"])
        user.profile = profile
    return _announce(user)


def set_avatar(user, upload):
    if upload is None:
        raise services.ChatError("no_file", _("Choose a photo"))
    if upload.size > 10 * 1024 * 1024:
        raise services.ChatError("too_big", _("The photo is larger than 10 MB"))
    try:
        img = Image.open(upload)
        img.load()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise services.ChatError("bad_image", _("This doesn’t look like a photo"))
    img = ImageOps.exif_transpose(img).convert("RGB")
    img = ImageOps.fit(img, (AVATAR_SIZE, AVATAR_SIZE), Image.Resampling.LANCZOS)  # centered square crop
    buf = io.BytesIO()
    img.save(buf, "WEBP", quality=85, method=4)

    profile, _created = Profile.objects.get_or_create(user=user)
    old = profile.avatar.name if profile.avatar else None
    profile.avatar.save("a.webp", ContentFile(buf.getvalue()), save=False)
    profile.avatar_version += 1
    profile.save()
    if old:
        profile.avatar.storage.delete(old)
    user.profile = profile
    return _announce(user)


def remove_avatar(user):
    profile = Profile.objects.filter(user=user).first()
    if profile and profile.avatar:
        profile.avatar.delete(save=False)
        profile.avatar_version += 1
        profile.save()
        user.profile = profile
    return _announce(user)
