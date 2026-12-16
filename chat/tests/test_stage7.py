import json
import uuid
from datetime import timedelta

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.utils import timezone

from chat import services
from chat.models import Conversation, Message

User = get_user_model()

JWK_A = {"kty": "EC", "crv": "P-256", "x": "A" * 43, "y": "B" * 43}
JWK_B = {"kty": "EC", "crv": "P-256", "x": "C" * 43, "y": "D" * 43}
CIPHER = "e1." + "i" * 16 + "." + "c" * 40


class ChannelTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user("owner", password="x", first_name="Olga")
        self.sub = User.objects.create_user("sub", password="x")
        self.sub2 = User.objects.create_user("sub2", password="x")
        self.client.force_login(self.owner)

    def post(self, url, data=None):
        return self.client.post(url, json.dumps(data or {}), content_type="application/json")

    def test_create_join_post_and_privacy(self):
        r = self.post("/api/conversations/channel", {"title": "Новости", "handle": "@Daily_News", "description": "Каждый день"})
        self.assertEqual(r.status_code, 200, r.content)
        ch = r.json()
        self.assertEqual((ch["kind"], ch["handle"], ch["my_role"], ch["subscribers"]), ("channel", "daily_news", "owner", 1))
        # taken / invalid handles
        self.assertEqual(self.post("/api/conversations/channel", {"title": "X", "handle": "daily_news"}).json()["error"], "handle_taken")
        self.assertEqual(self.post("/api/conversations/channel", {"title": "X", "handle": "1bad"}).json()["error"], "handle")

        self.client.force_login(self.sub)
        found = self.client.get("/api/users?q=новост").json()["channels"]
        self.assertEqual([c["handle"] for c in found], ["daily_news"])
        self.assertFalse(found[0]["joined"])
        self.assertEqual(self.client.get("/api/channels/daily_news").json()["subscribers"], 1)
        joined = self.post("/api/channels/daily_news/join").json()
        self.assertEqual((joined["my_role"], joined["subscribers"]), ("member", 2))
        self.post("/api/channels/daily_news/join")  # idempotent
        services.join_channel(self.sub2, "daily_news")

        # subscribers can't post, can react; the owner can post
        with self.assertRaises(services.ChatError) as e:
            services.send_message(self.sub.id, ch["id"], "hi", uuid.uuid4())
        self.assertEqual(e.exception.code, "read_only")
        msg, members, _ = services.send_message(self.owner.id, ch["id"], "Пост", uuid.uuid4())
        self.assertEqual(sorted(members), sorted([self.owner.id, self.sub.id, self.sub2.id]))
        services.react(self.sub.id, msg["id"], "🔥")

        # subscribers don't see each other; they see admins
        conv = self.client.get(f"/api/conversations/{ch['id']}").json()
        self.assertEqual(sorted(m["id"] for m in conv["members"]), sorted([self.owner.id, self.sub.id]))
        self.assertEqual(conv["subscribers"], 3)

        # owner promotes an admin, who can then post and rename
        self.client.force_login(self.owner)
        self.post(f"/api/conversations/{ch['id']}/admins", {"user_ids": [self.sub2.id]})
        services.send_message(self.sub2.id, ch["id"], "От админа", uuid.uuid4())
        with self.assertRaises(services.ChatError):
            services.rename_group(self.sub, ch["id"], "Взлом")
        services.rename_group(self.sub2, ch["id"], "Новости дня")

        # leaving a channel posts no system message; the owner leaving hands it to an admin
        before = Message.objects.filter(conversation_id=ch["id"]).count()
        services.leave_group(self.sub, ch["id"])
        services.leave_group(self.owner, ch["id"])
        self.assertEqual(Message.objects.filter(conversation_id=ch["id"]).count(), before)
        self.assertEqual(services.Membership.objects.get(conversation_id=ch["id"], user=self.sub2).role, "owner")


class SecretChatTests(TestCase):
    def setUp(self):
        self.a = User.objects.create_user("alice", password="x")
        self.b = User.objects.create_user("bob", password="x")

    def post(self, url, data=None):
        return self.client.post(url, json.dumps(data or {}), content_type="application/json")

    def test_keys_creation_and_ciphertext_only(self):
        self.client.force_login(self.b)
        self.assertEqual(self.post("/api/keys", {"kid": "bob-device-0000001", "jwk": JWK_B}).status_code, 200)
        self.client.force_login(self.a)
        self.assertEqual(self.post("/api/keys", {"kid": "x", "jwk": JWK_A}).status_code, 400)
        self.assertEqual(self.post("/api/keys", {"kid": "alice-device-00001", "jwk": {**JWK_A, "d": "secret"}}).status_code, 200)
        # private parts are never stored
        self.assertNotIn("d", services.DeviceKey.objects.get(kid="alice-device-00001").jwk)
        # someone else can't hijack a kid
        self.client.force_login(self.b)
        self.assertEqual(self.post("/api/keys", {"kid": "alice-device-00001", "jwk": JWK_B}).status_code, 400)

        self.client.force_login(self.a)
        r = self.post("/api/conversations/secret", {"user_id": self.b.id, "kid": "alice-device-00001"})
        self.assertEqual(r.status_code, 200, r.content)
        conv = r.json()
        self.assertEqual(conv["kind"], "secret")
        self.assertEqual(conv["peer"]["id"], self.b.id)
        self.assertEqual(conv["secret"]["keys"][str(self.b.id)]["kid"], "bob-device-0000001")

        with self.assertRaises(services.ChatError) as e:
            services.send_message(self.a.id, conv["id"], "plain text", uuid.uuid4())
        self.assertEqual(e.exception.code, "e2e_required")
        with self.assertRaises(services.ChatError):
            services.send_message(self.a.id, conv["id"], "not-a-cipher", uuid.uuid4(), encrypted=True)
        msg, _, _ = services.send_message(self.a.id, conv["id"], CIPHER, uuid.uuid4(), encrypted=True)
        self.assertTrue(msg["encrypted"])
        row = Message.objects.get(pk=msg["id"])
        self.assertEqual(row.search_text, "")
        self.assertEqual(row.preview(), "🔒 Зашифрованное сообщение")
        # ciphertext is never accepted outside secret chats, and can't be forwarded
        direct, _ = services.get_or_create_direct(self.a, self.b.id)
        with self.assertRaises(services.ChatError):
            services.send_message(self.a.id, direct.id, CIPHER, uuid.uuid4(), encrypted=True)
        with self.assertRaises(services.ChatError):
            services.forward(self.a, [msg["id"]], [direct.id])
        with self.assertRaises(services.ChatError):
            services.edit_message(self.a.id, msg["id"], "plain edit")
        services.edit_message(self.a.id, msg["id"], CIPHER.replace("c", "d"))

    def test_peer_without_key_and_disappearing_messages(self):
        services.register_device_key(self.a, "alice-device-00001", JWK_A)
        with self.assertRaises(services.ChatError) as e:
            services.create_secret(self.a, "alice-device-00001", self.b.id)
        self.assertEqual(e.exception.code, "peer_no_key")
        services.register_device_key(self.b, "bob-device-0000001", JWK_B)
        conv, _, _ = services.create_secret(self.a, "alice-device-00001", self.b.id)

        services.set_ttl(self.b, conv.id, 30)
        with self.assertRaises(services.ChatError):
            services.set_ttl(self.b, conv.id, 31)
        msg, _, _ = services.send_message(self.a.id, conv.id, CIPHER, uuid.uuid4(), encrypted=True)
        self.assertIsNotNone(msg["expires_at"])
        Message.objects.filter(pk=msg["id"]).update(expires_at=timezone.now() - timedelta(seconds=1))
        page = services.fetch_messages(self.b, conv.id)
        gone = next(m for m in page["messages"] if m["id"] == msg["id"])
        self.assertTrue(gone["deleted"])
        self.assertEqual(gone["body"], "")

        # closing a secret chat removes it for both sides
        services.leave_group(self.b, conv.id)
        self.assertFalse(Conversation.objects.filter(pk=conv.id).exists())
