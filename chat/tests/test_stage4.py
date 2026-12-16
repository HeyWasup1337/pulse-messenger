import io
import shutil
import tempfile
import uuid
from unittest import mock

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings
from PIL import Image

from chat import push, services
from chat.models import PushSubscription
from config.settings import _database_from_url

User = get_user_model()
TMP = tempfile.mkdtemp()


@override_settings(MEDIA_ROOT=TMP, VAPID_PRIVATE_KEY_FILE=f"{TMP}/vapid.pem")
class ProfilePushPwaTests(TestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(TMP, ignore_errors=True)

    def setUp(self):
        push._keys.cache_clear()
        self.a = User.objects.create_user("alice", password="x", first_name="Alice")
        self.b = User.objects.create_user("bob", password="x")
        self.client.force_login(self.a)

    def test_rename(self):
        r = self.client.post("/api/me", {"name": "  Alice   Cooper "}, content_type="application/json")
        self.assertEqual(r.json()["name"], "Alice Cooper")
        self.assertEqual(self.client.post("/api/me", {"name": ""}, content_type="application/json").status_code, 400)

    def test_avatar_is_square_and_visible_to_users(self):
        buf = io.BytesIO()
        Image.new("RGB", (900, 500), "orange").save(buf, "PNG")
        r = self.client.post("/api/me/avatar", {"file": SimpleUploadedFile("me.png", buf.getvalue(), "image/png")})
        self.assertEqual(r.status_code, 200, r.content)
        url = r.json()["avatar"]
        self.assertTrue(url.endswith("?v=1"))

        self.client.force_login(self.b)
        img = self.client.get(url)
        self.assertEqual(img.status_code, 200)
        with Image.open(io.BytesIO(b"".join(img.streaming_content))) as im:
            self.assertEqual(im.size, (256, 256))
        # shows up in search results and messages
        users = self.client.get("/api/users?q=ali").json()["users"]
        self.assertEqual(users[0]["avatar"], url)

        self.client.logout()
        self.assertEqual(self.client.get(url).status_code, 404)

    def test_avatar_rejects_non_images(self):
        r = self.client.post("/api/me/avatar", {"file": SimpleUploadedFile("x.png", b"nope", "image/png")})
        self.assertEqual(r.status_code, 400)

    def test_push_subscription_flow(self):
        key = self.client.get("/api/push/key").json()["key"]
        self.assertEqual(len(key), 87)  # 65-byte uncompressed P-256 point, base64url
        sub = {"endpoint": "https://push.example.com/abc", "keys": {"p256dh": "k", "auth": "a"}}
        self.client.post("/api/push/subscribe", sub, content_type="application/json")
        self.client.post("/api/push/subscribe", sub, content_type="application/json")
        self.assertEqual(PushSubscription.objects.count(), 1)
        bad = {"endpoint": "http://insecure", "keys": {}}
        self.assertEqual(self.client.post("/api/push/subscribe", bad, content_type="application/json").status_code, 400)
        self.client.post("/api/push/unsubscribe", {"endpoint": sub["endpoint"]}, content_type="application/json")
        self.assertFalse(PushSubscription.objects.exists())

    def test_push_goes_only_to_offline_members(self):
        PushSubscription.objects.create(user=self.b, endpoint="https://push.example.com/b", p256dh="k", auth="a")
        conv, _ = services.get_or_create_direct(self.a, self.b.id)
        msg, members, _ = services.send_message(self.a.id, conv.id, "hi", uuid.uuid4())
        with mock.patch.object(push._pool, "submit") as submit:
            services.presence_connect(self.b.id)
            push.notify_offline(msg, members)
            submit.assert_not_called()
            services.presence_disconnect(self.b.id)
            push.notify_offline(msg, members)
            submit.assert_called_once()
            payload = submit.call_args.args[3]
            self.assertEqual(payload["title"], "Alice")
            self.assertEqual(payload["body"], "hi")
            self.assertEqual(payload["url"], f"/#/c/{conv.id}")

    def test_pwa_endpoints(self):
        m = self.client.get("/manifest.webmanifest").json()
        self.assertEqual(m["display"], "standalone")
        sw = self.client.get("/sw.js")
        self.assertEqual(sw["Service-Worker-Allowed"], "/")
        self.assertIn(b"addEventListener", b"".join(sw.streaming_content))
        self.assertEqual(self.client.get("/offline/").status_code, 200)

    def test_database_url(self):
        db = _database_from_url("postgres://pulse:s%40cret@db:5432/pulse")
        self.assertEqual((db["USER"], db["PASSWORD"], db["HOST"], db["PORT"], db["NAME"]), ("pulse", "s@cret", "db", "5432", "pulse"))
