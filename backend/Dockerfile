# Spoken backend — FastAPI on Python 3.11
FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Install dependencies first for better layer caching.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Application code (tests / .env / .venv are excluded via .dockerignore).
COPY app ./app
COPY alembic.ini ./
COPY migrations ./migrations

# Run as an unprivileged user. Pre-create /data (the docker-compose named-volume
# mount point for SQLite) and own /app (default SQLite path) so a non-root
# process can write the database. A fresh named volume inherits this ownership.
RUN useradd --create-home --uid 1000 appuser \
    && mkdir -p /data \
    && chown -R appuser:appuser /app /data
USER appuser

EXPOSE 8000

# Liveness check via the health endpoint (slim image has no curl — use stdlib).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import os,sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8000')+'/api/health').status==200 else 1)"

# Single-container installs run a separate migration process first. Set
# SPOKEN_MIGRATE_ON_START=0 when a release job already runs the migration CLI.
CMD ["sh", "-ec", "if [ \"${SPOKEN_MIGRATE_ON_START:-1}\" = 1 ]; then python -m app.migrate upgrade; fi; exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
