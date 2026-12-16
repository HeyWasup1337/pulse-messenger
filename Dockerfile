FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app

COPY requirements.txt requirements-prod.txt ./
RUN pip install -r requirements-prod.txt

COPY . .
RUN DEBUG=1 python manage.py collectstatic --noinput \
 && useradd --create-home pulse && mkdir -p /app/media /app/data && chown -R pulse /app/media /app/data
USER pulse

EXPOSE 8000
# Migrations run on start; daphne serves HTTP and WebSockets on one port.
CMD ["sh", "-c", "python manage.py migrate --noinput && daphne -b 0.0.0.0 -p 8000 --proxy-headers config.asgi:application"]
