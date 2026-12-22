"""Chat domain logic shared by the HTTP API and the WebSocket consumer.

All functions here are synchronous; the consumer calls them through
database_sync_to_async.
"""
import re
import uuid
from datetime import timedelta

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import IntegrityError, transaction
from django.db.models import Count, OuterRef, Q, Subquery
from django.db.models.functions import Coalesce
from django.utils import timezone
from django.utils.translation import gettext as _

from .models import Conversation, DeviceKey, Membership, Message, Profile, user_public

User = get_user_model()

PRESENCE_TTL = 60 * 60 * 6  # safety net if a process dies without decrementing


class ChatError(Exception):
    def __init__(self, code, message=""):
        super().__init__(message or code)
        self.code = code


# ---------- users & presence ----------

def user_dict(user, online=None):
    return dict(user_public(user), online=is_online(user.id) if online is None else online)


def touch_last_seen(user_id):
    Profile.objects.update_or_create(user_id=user_id, defaults={"last_seen": timezone.now()})


def _presence_key(user_id):
    return f"presence:{user_id}"


def presence_connect(user_id) -> bool:
    """Count one more open socket. Returns True if the user just came online."""
    key = _presence_key(user_id)
    if cache.add(key, 1, PRESENCE_TTL):
        return True
    try:
        return cache.incr(key) == 1
    except ValueError:  # expired between add and incr
        cache.set(key, 1, PRESENCE_TTL)
        return True


def presence_disconnect(user_id) -> bool:
    """Count one socket fewer. Returns True if the user just went offline."""
    key = _presence_key(user_id)
    try:
        left = cache.decr(key)
    except ValueError:
        return True
    if left <= 0:
        cache.delete(key)
        return True
    return False


def is_online(user_id) -> bool:
    return bool(cache.get(_presence_key(user_id)))


def online_map(user_ids):
    found = cache.get_many([_presence_key(uid) for uid in user_ids])
    return {uid: bool(found.get(_presence_key(uid))) for uid in user_ids}


def contact_ids(user_id):
    """Everyone who shares at least one conversation with the user."""
    convs = Membership.objects.filter(user_id=user_id).values("conversation_id")
    return list(
        Membership.objects.filter(conversation_id__in=convs)
        .exclude(user_id=user_id)
        .values_list("user_id", flat=True)
        .distinct()
    )


def search_users(me, query, limit=20):
    query = (query or "").strip()
    if not query:
        return []
    qs = (
        User.objects.filter(is_active=True)
        .exclude(pk=me.pk)
        .filter(Q(username__icontains=query) | Q(first_name__icontains=query) | Q(last_name__icontains=query))
        .select_related("profile")
        .order_by("username")[:limit]
    )
    users = list(qs)
    online = online_map([u.id for u in users])
    return [user_dict(u, online[u.id]) for u in users]


# ---------- conversations ----------

def member_ids(conversation_id):
    return list(Membership.objects.filter(conversation_id=conversation_id).values_list("user_id", flat=True))


def is_member(user_id, conversation_id) -> bool:
    return Membership.objects.filter(user_id=user_id, conversation_id=conversation_id).exists()


def get_or_create_direct(me, other_id):
    if other_id == me.id:
        raise ChatError("self", _("You can’t message yourself"))
    other = User.objects.filter(pk=other_id, is_active=True).first()
    if other is None:
        raise ChatError("not_found", _("User not found"))
    key = Conversation.make_direct_key(me.id, other.id)
    conv = Conversation.objects.filter(direct_key=key).first()
    if conv:
        return conv, False
    try:
        with transaction.atomic():
            conv = Conversation.objects.create(kind=Conversation.DIRECT, direct_key=key)
            Membership.objects.bulk_create(
                [Membership(conversation=conv, user=me), Membership(conversation=conv, user=other)]
            )
        return conv, True
    except IntegrityError:  # created concurrently by the other side
        return Conversation.objects.get(direct_key=key), False


def purge_expired(conversation_ids=None):
    """Disappearing messages: wipe the ones whose timer ran out (cheap, indexed on expires_at)."""
    qs = Message.objects.filter(expires_at__lte=timezone.now(), deleted=False)
    if conversation_ids is not None:
        qs = qs.filter(conversation_id__in=conversation_ids)
    ids = list(qs.values_list("id", flat=True)[:500])
    if ids:
        from .models import Attachment
        for att in Attachment.objects.filter(message_id__in=ids):
            att.delete_files()
            att.delete()
        Message.objects.filter(pk__in=ids).update(deleted=True, body="", search_text="", reactions={})
    return ids


def list_conversations(me):
    """All of the user's conversations with last message, unread count and peer, in 4 queries.
    (Expired messages are purged by `manage.py purge_expired` and when a chat is opened;
    the client already hides them the moment their timer runs out.)"""
    my = Membership.objects.filter(conversation=OuterRef("pk"), user=me)
    unread = (
        Message.objects.filter(conversation=OuterRef("pk"), id__gt=OuterRef("my_last_read"))
        .exclude(sender=me)
        .order_by()
        .values("conversation")
        .annotate(c=Count("id"))
        .values("c")
    )
    convs = list(
        Conversation.objects.filter(memberships__user=me)
        .select_related(
            "last_message", "last_message__sender", "last_message__sender__profile", "last_message__reply_to",
            "last_message__attachment", "pinned_message",
        )
        .annotate(my_last_read=Subquery(my.values("last_read_id")[:1]))
        .annotate(unread=Coalesce(Subquery(unread), 0))
        .order_by("-updated_at")
    )
    return serialize_conversations(me, convs)


def serialize_conversations(me, convs):
    if not convs:
        return []
    ids = [c.id for c in convs]
    channel_ids = [c.id for c in convs if c.kind == Conversation.CHANNEL]
    # Channels can be huge and subscribers are private: only admins (and me) are listed.
    members = (
        Membership.objects.filter(conversation_id__in=ids)
        .exclude(Q(conversation_id__in=channel_ids) & Q(role=Membership.MEMBER) & ~Q(user=me))
        .select_related("user", "user__profile")
        .only(
            "conversation_id", "last_read_id", "role", "user__id", "user__username", "user__first_name",
            "user__last_name", "user__profile__avatar", "user__profile__avatar_version", "user__profile__user_id",
            "user__profile__last_seen", "user__profile__bio", "pinned_at", "muted", "archived",
        )
        .order_by("joined_at", "id")
    )
    by_conv = {}
    all_users = set()
    for m in members:
        by_conv.setdefault(m.conversation_id, []).append(m)
        all_users.add(m.user_id)
    online = online_map(list(all_users))
    subscribers = dict(
        Membership.objects.filter(conversation_id__in=channel_ids).order_by().values("conversation_id")
        .annotate(n=Count("id")).values_list("conversation_id", "n")
    ) if channel_ids else {}
    out = []
    for c in convs:
        ms = by_conv.get(c.id, [])
        others = [m for m in ms if m.user_id != me.id]
        peer = others[0].user if (c.kind in Conversation.ONE_TO_ONE and others) else None
        # Highest message id every other member has read: drives the double tick.
        peer_read = min((m.last_read_id for m in others), default=0)
        mine = next((m for m in ms if m.user_id == me.id), None)
        my_read = mine.last_read_id if mine else 0
        last = c.last_message
        pin = c.pinned_message
        out.append(
            {
                "id": c.id,
                "kind": c.kind,
                "title": c.title or (peer.get_full_name() or peer.username if peer else _("Chat")),
                "peer": user_dict(peer, online.get(peer.id)) if peer else None,
                "members": [dict(user_dict(m.user, online.get(m.user_id)), role=m.role, last_read=m.last_read_id) for m in ms],
                "last_message": last.to_dict() if last else None,
                "unread": getattr(c, "unread", 0),
                "my_read": my_read,
                "peer_read": peer_read,
                "updated_at": c.updated_at.isoformat(),
                "pinned_message": None if not pin or pin.deleted else {
                    "id": pin.id, "sender": pin.sender_id, "kind": pin.kind, "encrypted": pin.encrypted, "call": pin.call,
                    "body": pin.body if pin.encrypted else pin.body[:120],
                },
                "my_role": mine.role if mine else None,
                "handle": c.handle,
                "description": c.description,
                "subscribers": subscribers.get(c.id),
                "secret": {"keys": c.secret_keys, "ttl": c.ttl} if c.kind == Conversation.SECRET else None,
                "ttl": c.ttl,
                "pinned": bool(mine and mine.pinned_at),
                "pinned_at": mine.pinned_at.isoformat() if mine and mine.pinned_at else None,
                "muted": bool(mine and mine.muted),
                "archived": bool(mine and mine.archived),
            }
        )
    return out


def conversation_for(me, conversation_id):
    convs = list(
        Conversation.objects.filter(pk=conversation_id, memberships__user=me).select_related(
            "last_message", "last_message__sender", "last_message__sender__profile", "last_message__reply_to",
            "last_message__attachment", "pinned_message",
        )
    )
    if not convs:
        raise ChatError("not_found", _("Chat not found"))
    data = serialize_conversations(me, convs)[0]
    data["unread"] = unread_count(me.id, conversation_id, data["my_read"])
    return data


def unread_count(user_id, conversation_id, last_read_id):
    return Message.objects.filter(conversation_id=conversation_id, id__gt=last_read_id).exclude(sender_id=user_id).count()


# ---------- messages ----------

def fetch_messages(me, conversation_id, before=None, after=None, limit=None, around=None):
    if not is_member(me.id, conversation_id):
        raise ChatError("not_found", _("Chat not found"))
    purge_expired([conversation_id])
    limit = max(1, min(int(limit or settings.CHAT_PAGE_SIZE), 100))
    qs = Message.objects.filter(conversation_id=conversation_id).select_related("sender", "sender__profile", "reply_to", "attachment")
    if around is not None:
        # A window centred on one message (jumping to a search result or a quote).
        half = limit // 2
        older = list(qs.filter(id__lte=around).order_by("-id")[: half + 1])
        newer = list(qs.filter(id__gt=around).order_by("id")[: half + 1])
        has_more = len(older) > half
        has_newer = len(newer) > half
        rows = list(reversed(older[:half])) + newer[:half]
        return {"messages": [m.to_dict() for m in rows], "has_more": has_more, "has_newer": has_newer}
    if after is not None:
        # Catch-up after a reconnect: oldest first.
        rows = list(qs.filter(id__gt=after).order_by("id")[: limit + 1])
        has_more = len(rows) > limit
        rows = rows[:limit]
    else:
        if before is not None:
            qs = qs.filter(id__lt=before)
        rows = list(qs.order_by("-id")[: limit + 1])
        has_more = len(rows) > limit
        rows = list(reversed(rows[:limit]))
    return {"messages": [m.to_dict() for m in rows], "has_more": has_more}


def send_message(user_id, conversation_id, body, client_id, reply_to=None, kind=Message.TEXT, **extra):
    """Store a message. Returns (message_dict, member_ids, created)."""
    body = (body or "").strip()
    encrypted = bool(extra.get("encrypted"))
    if not body and not extra.get("allow_empty"):
        raise ChatError("empty", _("The message is empty"))
    if len(body) > (ENCRYPTED_MAX_LENGTH if encrypted else settings.CHAT_MESSAGE_MAX_LENGTH):
        raise ChatError("too_long", _("The message is longer than %(n)s characters") % {"n": settings.CHAT_MESSAGE_MAX_LENGTH})
    me = Membership.objects.filter(conversation_id=conversation_id, user_id=user_id).values(
        "role", "conversation__kind", "conversation__ttl").first()
    if me is None:
        raise ChatError("not_found", _("Chat not found"))
    conv_kind = me["conversation__kind"]
    if conv_kind == Conversation.CHANNEL and kind != Message.SYSTEM and me["role"] not in Membership.CAN_POST_IN_CHANNEL:
        raise ChatError("read_only", _("Only admins can post in a channel"))
    if conv_kind == Conversation.SECRET and kind not in (Message.SYSTEM, Message.CALL):
        if kind not in (Message.TEXT, Message.FILE) or not encrypted:
            raise ChatError("e2e_required", _("Everything in a secret chat has to be encrypted"))
    if kind == Message.STICKER:
        from .stickers import is_valid
        if not is_valid(body):
            raise ChatError("bad_sticker", _("Unknown sticker"))
    if encrypted and (conv_kind != Conversation.SECRET or not E2E_BODY_RE.match(body)):
        raise ChatError("bad_ciphertext", _("Invalid encrypted message"))
    ttl = me["conversation__ttl"]
    expires_at = timezone.now() + timedelta(seconds=ttl) if ttl and kind not in (Message.SYSTEM, Message.CALL) else None
    members = member_ids(conversation_id)

    existing = Message.objects.filter(sender_id=user_id, client_id=client_id).select_related("sender", "sender__profile", "reply_to", "attachment").first()
    if existing:  # duplicate resend after reconnect
        return existing.to_dict(), members, False
    reply = None
    if reply_to:
        reply = Message.objects.filter(pk=reply_to, conversation_id=conversation_id).first()
    try:
        with transaction.atomic():
            msg = Message.objects.create(
                conversation_id=conversation_id, sender_id=user_id, body=body, client_id=client_id,
                reply_to=reply, kind=kind, encrypted=encrypted, expires_at=expires_at,
                event=extra.get("event"),
            )
            if extra.get("on_create"):
                extra["on_create"](msg)
            Conversation.objects.filter(pk=conversation_id).update(last_message=msg, updated_at=timezone.now())
            # Sending implies having read everything up to here.
            Membership.objects.filter(conversation_id=conversation_id, user_id=user_id).update(last_read_id=msg.id)
    except IntegrityError:
        msg = Message.objects.select_related("sender", "sender__profile", "reply_to", "attachment").get(sender_id=user_id, client_id=client_id)
        return msg.to_dict(), members, False
    return msg.to_dict(), members, True


ENCRYPTED_MAX_LENGTH = 22000  # 4000 chars of UTF-8 (up to 4 bytes each) + GCM tag, base64url
E2E_BODY_RE = re.compile(r"^e1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,21800}$")


# Service lines in a chat. `event` carries the facts so that each client words them in its own
# language (EVENTS in app.js); `body` is the plain English record of the same thing.
EVENTS = {
    "group_created": "{by} created the group “{title}”",
    "group_renamed": "{by} renamed the group to “{title}”",
    "channel_created": "Channel “{title}” created",
    "channel_renamed": "{by} renamed the channel to “{title}”",
    "members_added": "{by} added {names}",
    "member_left": "{by} left the group",
    "pinned": "{by} pinned a message",
    "unpinned": "{by} unpinned a message",
    "secret_created": "Secret chat created",
    "ttl_on": "{by} turned on auto-delete: {ttl} s",
    "ttl_off": "{by} turned off auto-delete",
}


def system_message(conversation_id, actor, code, **facts):
    event = {"code": code, "by": _display(actor), **facts}
    msg, members, _created = send_message(
        actor.id, conversation_id, EVENTS[code].format(**event), uuid.uuid4(), kind=Message.SYSTEM, event=event)
    return msg, members


def _own_message(user_id, message_id, deleting=False):
    msg = Message.objects.select_related("sender", "sender__profile", "reply_to", "attachment").filter(pk=message_id).first()
    if msg is None or msg.sender_id != user_id or msg.kind in (Message.SYSTEM, Message.CALL):
        raise ChatError("forbidden", _("You can only change your own messages"))
    if msg.kind == Message.STICKER and not deleting:
        raise ChatError("forbidden", _("Stickers can’t be edited"))
    if msg.deleted:
        raise ChatError("deleted", _("The message has already been deleted"))
    return msg


def edit_message(user_id, message_id, body):
    body = (body or "").strip()
    msg = _own_message(user_id, message_id)
    if not body and not msg_has_attachment(msg):
        raise ChatError("empty", _("The message is empty"))
    if msg.encrypted and not E2E_BODY_RE.match(body):
        raise ChatError("bad_ciphertext", _("Invalid encrypted message"))
    if not msg.encrypted and len(body) > settings.CHAT_MESSAGE_MAX_LENGTH:
        raise ChatError("too_long", _("The message is longer than %(n)s characters") % {"n": settings.CHAT_MESSAGE_MAX_LENGTH})
    if body != msg.body:
        msg.body = body
        msg.edited_at = timezone.now()
        msg.save(update_fields=["body", "edited_at"])
    return msg.to_dict(), member_ids(msg.conversation_id)


def delete_message(user_id, message_id):
    msg = _own_message(user_id, message_id, deleting=True)
    msg.deleted = True
    msg.body = ""
    msg.save(update_fields=["deleted", "body"])
    on_message_deleted(msg)
    return msg.to_dict(), member_ids(msg.conversation_id)


def msg_has_attachment(msg):
    return msg.attachment_or_none() is not None


def on_message_deleted(msg):
    att = msg.attachment_or_none()
    if att:
        att.delete_files()
        att.delete()


# ---------- groups ----------

def _display(user):
    return user.get_full_name() or user.username


def _active_users(ids, exclude=()):
    ids = {int(i) for i in ids} - set(exclude)
    return list(User.objects.filter(pk__in=ids, is_active=True))


def create_group(me, title, user_ids):
    title = (title or "").strip()
    if not title:
        raise ChatError("title", _("Enter a group name"))
    if len(title) > 80:
        raise ChatError("title", _("The name is longer than 80 characters"))
    users = _active_users(user_ids, exclude=[me.id])
    if not users:
        raise ChatError("members", _("Add at least one member"))
    if len(users) > settings.CHAT_GROUP_MAX_MEMBERS - 1:
        raise ChatError("members", _("A group can have up to %(n)s members") % {"n": settings.CHAT_GROUP_MAX_MEMBERS})
    with transaction.atomic():
        conv = Conversation.objects.create(kind=Conversation.GROUP, title=title)
        Membership.objects.bulk_create(
            [Membership(conversation=conv, user=me, role=Membership.OWNER)]
            + [Membership(conversation=conv, user=u) for u in users]
        )
    msg, members = system_message(conv.id, me, "group_created", title=title)
    return conv, msg, members


def _group_for(me, conversation_id, kinds=(Conversation.GROUP,)):
    conv = Conversation.objects.filter(pk=conversation_id, kind__in=kinds, memberships__user=me).first()
    if conv is None:
        raise ChatError("not_found", _("Group not found"))
    return conv


def _role(me, conv):
    return Membership.objects.filter(conversation=conv, user=me).values_list("role", flat=True).first()


def add_members(me, conversation_id, user_ids):
    conv = _group_for(me, conversation_id)
    current = set(member_ids(conv.id))
    users = _active_users(user_ids, exclude=current)
    if not users:
        raise ChatError("members", _("These people are already in the group"))
    if len(current) + len(users) > settings.CHAT_GROUP_MAX_MEMBERS:
        raise ChatError("members", _("A group can have up to %(n)s members") % {"n": settings.CHAT_GROUP_MAX_MEMBERS})
    # New members start with the history marked read.
    last_id = conv.last_message_id or 0
    Membership.objects.bulk_create([Membership(conversation=conv, user=u, last_read_id=last_id) for u in users])
    names = ", ".join(_display(u) for u in users)
    msg, members = system_message(conv.id, me, "members_added", names=names)
    return conv, msg, members, [u.id for u in users]


def rename_group(me, conversation_id, title):
    conv = _group_for(me, conversation_id, (Conversation.GROUP, Conversation.CHANNEL))
    if conv.kind == Conversation.CHANNEL and _role(me, conv) not in Membership.CAN_POST_IN_CHANNEL:
        raise ChatError("forbidden", _("Only admins can change the channel"))
    title = (title or "").strip()
    if not title or len(title) > 80:
        raise ChatError("title", _("The name must be 1 to 80 characters long"))
    if title == conv.title:
        return conv, None, member_ids(conv.id)
    conv.title = title
    conv.save(update_fields=["title", "updated_at"])
    code = "channel_renamed" if conv.kind == Conversation.CHANNEL else "group_renamed"
    msg, members = system_message(conv.id, me, code, title=title)
    return conv, msg, members


def leave_group(me, conversation_id):
    conv = _group_for(me, conversation_id, (Conversation.GROUP, Conversation.CHANNEL, Conversation.SECRET))
    if conv.kind == Conversation.GROUP:
        msg, members = system_message(conv.id, me, "member_left")
    else:  # channels: no "X left" spam; secret chats: just close it on our side
        msg, members = None, member_ids(conv.id)
    Membership.objects.filter(conversation=conv, user=me).delete()
    remaining = [m for m in members if m != me.id]
    if not remaining or conv.kind == Conversation.SECRET:
        # A secret chat is deleted for both sides: the other device couldn't use it anyway.
        conv.delete()
    elif not Membership.objects.filter(conversation=conv, role=Membership.OWNER).exists():
        heir = (Membership.objects.filter(conversation=conv, role=Membership.ADMIN).order_by("joined_at", "id").first()
                or Membership.objects.filter(conversation=conv).order_by("joined_at", "id").first())
        heir.role = Membership.OWNER
        heir.save(update_fields=["role"])
    return msg, remaining


def mark_read(user_id, conversation_id, message_id):
    """Advance the read pointer (never backwards). Returns member ids if it moved, else None."""
    newest = (
        Message.objects.filter(conversation_id=conversation_id, id__lte=message_id)
        .order_by("-id")
        .values_list("id", flat=True)
        .first()
    )
    if newest is None:
        return None
    moved = Membership.objects.filter(
        conversation_id=conversation_id, user_id=user_id, last_read_id__lt=newest
    ).update(last_read_id=newest)
    if not moved:
        return None
    return member_ids(conversation_id), newest


# ---------- reactions ----------

ALLOWED_REACTION_MAX = 16


def _valid_emoji(emoji):
    return isinstance(emoji, str) and 0 < len(emoji) <= ALLOWED_REACTION_MAX and not any(c.isalnum() or c.isspace() for c in emoji)


def react(user_id, message_id, emoji):
    """One reaction per person per message: same emoji toggles off, another one replaces it."""
    if not _valid_emoji(emoji):
        raise ChatError("bad_emoji", _("Unsupported reaction"))
    with transaction.atomic():
        msg = Message.objects.select_for_update().filter(pk=message_id).first()
        if msg is None or msg.deleted or msg.kind == Message.SYSTEM or not is_member(user_id, msg.conversation_id):
            raise ChatError("not_found", _("Message not found"))
        reactions = {k: [u for u in v if u != user_id] for k, v in (msg.reactions or {}).items()}
        had = user_id in (msg.reactions or {}).get(emoji, [])
        if not had:
            reactions.setdefault(emoji, []).append(user_id)
        msg.reactions = {k: v for k, v in reactions.items() if v}
        msg.save(update_fields=["reactions"])
    return {"id": msg.id, "conversation": msg.conversation_id, "reactions": msg.reactions}, member_ids(msg.conversation_id)


# ---------- search ----------

def search_messages(me, query, conversation_id=None, limit=40):
    query = (query or "").strip()
    if len(query) < 2:
        return []
    convs = Membership.objects.filter(user=me).values("conversation_id")
    qs = (
        Message.objects.filter(conversation_id__in=convs, deleted=False, search_text__contains=query.lower())
        .exclude(kind=Message.SYSTEM)
        .select_related("sender", "sender__profile", "reply_to", "attachment")
        .order_by("-id")
    )
    if conversation_id is not None:
        qs = qs.filter(conversation_id=conversation_id)
    return [m.to_dict() for m in qs[:limit]]


# ---------- pins, forwarding, chat preferences ----------

def pin_message(me, conversation_id, message_id):
    conv = Conversation.objects.filter(pk=conversation_id, memberships__user=me).first()
    if conv is None:
        raise ChatError("not_found", _("Chat not found"))
    msg = None
    if message_id:
        msg = Message.objects.filter(pk=message_id, conversation=conv, deleted=False).exclude(kind=Message.SYSTEM).first()
        if msg is None:
            raise ChatError("not_found", _("Message not found"))
    if conv.pinned_message_id == (msg.id if msg else None):
        return conv, None, member_ids(conv.id)
    Conversation.objects.filter(pk=conv.pk).update(pinned_message=msg)
    if msg:
        quotable = not msg.encrypted and msg.kind not in (Message.STICKER, Message.CALL)
        sys_msg, members = system_message(conv.id, me, "pinned", text=msg.body[:40] if quotable else "")
    else:
        sys_msg, members = system_message(conv.id, me, "unpinned")
    return conv, sys_msg, members


def forward(me, message_ids, conversation_ids):
    """Copies messages (with attachments) into other chats. Returns [(message_dict, members)]."""
    from .attachments import copy_attachment

    ids = [int(i) for i in message_ids][:50]
    targets = [int(c) for c in conversation_ids][:20]
    mine = set(Membership.objects.filter(user=me).values_list("conversation_id", flat=True))
    if not ids or not targets or any(t not in mine for t in targets):
        raise ChatError("not_found", _("Chat not found"))
    if Conversation.objects.filter(pk__in=targets, kind=Conversation.SECRET).exists():
        raise ChatError("e2e_required", _("You can’t forward to a secret chat"))
    msgs = list(
        Message.objects.filter(pk__in=ids, conversation_id__in=mine, deleted=False, encrypted=False)
        .exclude(kind__in=(Message.SYSTEM, Message.CALL)).select_related("sender", "attachment").order_by("id")
    )
    if not msgs:
        raise ChatError("not_found", _("Messages not found"))
    out = []
    for target in targets:
        for src in msgs:
            origin = src.forwarded_from or {"id": src.sender_id, "name": _display(src.sender)}
            att = src.attachment_or_none()

            def on_create(new, att=att, origin=origin):
                new.forwarded_from = origin
                new.save(update_fields=["forwarded_from"])
                if att:
                    copy_attachment(att, new)

            out.append(send_message(
                me.id, target, src.body, uuid.uuid4(), kind=src.kind, allow_empty=True, on_create=on_create,
            )[:2])
    return out


def set_prefs(me, conversation_id, data):
    m = Membership.objects.filter(user=me, conversation_id=conversation_id).first()
    if m is None:
        raise ChatError("not_found", _("Chat not found"))
    if "pinned" in data:
        m.pinned_at = timezone.now() if data["pinned"] else None
    if "muted" in data:
        m.muted = bool(data["muted"])
    if "archived" in data:
        m.archived = bool(data["archived"])
        if m.archived:
            m.pinned_at = None
    m.save(update_fields=["pinned_at", "muted", "archived"])


# ---------- channels ----------

HANDLE_RE = re.compile(r"^[a-z][a-z0-9_]{3,31}$")


def _clean_handle(handle):
    handle = (handle or "").strip().lstrip("@").lower()
    if not HANDLE_RE.match(handle):
        raise ChatError("handle", _("Link: 4–32 characters, Latin letters, digits and _, starting with a letter"))
    return handle


def create_channel(me, title, handle, description=""):
    title = (title or "").strip()
    if not title or len(title) > 80:
        raise ChatError("title", _("The name must be 1 to 80 characters long"))
    handle = _clean_handle(handle)
    description = (description or "").strip()[:255]
    try:
        with transaction.atomic():
            conv = Conversation.objects.create(kind=Conversation.CHANNEL, title=title, handle=handle, description=description)
            Membership.objects.create(conversation=conv, user=me, role=Membership.OWNER)
    except IntegrityError:
        raise ChatError("handle_taken", _("This link is already taken"))
    msg, members = system_message(conv.id, me, "channel_created", title=title)
    return conv, msg, members


def channel_card(conv, me=None):
    return {
        "id": conv.id, "kind": conv.kind, "title": conv.title, "handle": conv.handle, "description": conv.description,
        "subscribers": Membership.objects.filter(conversation=conv).count(),
        "joined": bool(me and Membership.objects.filter(conversation=conv, user=me).exists()),
    }


def find_channel(handle_or_id):
    qs = Conversation.objects.filter(kind=Conversation.CHANNEL)
    key = str(handle_or_id).lstrip("@").lower()
    conv = qs.filter(pk=int(key)).first() if key.isdigit() else qs.filter(handle=key).first()
    if conv is None:
        raise ChatError("not_found", _("Channel not found"))
    return conv


def join_channel(me, handle_or_id):
    conv = find_channel(handle_or_id)
    Membership.objects.get_or_create(
        conversation=conv, user=me, defaults={"last_read_id": conv.last_message_id or 0, "role": Membership.MEMBER}
    )
    return conv


def search_channels(me, query, limit=10):
    query = (query or "").strip().lstrip("@")
    if len(query) < 2:
        return []
    convs = list(
        Conversation.objects.filter(kind=Conversation.CHANNEL)
        .filter(Q(search_title__contains=query.lower()) | Q(handle__startswith=query.lower()))
        .annotate(n=Count("memberships")).order_by("-n")[:limit]
    )
    joined = set(Membership.objects.filter(user=me, conversation__in=convs).values_list("conversation_id", flat=True))
    return [{"id": c.id, "kind": c.kind, "title": c.title, "handle": c.handle, "description": c.description,
             "subscribers": c.n, "joined": c.id in joined} for c in convs]


def update_channel(me, conversation_id, data):
    conv = _group_for(me, conversation_id, (Conversation.CHANNEL,))
    if _role(me, conv) not in Membership.CAN_POST_IN_CHANNEL:
        raise ChatError("forbidden", _("Only admins can change the channel"))
    fields = []
    if "description" in data:
        conv.description = str(data["description"] or "").strip()[:255]
        fields.append("description")
    if "handle" in data:
        conv.handle = _clean_handle(data["handle"])
        fields.append("handle")
    if fields:
        try:
            conv.save(update_fields=fields + ["updated_at"])
        except IntegrityError:
            raise ChatError("handle_taken", _("This link is already taken"))
    return conv


def add_admins(me, conversation_id, user_ids):
    """Owner makes people channel admins (subscribing them if needed)."""
    conv = _group_for(me, conversation_id, (Conversation.CHANNEL,))
    if _role(me, conv) != Membership.OWNER:
        raise ChatError("forbidden", _("Only the owner can appoint admins"))
    users = _active_users(user_ids, exclude=[me.id])
    if not users:
        raise ChatError("members", _("Choose people"))
    for u in users:
        m, created = Membership.objects.get_or_create(
            conversation=conv, user=u, defaults={"role": Membership.ADMIN, "last_read_id": conv.last_message_id or 0})
        if not created and m.role == Membership.MEMBER:
            m.role = Membership.ADMIN
            m.save(update_fields=["role"])
    return conv, [u.id for u in users]


# ---------- secret chats (end-to-end encrypted) ----------

def register_device_key(user, kid, jwk):
    kid = str(kid or "")
    if not re.match(r"^[A-Za-z0-9_-]{16,40}$", kid) or not isinstance(jwk, dict):
        raise ChatError("bad_key", _("Invalid key"))
    pub = {k: jwk.get(k) for k in ("kty", "crv", "x", "y")}
    if pub["kty"] != "EC" or pub["crv"] != "P-256" or not all(isinstance(pub[k], str) and 40 <= len(pub[k]) <= 48 for k in ("x", "y")):
        raise ChatError("bad_key", _("Invalid key"))
    key, created = DeviceKey.objects.get_or_create(kid=kid, defaults={"user": user, "jwk": pub})
    if key.user_id != user.id or key.jwk != pub:
        raise ChatError("bad_key", _("This key is already registered"))
    if not created:
        key.save(update_fields=["last_used"])
    return key


def create_secret(me, my_kid, other_id):
    if int(other_id) == me.id:
        raise ChatError("self", _("You can’t start a secret chat with yourself"))
    mine = DeviceKey.objects.filter(user=me, kid=str(my_kid or "")).first()
    if mine is None:
        raise ChatError("no_key", _("This device’s key wasn’t found, reload the page"))
    other = User.objects.filter(pk=other_id, is_active=True).first()
    if other is None:
        raise ChatError("not_found", _("User not found"))
    theirs = DeviceKey.objects.filter(user=other).order_by("-last_used").first()
    if theirs is None:
        raise ChatError("peer_no_key", _("They haven’t opened Pulse since the update, so a secret chat isn’t possible yet"))
    with transaction.atomic():
        conv = Conversation.objects.create(kind=Conversation.SECRET, secret_keys={
            str(me.id): {"kid": mine.kid, "jwk": mine.jwk},
            str(other.id): {"kid": theirs.kid, "jwk": theirs.jwk},
        })
        Membership.objects.bulk_create([Membership(conversation=conv, user=me, role=Membership.OWNER),
                                        Membership(conversation=conv, user=other)])
    msg, members = system_message(conv.id, me, "secret_created")
    return conv, msg, members


TTL_CHOICES = (0, 30, 300, 3600, 86400, 604800)  # seconds; 0 is off


def set_ttl(me, conversation_id, ttl):
    """Disappearing messages, for any chat. In channels only admins may change it."""
    ttl = int(ttl)
    if ttl not in TTL_CHOICES:
        raise ChatError("bad_ttl", _("Invalid timer"))
    conv = _group_for(me, conversation_id, [k for k, _label in Conversation.KINDS])
    if conv.kind == Conversation.CHANNEL and _role(me, conv) not in Membership.CAN_POST_IN_CHANNEL:
        raise ChatError("forbidden", _("Only admins can change the channel"))
    if conv.ttl == ttl:
        return conv, None, member_ids(conv.id)
    Conversation.objects.filter(pk=conv.pk).update(ttl=ttl)
    conv.ttl = ttl
    msg, members = system_message(conv.id, me, "ttl_on", ttl=ttl) if ttl else system_message(conv.id, me, "ttl_off")
    return conv, msg, members
