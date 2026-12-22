"""One WebSocket per browser tab carries every event for that user.

Each user has a channel-layer group "user.<id>"; every open tab joins it.
Fan-out is therefore one group_send per conversation member, regardless of
how many tabs or conversations they have open.
"""
import asyncio
import time
import uuid

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from django.conf import settings
from django.utils import timezone, translation
from django.utils.translation import gettext as _

from . import calls, language, push, services
from .models import Message
from .realtime import abroadcast, user_group


class ChatConsumer(AsyncJsonWebsocketConsumer):
    async def connect(self):
        user = self.scope.get("user")
        if not user or not user.is_authenticated:
            await self.close(code=4401)
            return
        self.user = user
        self.language = language.from_scope(self.scope)
        self.group = user_group(user.id)
        self._members_cache = {}
        self._bucket = []  # send timestamps for rate limiting
        await self.channel_layer.group_add(self.group, self.channel_name)
        await self.accept()
        came_online = await database_sync_to_async(services.presence_connect)(user.id)
        await self.send_json({"type": "hello", "user": await database_sync_to_async(services.user_dict)(user, True)})
        if came_online:
            await self._broadcast_presence(True)
        # Opened the app (e.g. from a push) while someone is still ringing us.
        call = await database_sync_to_async(calls.current_for)(user.id)
        if call and call["state"] == "ringing" and call["callee"] == user.id:
            await self.send_json({"type": "call.incoming", "call": calls.public(call)})

    async def disconnect(self, code):
        if not hasattr(self, "user"):
            return
        await self.channel_layer.group_discard(self.group, self.channel_name)
        await self._drop_call()
        went_offline = await database_sync_to_async(services.presence_disconnect)(self.user.id)
        if went_offline:
            await database_sync_to_async(services.touch_last_seen)(self.user.id)
            await self._broadcast_presence(False)

    # ---------- incoming ----------

    async def receive_json(self, content, **kwargs):
        if not isinstance(content, dict):
            return
        kind = content.get("type")
        handler = {
            "message.send": self._on_send,
            "message.edit": self._on_edit,
            "message.delete": self._on_delete,
            "react": self._on_react,
            "typing": self._on_typing,
            "read": self._on_read,
            "ping": self._on_ping,
            "call.start": self._on_call_start,
            "call.accept": self._on_call_accept,
            "call.signal": self._on_call_signal,
            "call.end": self._on_call_end,
        }.get(kind)
        if handler is None:
            await self.send_json({"type": "error", "code": "unknown_type"})
            return
        try:
            with translation.override(self.language):  # for error messages
                await handler(content)
        except services.ChatError as e:
            await self.send_json(
                {"type": "error", "code": e.code, "message": str(e), "client_id": content.get("client_id")}
            )
        except (TypeError, ValueError):
            await self.send_json({"type": "error", "code": "bad_request", "client_id": content.get("client_id")})

    async def _on_ping(self, content):
        await self.send_json({"type": "pong", "t": content.get("t")})

    async def _on_send(self, content):
        conv_id = int(content["conversation"])
        client_id = uuid.UUID(str(content["client_id"]))
        if not self._allow_send():
            raise services.ChatError("rate_limited", _("Too fast, wait a second"))
        reply_to = content.get("reply_to")
        message, members, created = await database_sync_to_async(services.send_message)(
            self.user.id, conv_id, content.get("body", ""), client_id, reply_to=int(reply_to) if reply_to else None,
            encrypted=bool(content.get("encrypted")),
            kind=Message.STICKER if content.get("kind") == "sticker" else Message.TEXT,
        )
        self._members_cache[conv_id] = members
        if not created:
            # Resend of a message we already stored: only the sender needs the ack.
            await self.send_json({"type": "message.new", "message": message})
            return
        await abroadcast(members, {"type": "message.new", "message": message})
        await database_sync_to_async(push.notify_offline)(message, members)

    async def _on_edit(self, content):
        message, members = await database_sync_to_async(services.edit_message)(
            self.user.id, int(content["id"]), content.get("body", "")
        )
        await abroadcast(members, {"type": "message.update", "message": message})

    async def _on_react(self, content):
        payload, members = await database_sync_to_async(services.react)(
            self.user.id, int(content["id"]), content.get("emoji")
        )
        await abroadcast(members, dict(payload, type="message.reactions"))

    async def _on_delete(self, content):
        message, members = await database_sync_to_async(services.delete_message)(self.user.id, int(content["id"]))
        await abroadcast(members, {"type": "message.update", "message": message})

    async def _on_typing(self, content):
        conv_id = int(content["conversation"])
        if await self._kind(conv_id) == "channel":
            return  # nobody needs to see an admin typing a post
        members = await self._members(conv_id)
        if self.user.id not in members:
            return
        event = {
            "type": "chat.event",
            "payload": {"type": "typing", "conversation": conv_id, "user": self.user.id},
        }
        for uid in members:
            if uid != self.user.id:
                await self.channel_layer.group_send(user_group(uid), event)

    async def _on_read(self, content):
        conv_id = int(content["conversation"])
        message_id = int(content["message_id"])
        if self.user.id not in await self._members(conv_id):
            return
        result = await database_sync_to_async(services.mark_read)(self.user.id, conv_id, message_id)
        if not result:
            return
        members, newest = result
        if await self._kind(conv_id) == "channel":
            members = [self.user.id]  # subscribers' reads are private; only sync our own tabs
        event = {
            "type": "chat.event",
            "payload": {"type": "read", "conversation": conv_id, "user": self.user.id, "message_id": newest},
        }
        # Includes our own group so the user's other tabs clear the badge too.
        for uid in members:
            await self.channel_layer.group_send(user_group(uid), event)

    # ---------- calls ----------
    # Ringing goes to every tab of the callee; once answered, SDP/ICE flows only
    # between the two sockets that are actually in the call.

    async def _on_call_start(self, content):
        call, busy_log = await database_sync_to_async(calls.start)(
            self.user, self.channel_name, int(content["conversation"]), bool(content.get("video"))
        )
        if busy_log:
            await self.send_json({"type": "call.ended", "id": call["id"], "status": "busy"})
            await abroadcast(busy_log[1], {"type": "message.new", "message": busy_log[0]})
            return
        info = calls.public(call)
        await self.send_json({"type": "call.ringing", "call": info})
        await abroadcast([call["callee"]], {"type": "call.incoming", "call": info})
        await database_sync_to_async(push.notify_call)(call)
        self._ring_task = asyncio.ensure_future(self._ring_timeout(call["id"]))

    async def _ring_timeout(self, call_id):
        await asyncio.sleep(settings.CALL_RING_TIMEOUT)
        await self._finish(call_id, None, "timeout", only_if_ringing=True)

    async def _on_call_accept(self, content):
        call = await database_sync_to_async(calls.accept)(self.user.id, self.channel_name, str(content["id"]))
        info = calls.public(call)
        # Caller's tab starts the WebRTC offer; callee's other tabs stop ringing.
        await self.channel_layer.send(call["caller_channel"], {"type": "chat.event", "payload": {"type": "call.accepted", "call": info}})
        await abroadcast([self.user.id], {"type": "call.answered", "call": info})

    async def _on_call_signal(self, content):
        call = await database_sync_to_async(calls.get)(str(content.get("id")))
        target = calls.peer_channel(call, self.user.id, self.channel_name)
        data = content.get("data")
        if not target or not isinstance(data, dict) or len(str(data)) > 64_000:
            return
        await self.channel_layer.send(target, {"type": "chat.event", "payload": {"type": "call.signal", "id": call["id"], "data": data}})

    async def _on_call_end(self, content):
        await self._finish(str(content.get("id")), self.user.id, "hangup")

    async def _finish(self, call_id, user_id, reason, only_if_ringing=False):
        result = await database_sync_to_async(calls.finish)(call_id, user_id, reason, only_if_ringing)
        if not result:
            return
        call, status, (message, members) = result
        ended = {"type": "call.ended", "id": call["id"], "status": status}
        await abroadcast([call["caller"], call["callee"]], ended)
        await abroadcast(members, {"type": "message.new", "message": message})
        await database_sync_to_async(push.notify_offline)(message, members)

    async def _drop_call(self):
        task = getattr(self, "_ring_task", None)
        call = await database_sync_to_async(calls.current_for)(self.user.id)
        if call and self.channel_name in (call["caller_channel"], call["callee_channel"]):
            await self._finish(call["id"], self.user.id, "disconnect")
        if task:
            task.cancel()

    # ---------- outgoing (channel layer -> socket) ----------

    async def chat_event(self, event):
        payload = event["payload"]
        if payload["type"] in ("conversation.update", "conversation.removed"):
            self._members_cache.pop(payload["conversation"], None)
        await self.send_json(payload)

    # ---------- helpers ----------

    async def _kind(self, conv_id):
        cache = self.__dict__.setdefault("_kinds", {})
        if conv_id not in cache:
            cache[conv_id] = await database_sync_to_async(
                lambda: services.Conversation.objects.filter(pk=conv_id).values_list("kind", flat=True).first())()
        return cache[conv_id]

    async def _members(self, conv_id):
        members = self._members_cache.get(conv_id)
        if members is None:
            members = await database_sync_to_async(services.member_ids)(conv_id)
            self._members_cache[conv_id] = members
        return members

    def _allow_send(self):
        limit, window = settings.CHAT_RATE_LIMIT
        now = time.monotonic()
        self._bucket = [t for t in self._bucket if now - t < window]
        if len(self._bucket) >= limit:
            return False
        self._bucket.append(now)
        return True

    async def _broadcast_presence(self, online):
        contacts = await database_sync_to_async(services.contact_ids)(self.user.id)
        payload = {"type": "presence", "user": self.user.id, "online": online}
        if not online:
            payload["last_seen"] = timezone.now().isoformat()
        event = {"type": "chat.event", "payload": payload}
        for uid in contacts:
            await self.channel_layer.group_send(user_group(uid), event)
