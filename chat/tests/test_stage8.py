import json
import shutil
import tempfile
import uuid
from datetime import timedelta
from io import StringIO

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import call_command
from django.test import TestCase, override_settings
from django.utils import timezone

from chat import services
from chat.models import Attachment, Message

from .test_stage7 import CIPHER, JWK_A, JWK_B

User = get_user_model()
MEDIA = tempfile.mkdtemp()


@override_settings(MEDIA_ROOT=MEDIA)
class EncryptedFilesAndTimersTests(TestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(MEDIA, ignore_errors=True)

    def setUp(self):
        self.a = User.objects.create_user("alice", password="x")
        self.b = User.objects.create_user("bob", password="x")
        services.register_device_key(self.a, "alice-device-00001", JWK_A)
        services.register_device_key(self.b, "bob-device-0000001", JWK_B)
        self.secret, _, _ = services.create_secret(self.a, "alice-device-00001", self.b.id)
        self.client.force_login(self.a)

    def upload(self, conv_id, data, name="photo.png", content=b"\x89PNG fake"):
        return self.client.post(f"/api/conversations/{conv_id}/upload", {
            "file": SimpleUploadedFile(name, content, content_type="image/png"), "client_id": str(uuid.uuid4()), **data})

    def test_secret_chat_takes_only_encrypted_blobs(self):
        self.assertEqual(self.upload(self.secret.id, {"body": ""}).json()["error"], "e2e_required")
        self.assertEqual(self.upload(self.secret.id, {"body": "", "encrypted": "1"}).json()["error"], "empty")
        r = self.upload(self.secret.id, {"body": CIPHER, "encrypted": "1"}, content=b"\x00ciphertext\xff" * 50)
        self.assertEqual(r.status_code, 200, r.content)
        m = r.json()["message"]
        self.assertTrue(m["encrypted"])
        self.assertEqual(m["kind"], "file")
        # nothing about the original file leaks into the stored metadata
        self.assertEqual((m["attachment"]["name"], m["attachment"]["mime"]), ("encrypted.bin", "application/octet-stream"))
        self.assertIsNone(m["attachment"]["preview_url"])
        # and the bob side can download the blob
        self.client.force_login(self.b)
        self.assertEqual(b"".join(self.client.get(m["attachment"]["url"]).streaming_content), b"\x00ciphertext\xff" * 50)

    def test_disappearing_messages_in_any_chat_remove_files(self):
        direct, _ = services.get_or_create_direct(self.a, self.b.id)
        r = self.client.post(f"/api/conversations/{direct.id}/ttl", json.dumps({"ttl": 3600}), content_type="application/json")
        self.assertEqual(r.json()["ttl"], 3600)
        m = self.upload(direct.id, {"body": "фото"}, name="notes.txt", content=b"hello").json()["message"]
        self.assertIsNotNone(m["expires_at"])
        att = Attachment.objects.get(message_id=m["id"])
        path = att.file.path
        Message.objects.filter(pk=m["id"]).update(expires_at=timezone.now() - timedelta(seconds=1))
        out = StringIO()
        call_command("purge_expired", stdout=out)
        self.assertIn("purged 1", out.getvalue())
        self.assertFalse(Attachment.objects.filter(pk=att.pk).exists())
        import os
        self.assertFalse(os.path.exists(path))
        self.assertTrue(Message.objects.get(pk=m["id"]).deleted)
        # system messages and the chat list keep working
        self.assertEqual(self.client.get("/api/conversations").status_code, 200)
