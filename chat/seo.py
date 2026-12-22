"""Search-engine plumbing: canonical URLs, robots.txt, sitemap.xml and noindex for private pages.

Only the landing page and the sign-up page are meant to be found in search; chats, the API and
uploaded media are private and carry X-Robots-Tag: noindex.
"""
from django.conf import settings
from django.http import HttpResponse
from django.urls import reverse
from django.utils import timezone
from django.utils.translation import get_language

PUBLIC_PAGES = [("app", "weekly", "1.0"), ("signup", "monthly", "0.6")]
PRIVATE_PREFIXES = ("/api/", "/media/", "/ws/", "/offline/", "/logout/")


def site_url(request):
    return settings.SITE_URL or f"{request.scheme}://{request.get_host()}"


def language_url(request, code):
    """English lives at the bare address, other languages at ?lang=xx."""
    url = site_url(request) + request.path
    return url if code == settings.LANGUAGE_CODE else f"{url}?lang={code}"


def context(request):
    return {
        "site_url": site_url(request),
        "canonical_url": language_url(request, get_language()),
        # Search engines get one address per language, plus the bare one that picks it for the visitor.
        "language_urls": [(code, name, language_url(request, code)) for code, name in settings.LANGUAGES],
        "bare_url": site_url(request) + request.path,
        # Screenshots show the interface in the reader's language.
        "site_images": "chat/site/" if get_language() == settings.LANGUAGE_CODE else f"chat/site/{get_language()}/",
        "google_site_verification": settings.GOOGLE_SITE_VERIFICATION,
        "yandex_verification": settings.YANDEX_VERIFICATION,
        "github_url": settings.GITHUB_URL,
    }


class NoIndexMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        if request.path.startswith(PRIVATE_PREFIXES) or getattr(request, "noindex", False):
            response.setdefault("X-Robots-Tag", "noindex, nofollow")
        return response


def robots_txt(request):
    lines = ["User-agent: *", "Allow: /$", "Allow: /?lang=", "Allow: /signup/", "Allow: /static/"]
    lines += [f"Disallow: {p}" for p in PRIVATE_PREFIXES]
    lines += ["", f"Sitemap: {site_url(request)}{reverse('sitemap')}", ""]
    resp = HttpResponse("\n".join(lines), content_type="text/plain; charset=utf-8")
    resp["Cache-Control"] = "public, max-age=86400"
    return resp


def sitemap_xml(request):
    base = site_url(request)
    today = timezone.now().date().isoformat()
    urls = "".join(
        f"<url><loc>{base}{reverse(name)}{suffix}</loc><lastmod>{today}</lastmod>"
        f"<changefreq>{freq}</changefreq><priority>{prio}</priority></url>"
        for name, freq, prio in PUBLIC_PAGES
        for suffix in ["" if code == settings.LANGUAGE_CODE else f"?lang={code}" for code, _name in settings.LANGUAGES]
    )
    xml = ('<?xml version="1.0" encoding="UTF-8"?>'
           f'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">{urls}</urlset>')
    resp = HttpResponse(xml, content_type="application/xml; charset=utf-8")
    resp["Cache-Control"] = "public, max-age=86400"
    return resp
