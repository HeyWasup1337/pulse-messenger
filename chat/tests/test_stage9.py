import io
import json
import shutil
import tempfile
import uuid
from unittest import mock

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from PIL import Image

from chat import gifs, services
from chat.models import Message

User = get_user_model()
MEDIA = tempfile.mkdtemp()


def animated_gif():
    frames = [Image.new("RGB", (40, 30), c) for c in ("red", "blue", "green")]
    buf = io.BytesIO()
    frames[0].save(buf, "GIF", save_all=True, append_images=frames[1:], duration=100, loop=0)
    return buf.getvalue()


@override_settings(MEDIA_ROOT=MEDIA)
class StickerGifTests(TestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(MEDIA, ignore_errors=True)

    def setUp(self):
        self.a = User.objects.create_user("alice", password="x")
        self.b = User.objects.create_user("bob", password="x")
        self.conv, _ = services.get_or_create_direct(self.a, self.b.id)
        self.client.force_login(self.a)

    def test_stickers(self):
        packs = self.client.get("/api/stickers").json()["packs"]
        self.assertEqual(len(packs[0]["stickers"]), 20)
        m, _, _ = services.send_message(self.a.id, self.conv.id, "love", uuid.uuid4(), kind=Message.STICKER)
        self.assertEqual((m["kind"], m["body"]), ("sticker", "love"))
        self.assertEqual(Message.objects.get(pk=m["id"]).preview(), "Стикер")
        with self.assertRaises(services.ChatError):
            services.send_message(self.a.id, self.conv.id, "../../etc/passwd", uuid.uuid4(), kind=Message.STICKER)
        with self.assertRaises(services.ChatError):
            services.edit_message(self.a.id, m["id"], "hi")
        services.delete_message(self.a.id, m["id"])  # deleting is fine

    @override_settings(TENOR_API_KEY="")
    def test_gifs_disabled(self):
        self.assertFalse(self.client.get("/api/stickers").json()["gifs"])
        self.assertEqual(self.client.get("/api/gifs?q=cat").json()["error"], "gifs_off")

    @override_settings(TENOR_API_KEY="test-key")
    def test_gif_search_and_send_keeps_animation(self):
        item = {"id": "123", "content_description": "cat", "media_formats": {
            "tinygif": {"url": "https://media.tenor.com/t.gif", "dims": [220, 160]},
            "gif": {"url": "https://media.tenor.com/full.gif", "dims": [498, 360]}}}
        with mock.patch.object(gifs, "_get", return_value={"results": [item]}) as get:
            r = self.client.get("/api/gifs?q=котик").json()["results"]
            self.assertEqual(r[0]["preview"], "https://media.tenor.com/t.gif")
            self.client.get("/api/gifs?q=котик")  # cached
            self.assertEqual(get.call_count, 1)
            with mock.patch.object(gifs, "_download", return_value=animated_gif()):
                resp = self.client.post(f"/api/conversations/{self.conv.id}/gif",
                                        json.dumps({"id": "123", "client_id": str(uuid.uuid4())}), content_type="application/json")
        msg = resp.json()["message"]
        self.assertEqual(msg["kind"], "image")
        self.assertIsNone(msg["attachment"]["preview_url"])  # served as the original animated GIF
        self.assertEqual(msg["attachment"]["mime"], "image/gif")

    @override_settings(TENOR_API_KEY="test-key")
    def test_gif_download_only_from_tenor(self):
        with self.assertRaises(services.ChatError):
            gifs._download("https://evil.example/x.gif")
