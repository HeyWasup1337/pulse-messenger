from django.contrib.auth import get_user_model
from django.test import TestCase

from chat import services
from chat.models import Conversation, Message

User = get_user_model()


class ApiTests(TestCase):
    def setUp(self):
        self.a = User.objects.create_user("alice", password="pass12345", first_name="Alice")
        self.b = User.objects.create_user("bob", password="pass12345", first_name="Bob")
        self.c = User.objects.create_user("carol", password="pass12345")
        self.client.force_login(self.a)

    def test_requires_auth(self):
        self.client.logout()
        self.assertEqual(self.client.get("/api/conversations").status_code, 401)
        # Anonymous visitors get the public landing page instead of the app.
        r = self.client.get("/")
        self.assertEqual(r.status_code, 200)
        self.assertNotContains(r, 'id="app"')

    def test_search_excludes_self(self):
        r = self.client.get("/api/users?q=a").json()["users"]
        names = {u["username"] for u in r}
        self.assertIn("carol", names)
        self.assertNotIn("alice", names)

    def test_direct_is_unique_per_pair(self):
        r1 = self.client.post("/api/conversations/direct", {"user_id": self.b.id}, content_type="application/json").json()
        r2 = self.client.post("/api/conversations/direct", {"user_id": self.b.id}, content_type="application/json").json()
        self.assertEqual(r1["id"], r2["id"])
        self.assertEqual(r1["peer"]["username"], "bob")
        self.assertEqual(Conversation.objects.count(), 1)

    def test_cannot_message_self(self):
        r = self.client.post("/api/conversations/direct", {"user_id": self.a.id}, content_type="application/json")
        self.assertEqual(r.status_code, 400)

    def test_unread_and_pagination(self):
        conv, _ = services.get_or_create_direct(self.a, self.b.id)
        import uuid
        for i in range(55):
            services.send_message(self.b.id, conv.id, f"m{i}", uuid.uuid4())
        lst = self.client.get("/api/conversations").json()["conversations"]
        self.assertEqual(lst[0]["unread"], 55)
        self.assertEqual(lst[0]["last_message"]["body"], "m54")

        page = self.client.get(f"/api/conversations/{conv.id}/messages").json()
        self.assertTrue(page["has_more"])
        self.assertEqual(len(page["messages"]), 40)
        self.assertEqual(page["messages"][-1]["body"], "m54")
        older = self.client.get(f"/api/conversations/{conv.id}/messages?before={page['messages'][0]['id']}").json()
        self.assertFalse(older["has_more"])
        self.assertEqual(older["messages"][0]["body"], "m0")

        newest = page["messages"][-1]["id"]
        services.mark_read(self.a.id, conv.id, newest)
        lst = self.client.get("/api/conversations").json()["conversations"]
        self.assertEqual(lst[0]["unread"], 0)

    def test_outsider_cannot_read(self):
        conv, _ = services.get_or_create_direct(self.b, self.c.id)
        self.assertEqual(self.client.get(f"/api/conversations/{conv.id}/messages").status_code, 404)
        self.assertEqual(self.client.get(f"/api/conversations/{conv.id}").status_code, 404)

    def test_send_is_idempotent(self):
        import uuid
        conv, _ = services.get_or_create_direct(self.a, self.b.id)
        cid = uuid.uuid4()
        m1, _, created1 = services.send_message(self.a.id, conv.id, "hi", cid)
        m2, _, created2 = services.send_message(self.a.id, conv.id, "hi", cid)
        self.assertTrue(created1)
        self.assertFalse(created2)
        self.assertEqual(m1["id"], m2["id"])
        self.assertEqual(Message.objects.count(), 1)

    def test_query_count_is_constant(self):
        import uuid
        for u in range(5):
            other = User.objects.create_user(f"u{u}", password="x")
            conv, _ = services.get_or_create_direct(self.a, other.id)
            services.send_message(other.id, conv.id, "hey", uuid.uuid4())
        with self.assertNumQueries(4):  # session + user + conversations + members
            self.client.get("/api/conversations")
