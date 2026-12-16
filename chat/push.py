"""Web Push for people who are offline (no open tab). Online users get events over the WebSocket instead.

Keys come from VAPID_PRIVATE_KEY_FILE / VAPID_PUBLIC_KEY or are generated once into data/.
Sending happens on a small thread pool so it never blocks message delivery.
"""
import base64
import json
import logging
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from django.conf import settings

from . import services
from .models import Conversation, Membership, PushSubscription

log = logging.getLogger(__name__)
_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="webpush")


@lru_cache(maxsize=1)
def _keys():
    path = Path(settings.VAPID_PRIVATE_KEY_FILE)
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        key = ec.generate_private_key(ec.SECP256R1())
        path.write_bytes(key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    raw = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    return str(path), base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def public_key():
    return _keys()[1]


def subscribe(user, data):
    endpoint = str(data.get("endpoint") or "")
    keys = data.get("keys") or {}
    if not endpoint.startswith("https://") or not keys.get("p256dh") or not keys.get("auth"):
        raise services.ChatError("bad_subscription", "Некорректная подписка")
    PushSubscription.objects.update_or_create(
        endpoint=endpoint, defaults={"user": user, "p256dh": keys["p256dh"], "auth": keys["auth"]}
    )


def unsubscribe(user, endpoint):
    PushSubscription.objects.filter(user=user, endpoint=endpoint).delete()


def _send_one(sub_id, info, payload):
    from pywebpush import WebPushException, webpush  # imported lazily: only needed when someone subscribed

    try:
        webpush(
            info, json.dumps(payload), vapid_private_key=_keys()[0],
            vapid_claims={"sub": settings.VAPID_CLAIM_EMAIL}, ttl=payload.get("ttl", 60 * 60 * 12), timeout=10,
        )
    except WebPushException as e:
        status = getattr(e.response, "status_code", None)
        if status in (404, 410):  # the browser dropped this subscription
            PushSubscription.objects.filter(pk=sub_id).delete()
        else:
            log.warning("web push failed: %s", e)
    except Exception:  # never let a push failure surface in chat delivery
        log.exception("web push crashed")


def notify_offline(message, member_ids):
    """Queue pushes for members who have no open connection. Cheap no-op when nobody subscribed."""
    if message.get("kind") == "system" or (message.get("call") or {}).get("status") == "ended":
        return
    sender = message["sender"]
    targets = [uid for uid, online in services.online_map([m for m in member_ids if m != sender]).items() if not online]
    muted = set(Membership.objects.filter(conversation_id=message["conversation"], user_id__in=targets, muted=True)
                .values_list("user_id", flat=True))
    targets = [t for t in targets if t not in muted]
    if not targets:
        return
    subs = list(PushSubscription.objects.filter(user_id__in=targets))
    if not subs:
        return
    conv = Conversation.objects.filter(pk=message["conversation"]).values("kind", "title").first() or {}
    name = (message.get("sender_info") or {}).get("name", "Pulse")
    title = f"{name} · {conv['title']}" if conv.get("kind") == "group" else name
    payload = {
        "title": title,
        "body": _preview(message),
        "conversation": message["conversation"],
        "url": f"/#/c/{message['conversation']}",
        "icon": (message.get("sender_info") or {}).get("avatar") or "/static/chat/icons/icon-192.png",
    }
    for s in subs:
        _pool.submit(_send_one, s.id, s.info(), payload)


def notify_call(call):
    """Ring an offline callee's devices: opening the notification within the ring time still connects."""
    callee = call["callee"]
    if services.is_online(callee):
        return
    subs = list(PushSubscription.objects.filter(user_id=callee))
    caller = call["caller_card"]
    payload = {
        "title": caller["name"],
        "body": "📹 Входящий видеозвонок" if call["video"] else "📞 Входящий звонок",
        "conversation": call["conversation"],
        "url": f"/#/c/{call['conversation']}",
        "icon": caller.get("avatar") or "/static/chat/icons/icon-192.png",
        "tag": "call-" + call["id"],
        "ttl": 45,
    }
    for s in subs:
        _pool.submit(_send_one, s.id, s.info(), payload)


def _preview(m):
    if m.get("kind") == "sticker":
        return "Стикер"
    if m.get("encrypted"):
        return "🔒 Новое сообщение"
    if m.get("kind") == "call":
        status = (m.get("call") or {}).get("status")
        video = (m.get("call") or {}).get("video")
        return ("📹 " if video else "📞 ") + ("Пропущенный видеозвонок" if video else "Пропущенный звонок") if status != "declined" else "📞 Звонок отклонён"
    if m.get("kind") == "image":
        return "📷 " + (m.get("body") or "Фото")
    if m.get("kind") == "voice":
        return "🎤 Голосовое сообщение"
    if m.get("kind") == "file":
        return "📎 " + ((m.get("attachment") or {}).get("name") or "Файл")
    return (m.get("body") or "")[:140]
