import io
import shutil
import tempfile
import uuid

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings
from PIL import Image

from chat import services
from chat.models import Attachment, Conversation, Message

User = get_user_model()
TMP_MEDIA = tempfile.mkdtemp()


def post(client, url, data):
    return client.post(url, data, content_type="application/json")


@override_settings(MEDIA_ROOT=TMP_MEDIA)
class GroupsEditsUploadsTests(TestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(TMP_MEDIA, ignore_errors=True)

    def setUp(self):
        self.a = User.objects.create_user("alice", password="x", first_name="Alice")
        self.b = User.objects.create_user("bob", password="x", first_name="Bob")
        self.c = User.objects.create_user("carol", password="x", first_name="Carol")
        self.client.force_login(self.a)

    def make_group(self):
        r = post(self.client, "/api/conversations/group", {"title": "Team", "user_ids": [self.b.id]})
        self.assertEqual(r.status_code, 200, r.content)
        return r.json()

    def test_group_lifecycle(self):
        g = self.make_group()
        self.assertEqual(g["kind"], "group")
        self.assertEqual(len(g["members"]), 2)
        self.assertEqual(g["last_message"]["kind"], "system")

        g = post(self.client, f"/api/conversations/{g['id']}/members", {"user_ids": [self.c.id]}).json()
        self.assertEqual(len(g["members"]), 3)
        g = post(self.client, f"/api/conversations/{g['id']}/rename", {"title": "Core team"}).json()
        self.assertEqual(g["title"], "Core team")

        # owner leaves: ownership passes on, alice loses access
        self.assertEqual(post(self.client, f"/api/conversations/{g['id']}/leave", {}).status_code, 200)
        self.assertEqual(self.client.get(f"/api/conversations/{g['id']}").status_code, 404)
        roles = dict(Conversation.objects.get(pk=g["id"]).memberships.values_list("user__username", "role"))
        self.assertEqual(roles["bob"], "owner")

    def test_group_validation(self):
        self.assertEqual(post(self.client, "/api/conversations/group", {"title": "", "user_ids": [self.b.id]}).status_code, 400)
        self.assertEqual(post(self.client, "/api/conversations/group", {"title": "X", "user_ids": []}).status_code, 400)

    def test_outsider_cannot_manage_group(self):
        g = self.make_group()
        self.client.force_login(self.c)
        self.assertEqual(post(self.client, f"/api/conversations/{g['id']}/members", {"user_ids": [self.c.id]}).status_code, 404)

    def test_reply_edit_delete(self):
        conv, _ = services.get_or_create_direct(self.a, self.b.id)
        first, _, _ = services.send_message(self.b.id, conv.id, "question?", uuid.uuid4())
        reply, _, _ = services.send_message(self.a.id, conv.id, "answer", uuid.uuid4(), reply_to=first["id"])
        self.assertEqual(reply["reply_to"]["body"], "question?")

        edited, _ = services.edit_message(self.a.id, reply["id"], "better answer")
        self.assertEqual(edited["body"], "better answer")
        self.assertIsNotNone(edited["edited_at"])
        with self.assertRaises(services.ChatError):
            services.edit_message(self.b.id, reply["id"], "hijack")

        deleted, _ = services.delete_message(self.b.id, first["id"])
        self.assertTrue(deleted["deleted"])
        self.assertEqual(deleted["body"], "")
        page = self.client.get(f"/api/conversations/{conv.id}/messages").json()["messages"]
        self.assertEqual((page[1]["reply_to"]["deleted"], page[1]["reply_to"]["body"]), (True, ""))

    def image_file(self, size=(2000, 1000)):
        buf = io.BytesIO()
        Image.new("RGB", size, (90, 100, 240)).save(buf, "JPEG")
        return SimpleUploadedFile("photo.jpg", buf.getvalue(), content_type="image/jpeg")

    def test_image_upload_and_protected_media(self):
        conv, _ = services.get_or_create_direct(self.a, self.b.id)
        cid = str(uuid.uuid4())
        r = self.client.post(f"/api/conversations/{conv.id}/upload", {"file": self.image_file(), "client_id": cid, "body": "look"})
        self.assertEqual(r.status_code, 200, r.content)
        msg = r.json()["message"]
        self.assertEqual(msg["kind"], "image")
        att = msg["attachment"]
        self.assertEqual((att["width"], att["height"]), (2000, 1000))
        self.assertIsNotNone(att["preview_url"])

        # repeated upload with the same client_id doesn't create a second message
        self.client.post(f"/api/conversations/{conv.id}/upload", {"file": self.image_file(), "client_id": cid})
        self.assertEqual(Message.objects.count(), 1)

        prev = self.client.get(att["preview_url"])
        self.assertEqual(prev.status_code, 200)
        self.assertEqual(prev["Content-Type"], "image/webp")
        with Image.open(io.BytesIO(b"".join(prev.streaming_content))) as im:
            self.assertEqual(max(im.size), 1280)

        self.client.force_login(self.c)
        self.assertEqual(self.client.get(att["url"]).status_code, 404)

        # deleting removes the file
        path = Attachment.objects.get().file.path
        services.delete_message(self.a.id, msg["id"])
        self.assertFalse(Attachment.objects.exists())
        import os
        self.assertFalse(os.path.exists(path))

    def test_file_and_voice_upload(self):
        conv, _ = services.get_or_create_direct(self.a, self.b.id)
        fake_img = SimpleUploadedFile("evil.png", b"<script>alert(1)</script>", content_type="image/png")
        r = self.client.post(f"/api/conversations/{conv.id}/upload", {"file": fake_img, "client_id": str(uuid.uuid4())})
        self.assertEqual(r.json()["message"]["kind"], "file")
        dl = self.client.get(r.json()["message"]["attachment"]["url"])
        self.assertIn("attachment", dl["Content-Disposition"])

        voice = SimpleUploadedFile("voice.webm", b"\x1a\x45\xdf\xa3fake", content_type="audio/webm;codecs=opus")
        r = self.client.post(
            f"/api/conversations/{conv.id}/upload",
            {"file": voice, "client_id": str(uuid.uuid4()), "kind": "voice", "duration": "3.4", "waveform": "[1, 5, 40, -2]"},
        )
        m = r.json()["message"]
        self.assertEqual(m["kind"], "voice")
        self.assertEqual(m["attachment"]["waveform"], [1, 5, 31, 0])
        self.assertEqual(m["attachment"]["mime"], "audio/webm")

    @override_settings(CHAT_UPLOAD_MAX_BYTES=10)
    def test_upload_size_limit(self):
        conv, _ = services.get_or_create_direct(self.a, self.b.id)
        r = self.client.post(f"/api/conversations/{conv.id}/upload", {"file": self.image_file(), "client_id": str(uuid.uuid4())})
        self.assertEqual(r.status_code, 400)
