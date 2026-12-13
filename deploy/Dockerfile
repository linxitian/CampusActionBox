FROM python:3.12-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN if [ ! -e /usr/share/zoneinfo/Asia/Shanghai ]; then \
      apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/*; \
    fi
WORKDIR /srv/backend

FROM base AS dependencies
COPY --from=ghcr.io/astral-sh/uv:0.12.18 /uv /usr/local/bin/uv
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --locked --no-dev --no-install-project --no-cache --no-python-downloads --python /usr/local/bin/python

FROM base AS service
COPY --from=dependencies /srv/backend/.venv ./.venv
COPY backend/campus ./campus
COPY contracts/openapi.json /srv/contracts/openapi.json
ENV PATH="/srv/backend/.venv/bin:$PATH" CAB_ENV=production TMPDIR=/tmp
USER 10001:10001
EXPOSE 8000
HEALTHCHECK --interval=25s --timeout=4s --start-period=20s --retries=3 \
  CMD ["python", "-c", "import json,urllib.request; assert json.load(urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health',timeout=3))['status']=='ok'"]
CMD ["python","-m","uvicorn","campus.main:app","--host","0.0.0.0","--port","8000","--workers","1","--no-access-log","--no-server-header"]
