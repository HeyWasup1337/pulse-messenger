"""English and Russian interface: how the language is chosen and that nothing is left untranslated."""
import json
import re
import uuid
from pathlib import Path
from unittest import mock

from django.contrib.auth import get_user_model
from django.test import TestCase, TransactionTestCase
from django.utils import translation

from chat import push, services
from chat.models import Message, PushSubscription
from chat.stickers import pack

from .test_ws import connect

User = get_user_model()
CHAT = Path(__file__).resolve().parent.parent
CYRILLIC = re.compile("[А-Яа-яЁё]")


class ChoosingTests(TestCase):
    def lang(self, url="/", **headers):
        html = self.client.get(url, **headers).content.decode()
        return re.search(r'<html lang="(\w+)"', html)[1]

    def test_browser_language_then_cookie_then_url(self):
        self.assertEqual(self.lang(), "en")
        self.assertEqual(self.lang(HTTP_ACCEPT_LANGUAGE="de"), "en")
        self.assertEqual(self.lang(HTTP_ACCEPT_LANGUAGE="ru-RU,ru;q=0.9,en;q=0.8"), "ru")
        self.assertEqual(self.lang("/?lang=ru"), "ru")
        self.assertEqual(self.lang("/login/"), "ru")  # remembered
        self.assertEqual(self.lang("/?lang=xx"), "ru")  # unknown codes are ignored
        self.assertEqual(self.lang("/?lang=en", HTTP_ACCEPT_LANGUAGE="ru"), "en")

    def test_search_engines_get_one_address_per_language(self):
        html = self.client.get("/?lang=ru").content.decode()
        self.assertIn('<link rel="canonical" href="http://testserver/?lang=ru">', html)
        self.assertIn('<link rel="alternate" hreflang="en" href="http://testserver/">', html)
        self.assertIn("<loc>http://testserver/?lang=ru</loc>", self.client.get("/sitemap.xml").content.decode())

    def test_english_pages_have_no_russian_left(self):
        self.client.force_login(User.objects.create_user("alice", password="x"))
        pages = [self.client.get(u).content.decode() for u in ("/", "/offline/")]
        self.client.logout()
        pages += [self.client.get(u).content.decode() for u in ("/", "/login/", "/signup/")]
        for html in pages:
            self.assertIsNone(CYRILLIC.search(html.replace("Русский", "")))

    def test_api_errors_follow_the_language(self):
        self.client.force_login(User.objects.create_user("alice", password="x"))
        post = lambda **h: self.client.post(
            "/api/conversations/group", "{}", content_type="application/json", **h).json()["message"]
        self.assertEqual(post(), "Enter a group name")
        self.assertEqual(post(HTTP_ACCEPT_LANGUAGE="ru"), "Введите название группы")


class EventTests(TestCase):
    def test_system_lines_carry_facts(self):
        a = User.objects.create_user("alice", password="x")
        b = User.objects.create_user("bob", password="x")
        conv, msg, _members = services.create_group(a, "Trip {2}", [b.id])
        self.assertEqual(msg["event"], {"code": "group_created", "by": "alice", "title": "Trip {2}"})
        self.assertEqual(msg["body"], "alice created the group “Trip {2}”")
        photo = services.send_message(a.id, conv.id, "love", uuid.uuid4(), kind=Message.STICKER)[0]
        _conv, msg, _members = services.pin_message(a, conv.id, photo["id"])
        self.assertEqual(msg["event"]["text"], "")  # a sticker's body is only its file name
        _conv, msg, _members = services.set_ttl(a, conv.id, 300)
        self.assertEqual(msg["event"]["ttl"], 300)

    def test_each_device_gets_pushes_in_its_language(self):
        a = User.objects.create_user("alice", password="x")
        b = User.objects.create_user("bob", password="x")
        for code in ("en", "ru"):
            with translation.override(code):
                push.subscribe(b, {"endpoint": f"https://push.example/{code}", "keys": {"p256dh": "k", "auth": "a"}})
        self.assertEqual(set(PushSubscription.objects.values_list("language", flat=True)), {"en", "ru"})
        conv, _created = services.get_or_create_direct(a, b.id)
        msg, members, _created = services.send_message(a.id, conv.id, "love", uuid.uuid4(), kind=Message.STICKER)
        with mock.patch.object(push._pool, "submit") as submit:
            push.notify_offline(msg, members)
        self.assertEqual({c.args[3]["body"] for c in submit.call_args_list}, {"Sticker", "Стикер"})


class SocketTests(TransactionTestCase):
    async def test_socket_errors_follow_the_language(self):
        user = await User.objects.acreate(username="alice")
        for code, text in (("en", "Chat not found"), ("ru", "Чат не найден")):
            ws = await connect(user, f"/ws/?lang={code}")
            await ws.send_json_to({"type": "message.send", "conversation": 999, "client_id": str(uuid.uuid4()), "body": "hi"})
            error = await ws.receive_json_from()
            while error["type"] != "error":
                error = await ws.receive_json_from()
            self.assertEqual(error["message"], text)
            await ws.disconnect()


class CompletenessTests(TestCase):
    def test_every_client_text_is_in_the_russian_dictionary(self):
        js = CHAT / "static" / "chat"
        known = set(re.findall(r'^  ("(?:[^"\\]|\\.)*"):', (js / "ru.js").read_text(), re.M))
        used = {json.dumps(s["label"], ensure_ascii=False) for s in pack()["stickers"]} | {json.dumps(pack()["title"])}
        for f in js.glob("*.js"):
            code = f.read_text()
            used |= set(re.findall(r'\btr\(("[^"]*")', code))
            used |= set(re.findall(r'\btrn\([^"]*"[^"]*", ("[^"]*")\)', code))
            if f.name not in ("ru.js", "i18n.js", "sw.js"):
                self.assertIsNone(CYRILLIC.search(code), f.name)
        self.assertEqual(used - known, set())

    def test_every_server_text_is_translated_and_compiled(self):
        po = (CHAT / "locale" / "ru" / "LC_MESSAGES" / "django.po").read_text()
        with translation.override("ru"):
            for block in po.split("\n\n")[1:]:
                msgid, msgstr = ("".join(json.loads(part) for part in re.findall(r'^(?:\w+ )?(".*")$', half, re.M))
                                 for half in re.split(r"(?=^msgstr )", block, maxsplit=1, flags=re.M))
                self.assertTrue(msgstr, msgid)
                self.assertEqual(translation.gettext(msgid), msgstr)
