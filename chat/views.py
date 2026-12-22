import json

from django.conf import settings
from django.contrib.auth import get_user_model, login
from django.contrib.auth.forms import UserCreationForm
from django.contrib.staticfiles import finders
from django.templatetags.static import static
from django.http import FileResponse, Http404, JsonResponse
from django.shortcuts import redirect, render
from django.utils.translation import gettext as _, gettext_lazy
from django.views.decorators.http import require_GET, require_POST

from . import attachments, gifs, profiles, push, realtime, services, stickers
from .models import Attachment, Membership, Message, Profile

User = get_user_model()


# ---------- pages ----------

class SignupForm(UserCreationForm):
    class Meta(UserCreationForm.Meta):
        model = User
        fields = ("username", "first_name")
        labels = {"first_name": gettext_lazy("Name (what others will see)")}


def signup(request):
    if request.user.is_authenticated:
        return redirect("app")
    form = SignupForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        user = form.save()
        login(request, user)
        return redirect("app")
    return render(request, "chat/signup.html", {"form": form})


def app(request):
    """Signed in: the messenger. Otherwise: the public landing page (the one search engines index)."""
    if not request.user.is_authenticated:
        return render(request, "chat/landing.html")
    request.noindex = True
    response = render(request, "chat/app.html", {"ice_servers": settings.CALL_ICE_SERVERS})
    response["Vary"] = "Cookie"
    return response


# ---------- JSON API ----------

def api_login_required(view):
    def wrapped(request, *args, **kwargs):
        if not request.user.is_authenticated:
            return JsonResponse({"error": "auth"}, status=401)
        try:
            return view(request, *args, **kwargs)
        except services.ChatError as e:
            status = 404 if e.code == "not_found" else 400
            return JsonResponse({"error": e.code, "message": str(e)}, status=status)
        except (TypeError, ValueError):
            return JsonResponse({"error": "bad_request"}, status=400)

    wrapped.__name__ = view.__name__
    return wrapped


def _json(request):
    return json.loads(request.body or "{}")


def _int_or_none(value):
    return int(value) if value not in (None, "") else None


@api_login_required
def api_me(request):
    if request.method == "POST":
        return JsonResponse(profiles.update_profile(request.user, _json(request)))
    return JsonResponse(services.user_dict(request.user))


@require_POST
@api_login_required
def api_avatar(request):
    return JsonResponse(profiles.set_avatar(request.user, request.FILES.get("file")))


@require_POST
@api_login_required
def api_avatar_delete(request):
    return JsonResponse(profiles.remove_avatar(request.user))


def avatar_media(request, user_id):
    if not request.user.is_authenticated:
        raise Http404
    profile = Profile.objects.filter(user_id=user_id).first()
    if not profile or not profile.avatar:
        raise Http404
    resp = FileResponse(profile.avatar.open("rb"), content_type="image/webp")
    resp["Cache-Control"] = "private, max-age=31536000, immutable"  # the URL carries ?v=<version>
    return resp


# ---------- web push ----------

@require_GET
@api_login_required
def api_push_key(request):
    return JsonResponse({"key": push.public_key()})


@require_POST
@api_login_required
def api_push_subscribe(request):
    push.subscribe(request.user, _json(request))
    return JsonResponse({"ok": True})


@require_POST
@api_login_required
def api_push_unsubscribe(request):
    push.unsubscribe(request.user, _json(request).get("endpoint", ""))
    return JsonResponse({"ok": True})


# ---------- PWA ----------

def service_worker(request):
    # Served from the site root so it can control every page.
    path = finders.find("chat/sw.js")
    resp = FileResponse(open(path, "rb"), content_type="text/javascript")
    resp["Cache-Control"] = "no-cache"
    resp["Service-Worker-Allowed"] = "/"
    return resp


def manifest(request):
    return JsonResponse({
        "name": "Pulse",
        "short_name": "Pulse",
        "description": _("Real-time messenger"),
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "background_color": "#fbddd6",
        "theme_color": "#fbddd6",
        "icons": [
            {"src": static("chat/icons/icon-192.png"), "sizes": "192x192", "type": "image/png"},
            {"src": static("chat/icons/icon-512.png"), "sizes": "512x512", "type": "image/png"},
            {"src": static("chat/icons/maskable-512.png"), "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
    }, content_type="application/manifest+json")


def offline(request):
    return render(request, "chat/offline.html")


@require_GET
@api_login_required
def api_conversations(request):
    return JsonResponse({"conversations": services.list_conversations(request.user)})


@require_GET
@api_login_required
def api_conversation(request, conversation_id):
    return JsonResponse(services.conversation_for(request.user, conversation_id))


@require_GET
@api_login_required
def api_messages(request, conversation_id):
    data = services.fetch_messages(
        request.user,
        conversation_id,
        before=_int_or_none(request.GET.get("before")),
        after=_int_or_none(request.GET.get("after")),
        limit=_int_or_none(request.GET.get("limit")),
        around=_int_or_none(request.GET.get("around")),
    )
    return JsonResponse(data)


@require_POST
@api_login_required
def api_direct(request):
    payload = json.loads(request.body or "{}")
    conv, _created = services.get_or_create_direct(request.user, int(payload["user_id"]))
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_GET
@api_login_required
def api_users(request):
    q = request.GET.get("q", "")
    return JsonResponse({"users": services.search_users(request.user, q), "channels": services.search_channels(request.user, q)})


# ---------- groups ----------


@require_POST
@api_login_required
def api_group_create(request):
    data = _json(request)
    conv, msg, members = services.create_group(request.user, data.get("title"), data.get("user_ids") or [])
    realtime.broadcast(members, {"type": "message.new", "message": msg})
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_POST
@api_login_required
def api_group_add(request, conversation_id):
    conv, msg, members, _added = services.add_members(request.user, conversation_id, _json(request).get("user_ids") or [])
    realtime.conversation_changed(members, conv.id)
    realtime.broadcast(members, {"type": "message.new", "message": msg})
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_POST
@api_login_required
def api_group_rename(request, conversation_id):
    conv, msg, members = services.rename_group(request.user, conversation_id, _json(request).get("title"))
    if msg:
        realtime.conversation_changed(members, conv.id)
        realtime.broadcast(members, {"type": "message.new", "message": msg})
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_POST
@api_login_required
def api_group_leave(request, conversation_id):
    msg, remaining = services.leave_group(request.user, conversation_id)
    realtime.conversation_removed([request.user.id], conversation_id)
    if remaining and msg:
        realtime.conversation_changed(remaining, conversation_id)
        realtime.broadcast(remaining, {"type": "message.new", "message": msg})
    elif remaining and not services.Conversation.objects.filter(pk=conversation_id).exists():
        realtime.conversation_removed(remaining, conversation_id)  # secret chat closed for both
    return JsonResponse({"ok": True})


# ---------- channels ----------

@require_POST
@api_login_required
def api_channel_create(request):
    data = _json(request)
    conv, msg, members = services.create_channel(request.user, data.get("title"), data.get("handle"), data.get("description"))
    realtime.broadcast(members, {"type": "message.new", "message": msg})
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_GET
@api_login_required
def api_channel_lookup(request, handle):
    return JsonResponse(services.channel_card(services.find_channel(handle), request.user))


@require_POST
@api_login_required
def api_channel_join(request, handle):
    conv = services.join_channel(request.user, handle)
    # Admins see the subscriber count move; the subscriber's other tabs pick the channel up.
    admins = list(services.Membership.objects.filter(conversation=conv).exclude(role="member").values_list("user_id", flat=True))
    realtime.broadcast(admins + [request.user.id], {"type": "conversation.update", "conversation": conv.id})
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_POST
@api_login_required
def api_channel_update(request, conversation_id):
    conv = services.update_channel(request.user, conversation_id, _json(request))
    admins = list(services.Membership.objects.filter(conversation=conv).exclude(role="member").values_list("user_id", flat=True))
    realtime.conversation_changed(admins, conv.id)
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_POST
@api_login_required
def api_channel_admins(request, conversation_id):
    conv, added = services.add_admins(request.user, conversation_id, _json(request).get("user_ids") or [])
    admins = list(services.Membership.objects.filter(conversation=conv).exclude(role="member").values_list("user_id", flat=True))
    realtime.conversation_changed(admins, conv.id)
    return JsonResponse(services.conversation_for(request.user, conv.id))


# ---------- secret chats ----------

@require_POST
@api_login_required
def api_device_key(request):
    data = _json(request)
    services.register_device_key(request.user, data.get("kid"), data.get("jwk"))
    return JsonResponse({"ok": True})


@require_POST
@api_login_required
def api_secret_create(request):
    data = _json(request)
    conv, msg, members = services.create_secret(request.user, data.get("kid"), int(data["user_id"]))
    realtime.broadcast(members, {"type": "message.new", "message": msg})
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_POST
@api_login_required
def api_secret_ttl(request, conversation_id):
    conv, msg, members = services.set_ttl(request.user, conversation_id, _json(request).get("ttl", 0))
    if msg:
        realtime.conversation_changed(members, conv.id)
        realtime.broadcast(members, {"type": "message.new", "message": msg})
    return JsonResponse(services.conversation_for(request.user, conv.id))


# ---------- attachments ----------

@require_POST
@api_login_required
def api_upload(request, conversation_id):
    message, members, created = attachments.upload_message(
        request.user, conversation_id, request.FILES.get("file"), request.POST
    )
    if created:
        realtime.broadcast(members, {"type": "message.new", "message": message})
        push.notify_offline(message, members)
    return JsonResponse({"message": message})


def media(request, attachment_id, variant):
    """Serves a file only to members of its conversation."""
    if not request.user.is_authenticated:
        raise Http404
    att = Attachment.objects.select_related("message").filter(pk=attachment_id).first()
    if att is None or att.message.deleted:
        raise Http404
    if not Membership.objects.filter(conversation_id=att.message.conversation_id, user=request.user).exists():
        raise Http404
    use_preview = variant == "preview" and bool(att.preview)
    f = att.preview if use_preview else att.file
    # Only content we decoded ourselves (photos, voice) is shown inline; everything else downloads.
    inline = att.message.kind in (Message.IMAGE, Message.VOICE)
    content_type = "image/webp" if use_preview else (att.mime if inline else "application/octet-stream")
    resp = FileResponse(f.open("rb"), content_type=content_type, as_attachment=not inline, filename=att.name)
    resp["Cache-Control"] = "private, max-age=31536000, immutable"
    resp["X-Content-Type-Options"] = "nosniff"
    resp["Content-Security-Policy"] = "sandbox; default-src 'none'; img-src 'self'; media-src 'self'"
    return resp


# ---------- search, pins, forwarding, chat preferences ----------

@require_GET
@api_login_required
def api_search(request):
    conv = _int_or_none(request.GET.get("conversation"))
    return JsonResponse({"messages": services.search_messages(request.user, request.GET.get("q"), conv)})


@require_POST
@api_login_required
def api_pin(request, conversation_id):
    conv, msg, members = services.pin_message(request.user, conversation_id, _json(request).get("message_id"))
    if msg:
        realtime.conversation_changed(members, conv.id)
        realtime.broadcast(members, {"type": "message.new", "message": msg})
    return JsonResponse(services.conversation_for(request.user, conv.id))


@require_POST
@api_login_required
def api_forward(request):
    data = _json(request)
    sent = services.forward(request.user, data.get("message_ids") or [], data.get("conversation_ids") or [])
    for message, members in sent:
        realtime.broadcast(members, {"type": "message.new", "message": message})
        push.notify_offline(message, members)
    return JsonResponse({"count": len(sent)})


@require_POST
@api_login_required
def api_prefs(request, conversation_id):
    services.set_prefs(request.user, conversation_id, _json(request))
    data = services.conversation_for(request.user, conversation_id)
    # The user's other tabs and devices.
    realtime.broadcast([request.user.id], {"type": "conversation.update", "conversation": conversation_id})
    return JsonResponse(data)


# ---------- stickers & GIFs ----------

@require_GET
@api_login_required
def api_stickers(request):
    return JsonResponse({"packs": [stickers.pack()], "gifs": gifs.enabled()})


@require_GET
@api_login_required
def api_gifs(request):
    return JsonResponse({"results": gifs.search(request.GET.get("q", ""))})


@require_POST
@api_login_required
def api_send_gif(request, conversation_id):
    data = _json(request)
    message, members, created = gifs.send(request.user, conversation_id, data.get("id"), data.get("client_id"), data.get("reply_to"))
    if created:
        realtime.broadcast(members, {"type": "message.new", "message": message})
        push.notify_offline(message, members)
    return JsonResponse({"message": message})
