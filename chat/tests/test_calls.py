from channels.db import database_sync_to_async
from channels.layers import channel_layers
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.test import TransactionTestCase, override_settings

from chat import services
from chat.models import Message

from .test_ws import connect

User = get_user_model()


async def until(comm, kind, timeout=2):
    """Next event of a given type, skipping presence and other noise."""
    while True:
        ev = await comm.receive_json_from(timeout=timeout)
        if ev["type"] == kind:
            return ev


class CallTests(TransactionTestCase):
    def setUp(self):
        cache.clear()
        channel_layers.backends.clear()  # fresh layer per test (Redis binds to one event loop)
        self.a = User.objects.create_user("alice", password="x", first_name="Alice")
        self.b = User.objects.create_user("bob", password="x", first_name="Bob")
        self.c = User.objects.create_user("carol", password="x")
        self.conv, _ = services.get_or_create_direct(self.a, self.b.id)

    async def test_full_call_with_signaling_and_log(self):
        ca = await connect(self.a)
        cb1 = await connect(self.b)
        cb2 = await connect(self.b)  # second tab of the callee
        await ca.send_json_to({"type": "call.start", "conversation": self.conv.id, "video": True})
        ringing = await until(ca, "call.ringing")
        call_id = ringing["call"]["id"]
        self.assertTrue(ringing["call"]["video"])
        self.assertNotIn("caller_channel", ringing["call"])
        inc1 = await until(cb1, "call.incoming")
        await until(cb2, "call.incoming")
        self.assertEqual(inc1["call"]["peer_caller"]["name"], "Alice")

        await cb1.send_json_to({"type": "call.accept", "id": call_id})
        self.assertEqual((await until(ca, "call.accepted"))["call"]["state"], "active")
        await until(cb2, "call.answered")  # other tab stops ringing
        # a second answer is refused
        await cb2.send_json_to({"type": "call.accept", "id": call_id})
        self.assertEqual((await until(cb2, "error"))["code"], "call_gone")

        # SDP/ICE relayed only between the two sockets in the call
        await ca.send_json_to({"type": "call.signal", "id": call_id, "data": {"sdp": {"type": "offer", "sdp": "x"}}})
        sig = await until(cb1, "call.signal")
        self.assertEqual(sig["data"]["sdp"]["type"], "offer")
        self.assertTrue(await cb2.receive_nothing(0.2))
        await cb2.send_json_to({"type": "call.signal", "id": call_id, "data": {"candidate": "evil"}})
        self.assertTrue(await ca.receive_nothing(0.2))

        await cb1.send_json_to({"type": "call.end", "id": call_id})
        self.assertEqual((await until(ca, "call.ended"))["status"], "ended")
        log = (await until(ca, "message.new"))["message"]
        self.assertEqual(log["kind"], "call")
        self.assertEqual(log["call"]["status"], "ended")
        self.assertEqual(log["sender"], self.a.id)
        # ending twice is harmless
        await ca.send_json_to({"type": "call.end", "id": call_id})
        self.assertTrue(await ca.receive_nothing(0.2))
        for c in (ca, cb1, cb2):
            await c.disconnect()

    async def test_decline_busy_and_disconnect(self):
        conv_ac = await database_sync_to_async(services.get_or_create_direct)(self.a, self.c.id)
        conv_cb = await database_sync_to_async(services.get_or_create_direct)(self.c, self.b.id)
        ca = await connect(self.a)
        cb = await connect(self.b)
        cc = await connect(self.c)
        await ca.send_json_to({"type": "call.start", "conversation": self.conv.id})
        call_id = (await until(ca, "call.ringing"))["call"]["id"]
        await until(cb, "call.incoming")

        # Carol calls Bob while he is ringing: busy, logged right away
        await cc.send_json_to({"type": "call.start", "conversation": conv_cb[0].id})
        self.assertEqual((await until(cc, "call.ended"))["status"], "busy")
        # Alice can't start a second call
        await ca.send_json_to({"type": "call.start", "conversation": conv_ac[0].id})
        self.assertEqual((await until(ca, "error"))["code"], "busy_self")

        await cb.send_json_to({"type": "call.end", "id": call_id})
        self.assertEqual((await until(ca, "call.ended"))["status"], "declined")
        await until(cb, "call.ended")

        # a call drops when a participant's socket goes away
        await ca.send_json_to({"type": "call.start", "conversation": self.conv.id})
        call_id = (await until(ca, "call.ringing"))["call"]["id"]
        await cb.send_json_to({"type": "call.accept", "id": call_id})
        await until(ca, "call.accepted")
        await ca.disconnect()
        self.assertEqual((await until(cb, "call.ended"))["status"], "ended")
        statuses = await database_sync_to_async(lambda: list(
            Message.objects.filter(kind="call").order_by("id").values_list("call__status", flat=True)))()
        self.assertEqual(statuses, ["busy", "declined", "ended"])
        for c in (cb, cc):
            await c.disconnect()

    @override_settings(CALL_RING_TIMEOUT=0.3)
    async def test_unanswered_call_becomes_missed_and_rings_on_reconnect(self):
        ca = await connect(self.a)
        await ca.send_json_to({"type": "call.start", "conversation": self.conv.id})
        await until(ca, "call.ringing")
        cb = await connect(self.b)  # opens the app while it is still ringing
        await until(cb, "call.incoming")
        self.assertEqual((await until(cb, "call.ended"))["status"], "missed")
        msg = await database_sync_to_async(lambda: Message.objects.get(kind="call"))()
        self.assertEqual((msg.call["status"], msg.call["video"]), ("missed", False))
        for c in (ca, cb):
            await c.disconnect()

    async def test_group_calls_rejected(self):
        group = await database_sync_to_async(services.create_group)(self.a, "Team", [self.b.id, self.c.id])
        ca = await connect(self.a)
        gid = group[0].id
        await ca.send_json_to({"type": "call.start", "conversation": gid})
        self.assertEqual((await until(ca, "error"))["code"], "unsupported")
        await ca.disconnect()
