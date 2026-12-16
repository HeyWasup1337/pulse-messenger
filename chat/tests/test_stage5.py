import shutil
import tempfile
import uuid

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings

from chat import services
from chat.models import Attachment, Message

User = get_user_model()
TMP = tempfile.mkdtemp()


def post(client, url, data):
    return client.post(url, data, content_type="application/json")


@override_settings(MEDIA_ROOT=TMP)
class Stage5Tests(TestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(TMP, ignore_errors=True)

    def setUp(self):
        self.a = User.objects.create_user("alice", password="x", first_name="Alice")
        self.b = User.objects.create_user("bob", password="x", first_name="Bob")
        self.c = User.objects.create_user("carol", password="x")
        self.ab, _ = services.get_or_create_direct(self.a, self.b.id)
        self.client.force_login(self.a)

    def send(self, user, conv, text):
        return services.send_message(user.id, conv.id, text, uuid.uuid4())[0]

    def test_search_only_my_chats(self):
        self.send(self.a, self.ab, "Встреча в пятницу")
        bc, _ = services.get_or_create_direct(self.b, self.c.id)
        self.send(self.b, bc, "секретная пятница")
        found = self.client.get("/api/search?q=пятниц").json()["messages"]
        self.assertEqual([m["body"] for m in found], ["Встреча в пятницу"])
        self.assertEqual(self.client.get("/api/search?q=п").json()["messages"], [])
        # case-insensitive for Cyrillic too (SQLite LIKE alone only folds ASCII)
        self.assertEqual(len(self.client.get("/api/search?q=ВСТРЕЧА").json()["messages"]), 1)

    def test_around_window(self):
        ids = [self.send(self.b, self.ab, f"m{i}")["id"] for i in range(100)]
        page = self.client.get(f"/api/conversations/{self.ab.id}/messages?around={ids[50]}&limit=20").json()
        bodies = [m["body"] for m in page["messages"]]
        self.assertIn("m50", bodies)
        self.assertEqual(len(bodies), 20)
        self.assertTrue(page["has_more"] and page["has_newer"])

    def test_pin_and_unpin(self):
        m = self.send(self.b, self.ab, "адрес: ул. Ленина 1")
        conv = post(self.client, f"/api/conversations/{self.ab.id}/pin", {"message_id": m["id"]}).json()
        self.assertEqual(conv["pinned_message"]["body"], "адрес: ул. Ленина 1")
        conv = post(self.client, f"/api/conversations/{self.ab.id}/pin", {"message_id": None}).json()
        self.assertIsNone(conv["pinned_message"])
        self.assertEqual(Message.objects.filter(kind="system").count(), 2)

    def test_forward_copies_text_and_files(self):
        r = self.client.post(f"/api/conversations/{self.ab.id}/upload", {
            "file": SimpleUploadedFile("notes.txt", b"hello", "text/plain"), "client_id": str(uuid.uuid4()), "body": "файл"})
        src = r.json()["message"]
        ac, _ = services.get_or_create_direct(self.a, self.c.id)
        self.assertEqual(post(self.client, "/api/forward", {"message_ids": [src["id"]], "conversation_ids": [ac.id]}).json()["count"], 1)
        fwd = Message.objects.filter(conversation=ac).get()
        self.assertEqual(fwd.forwarded_from["name"], "Alice")
        self.assertEqual(Attachment.objects.count(), 2)
        # deleting the original keeps the copy's file
        services.delete_message(self.a.id, src["id"])
        self.assertTrue(fwd.attachment.file.storage.exists(fwd.attachment.file.name))
        # can't forward into someone else's chat
        bc, _ = services.get_or_create_direct(self.b, self.c.id)
        self.assertEqual(post(self.client, "/api/forward", {"message_ids": [fwd.id], "conversation_ids": [bc.id]}).status_code, 404)

    def test_prefs(self):
        conv = post(self.client, f"/api/conversations/{self.ab.id}/prefs", {"pinned": True, "muted": True}).json()
        self.assertTrue(conv["pinned"] and conv["muted"])
        conv = post(self.client, f"/api/conversations/{self.ab.id}/prefs", {"archived": True}).json()
        self.assertTrue(conv["archived"])
        self.assertFalse(conv["pinned"])  # archiving unpins
        # Bob's view is unaffected
        self.client.force_login(self.b)
        other = self.client.get(f"/api/conversations/{self.ab.id}").json()
        self.assertFalse(other["muted"] or other["archived"])

    def test_last_seen(self):
        services.touch_last_seen(self.b.id)
        peer = self.client.get(f"/api/conversations/{self.ab.id}").json()["peer"]
        self.assertIsNotNone(peer["last_seen"])
