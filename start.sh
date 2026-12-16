#!/usr/bin/env sh
set -e
cd "$(dirname "$0")"
[ -x .venv/bin/python ] || python3 -m venv .venv
export AUTOBAHN_USE_NVX=0  # autobahn has no wheel for the newest Python; skip its optional C extension
.venv/bin/python -m pip install -q --disable-pip-version-check -r requirements.txt
.venv/bin/python manage.py migrate -v 0
echo "Pulse is running: http://localhost:8000"
exec .venv/bin/python manage.py runserver 0.0.0.0:8000
