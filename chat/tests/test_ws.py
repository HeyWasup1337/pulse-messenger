import uuid

from channels.db import database_sync_to_async
from channels.layers import channel_layers
from channels.routing import URLRouter
from channels.testing import WebsocketCommunicator
from django.contrib.auth import get_user_model
from django.contrib.auth.models import AnonymousUser
from django.test import TransactionTestCase

from chat import services
from chat.routing import websocket_urlpatterns

User = get_user_model()


def app_for(user):
    inner = URLRouter(websocket_urlpatterns)

    async def app(scope, receive, send):
        scope = dict(scope, user=user)
        return await inner(scope, receive, send)

    return app


async def connect(user, url="/ws/"):
    comm = WebsocketCommunicator(app_for(user), url)
    connected, _ = await comm.connect()
    assert connected
    hello = await comm.receive_json_from()
    assert hello["type"] == "hello"
    return comm


class WebSocketTests(TransactionTestCase):
    def setUp(self):
        # A Redis channel layer binds to the event loop it was first used on; each async test has its own.
        channel_layers.backends.clear()
        self.a = User.objects.create_user("alice", password="x")
        self.b = User.objects.create_user("bob", password="x")
        self.conv, _ = services.get_or_create_direct(self.a, self.b.id)

    async def test_anonymous_rejected(self):
        comm = WebsocketCommunicator(app_for(AnonymousUser()), "/ws/")
        connected, code = await comm.connect()
        self.assertFalse(connected)

    async def test_message_typing_read_presence(self):
        ca = await connect(self.a)
        cb = await connect(self.b)
        presence = await ca.receive_json_from()
        self.assertEqual(presence, {"type": "presence", "user": self.b.id, "online": True})

        cid = str(uuid.uuid4())
        await ca.send_json_to({"type": "message.send", "conversation": self.conv.id, "client_id": cid, "body": " hi "})
        got_a = await ca.receive_json_from()
        got_b = await cb.receive_json_from()
        self.assertEqual(got_a["message"]["client_id"], cid)
        self.assertEqual(got_b["message"]["body"], "hi")

        # resend after "reconnect" is acknowledged but not duplicated
        await ca.send_json_to({"type": "message.send", "conversation": self.conv.id, "client_id": cid, "body": "hi"})
        again = await ca.receive_json_from()
        self.assertEqual(again["message"]["id"], got_a["message"]["id"])
        self.assertTrue(await cb.receive_nothing(0.1))

        await cb.send_json_to({"type": "typing", "conversation": self.conv.id})
        self.assertEqual((await ca.receive_json_from())["type"], "typing")

        await cb.send_json_to({"type": "read", "conversation": self.conv.id, "message_id": got_b["message"]["id"]})
        read_a = await ca.receive_json_from()
        self.assertEqual(read_a["type"], "read")
        self.assertEqual(read_a["user"], self.b.id)

        await cb.disconnect()
        gone = await ca.receive_json_from()
        self.assertEqual((gone["type"], gone["user"], gone["online"]), ("presence", self.b.id, False))
        self.assertIn("last_seen", gone)
        await ca.disconnect()

    async def test_outsider_cannot_post(self):
        eve = await database_sync_to_async(User.objects.create_user)("eve", password="x")
        ce = await connect(eve)
        await ce.send_json_to({"type": "message.send", "conversation": self.conv.id, "client_id": str(uuid.uuid4()), "body": "x"})
        err = await ce.receive_json_from()
        self.assertEqual(err["type"], "error")
        self.assertEqual(err["code"], "not_found")
        await ce.disconnect()

    async def test_rate_limit(self):
        ca = await connect(self.a)
        codes = []
        for _ in range(20):
            await ca.send_json_to({"type": "message.send", "conversation": self.conv.id, "client_id": str(uuid.uuid4()), "body": "x"})
        for _ in range(20):
            ev = await ca.receive_json_from()
            codes.append(ev.get("code") if ev["type"] == "error" else "ok")
        self.assertEqual(codes.count("ok"), 15)
        self.assertEqual(codes.count("rate_limited"), 5)
        await ca.disconnect()


    async def test_reactions(self):
        ca = await connect(self.a)
        cb = await connect(self.b)
        await ca.receive_json_from()  # bob online
        msg, _, _ = await database_sync_to_async(services.send_message)(self.b.id, self.conv.id, "hi", uuid.uuid4())
        await ca.send_json_to({"type": "react", "id": msg["id"], "emoji": "🔥"})
        ev = await cb.receive_json_from()
        self.assertEqual(ev, {"type": "message.reactions", "id": msg["id"], "conversation": self.conv.id, "reactions": {"🔥": [self.a.id]}})
        await ca.receive_json_from()
        await ca.send_json_to({"type": "react", "id": msg["id"], "emoji": "👍"})  # replaces
        self.assertEqual((await cb.receive_json_from())["reactions"], {"👍": [self.a.id]})
        await ca.receive_json_from()
        await ca.send_json_to({"type": "react", "id": msg["id"], "emoji": "👍"})  # toggles off
        self.assertEqual((await cb.receive_json_from())["reactions"], {})
        await ca.receive_json_from()
        await ca.send_json_to({"type": "react", "id": msg["id"], "emoji": "abc"})
        self.assertEqual((await ca.receive_json_from())["code"], "bad_emoji")
        await ca.disconnect()
        await cb.disconnect()
