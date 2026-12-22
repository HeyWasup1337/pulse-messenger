"""1:1 voice and video calls: state machine and signaling bookkeeping.

Media goes peer to peer over WebRTC; the server only relays SDP/ICE between the two
sockets that took part and writes a call-log message when the call is over.

State lives in the Django cache (Redis in production), so every worker sees it:
  call:<id>    -> the call dict
  incall:<uid> -> id of the call the user is in (also used as an atomic "busy" lock)
"""
import time
import uuid

from django.conf import settings
from django.core.cache import cache
from django.utils.translation import gettext as _

from . import services
from .models import Conversation, Message, user_card

TTL = 60 * 60 * 4  # hard cap on a call's bookkeeping; a real call ends long before


def _key(call_id):
    return f"call:{call_id}"


def _user_key(uid):
    return f"incall:{uid}"


def get(call_id):
    return cache.get(_key(str(call_id))) if call_id else None


def current_for(uid):
    call_id = cache.get(_user_key(uid))
    call = get(call_id)
    if call_id and call is None:  # stale lock left by a crashed worker
        cache.delete(_user_key(uid))
    return call


def public(call):
    """What clients get: never the channel names."""
    return {
        "id": call["id"], "conversation": call["conversation"], "video": call["video"],
        "caller": call["caller"], "callee": call["callee"], "state": call["state"],
        "peer_caller": call["caller_card"], "peer_callee": call["callee_card"],
        "started_at": call.get("started_at"),
    }


def start(caller, caller_channel, conversation_id, video):
    conv = Conversation.objects.filter(pk=conversation_id, memberships__user=caller).first()
    if conv is None:
        raise services.ChatError("not_found", _("Chat not found"))
    if conv.kind not in Conversation.ONE_TO_ONE:
        raise services.ChatError("unsupported", _("Calls work in one-to-one chats"))
    callee_id = next((uid for uid in services.member_ids(conv.id) if uid != caller.id), None)
    if callee_id is None:
        raise services.ChatError("unsupported", _("There is no one to call"))
    if current_for(caller.id):
        raise services.ChatError("busy_self", _("You’re already on a call"))

    from django.contrib.auth import get_user_model
    callee = get_user_model().objects.select_related("profile").get(pk=callee_id)
    call = {
        "id": uuid.uuid4().hex, "conversation": conv.id, "video": bool(video),
        "caller": caller.id, "callee": callee_id, "state": "ringing",
        "caller_channel": caller_channel, "callee_channel": None,
        "caller_card": user_card(caller), "callee_card": user_card(callee),
        "created_at": time.time(), "started_at": None,
    }
    if not cache.add(_user_key(caller.id), call["id"], TTL):
        raise services.ChatError("busy_self", _("You’re already on a call"))
    if not cache.add(_user_key(callee_id), call["id"], TTL) and current_for(callee_id) is not None:
        cache.delete(_user_key(caller.id))
        call["state"] = "busy"
        return call, _log(call, "busy")
    cache.set(_user_key(callee_id), call["id"], TTL)  # covers the stale-lock case above
    cache.set(_key(call["id"]), call, TTL)
    return call, None


def accept(user_id, channel, call_id):
    call = get(call_id)
    if not call or call["callee"] != user_id or call["state"] != "ringing":
        raise services.ChatError("call_gone", _("The call has already ended"))
    # Two tabs may answer at once: only the first one wins.
    if not cache.add(_key(call_id) + ":answered", channel, TTL):
        raise services.ChatError("call_gone", _("The call was answered on another device"))
    call.update(state="active", callee_channel=channel, started_at=time.time())
    cache.set(_key(call_id), call, TTL)
    return call


def peer_channel(call, user_id, channel):
    """Channel of the other side, if `channel` is a legitimate participant of an active call."""
    if call is None or call["state"] != "active":
        return None
    if user_id == call["caller"] and channel == call["caller_channel"]:
        return call["callee_channel"]
    if user_id == call["callee"] and channel == call["callee_channel"]:
        return call["caller_channel"]
    return None


def finish(call_id, user_id=None, reason="hangup", only_if_ringing=False):
    """End a call once (idempotent). Returns (call, status, log_message) or None if already over."""
    call = get(call_id)
    if call is None or (only_if_ringing and call["state"] != "ringing"):
        return None
    if user_id is not None and user_id not in (call["caller"], call["callee"]):
        return None
    if not cache.delete(_key(call_id)):  # someone else finished it first
        return None
    for uid in (call["caller"], call["callee"]):
        if cache.get(_user_key(uid)) == call["id"]:
            cache.delete(_user_key(uid))
    cache.delete(_key(call_id) + ":answered")

    if call["state"] == "active":
        status = "ended"
    elif reason == "timeout":
        status = "missed"
    elif user_id == call["callee"]:
        status = "declined"
    else:
        status = "cancelled" if reason == "hangup" else "missed"
    return call, status, _log(call, status)


def _log(call, status):
    duration = int(time.time() - call["started_at"]) if status == "ended" and call.get("started_at") else 0

    def on_create(msg):
        msg.call = {"video": call["video"], "status": status, "duration": duration}
        msg.save(update_fields=["call"])

    message, members, _created = services.send_message(
        call["caller"], call["conversation"], "", uuid.uuid4(), kind=Message.CALL, allow_empty=True, on_create=on_create,
    )
    return message, members


def ice_servers():
    return settings.CALL_ICE_SERVERS
