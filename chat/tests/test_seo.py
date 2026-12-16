import json
import re

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings

User = get_user_model()


class SeoTests(TestCase):
    def test_landing_is_indexable(self):
        r = self.client.get("/")
        self.assertEqual(r.status_code, 200)
        html = r.content.decode()
        self.assertIn('<meta name="robots" content="index, follow">', html)
        self.assertIn('<link rel="canonical" href="http://testserver/">', html)
        self.assertIn('property="og:image" content="http://testserver/static/chat/site/og.png"', html)
        self.assertEqual(html.count("<h1"), 1)
        self.assertNotIn("X-Robots-Tag", r.headers)
        data = json.loads(re.search(r'<script type="application/ld\+json">(.*?)</script>', html, re.S).group(1))
        self.assertEqual({n["@type"] for n in data["@graph"]}, {"WebSite", "WebApplication", "FAQPage"})

    def test_private_pages_are_noindex(self):
        user = User.objects.create_user("alice", password="pw-123456")
        self.client.force_login(user)
        r = self.client.get("/")
        self.assertContains(r, 'id="app"')
        self.assertContains(r, '<meta name="robots" content="noindex, nofollow">')
        self.assertEqual(r.headers["X-Robots-Tag"], "noindex, nofollow")
        self.assertEqual(self.client.get("/api/conversations").headers["X-Robots-Tag"], "noindex, nofollow")
        self.client.logout()
        self.assertContains(self.client.get("/login/"), '<meta name="robots" content="noindex, follow">')
        self.assertContains(self.client.get("/signup/"), '<meta name="robots" content="index, follow">')

    @override_settings(SITE_URL="https://pulse.example.com", GOOGLE_SITE_VERIFICATION="abc123")
    def test_robots_sitemap_and_site_url(self):
        robots = self.client.get("/robots.txt").content.decode()
        self.assertIn("Disallow: /api/", robots)
        self.assertIn("Sitemap: https://pulse.example.com/sitemap.xml", robots)
        sitemap = self.client.get("/sitemap.xml")
        self.assertEqual(sitemap["Content-Type"], "application/xml; charset=utf-8")
        self.assertIn("<loc>https://pulse.example.com/</loc>", sitemap.content.decode())
        self.assertIn("<loc>https://pulse.example.com/signup/</loc>", sitemap.content.decode())
        html = self.client.get("/").content.decode()
        self.assertIn('<link rel="canonical" href="https://pulse.example.com/">', html)
        self.assertIn('<meta name="google-site-verification" content="abc123">', html)
