"""Wipe disappearing messages whose timer ran out. Run it from cron every minute or so;
the app also purges lazily whenever a chat is opened or the chat list is loaded."""
from django.core.management.base import BaseCommand

from chat import services


class Command(BaseCommand):
    help = "Delete expired disappearing messages and their files"

    def handle(self, *args, **options):
        total = 0
        while batch := services.purge_expired():
            total += len(batch)
        self.stdout.write(f"purged {total} message(s)")
