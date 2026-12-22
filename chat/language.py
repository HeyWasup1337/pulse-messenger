"""Which language a visitor sees.

Order: ?lang= in the URL (also remembered in a cookie), the cookie, the browser's Accept-Language,
then English. The client reads the result from <html lang> and uses its own dictionary (ru.js).
"""
from urllib.parse import parse_qs

from django.conf import settings
from django.middleware.locale import LocaleMiddleware
from django.utils import translation

SUPPORTED = dict(settings.LANGUAGES)


class LanguageMiddleware(LocaleMiddleware):
    def process_request(self, request):
        super().process_request(request)
        code = request.GET.get("lang")
        if code in SUPPORTED:
            translation.activate(code)
            request.LANGUAGE_CODE = code
            request.chosen_language = code

    def process_response(self, request, response):
        response = super().process_response(request, response)
        code = getattr(request, "chosen_language", None)
        if code:
            response.set_cookie(settings.LANGUAGE_COOKIE_NAME, code, max_age=settings.LANGUAGE_COOKIE_AGE,
                                samesite=settings.LANGUAGE_COOKIE_SAMESITE)
        return response


def from_scope(scope):
    """A WebSocket has no middleware of its own: the client names its language in the URL."""
    code = parse_qs(scope.get("query_string", b"").decode()).get("lang", [""])[0]
    return code if code in SUPPORTED else settings.LANGUAGE_CODE
