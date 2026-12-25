FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS client
WORKDIR /src/ai
COPY ai/package*.json ./
RUN npm ci --no-audit --no-fund
COPY ai/prepare-assets.mjs ai/vision-assets.lock.json ./
# Use the verified local model when available. A fresh checkout fetches the same pin.
COPY ai/package.json pose_landmarker_lite.tas[k] /src/
RUN npm run model:fetch
COPY rulesets /src/rulesets
COPY ai/index.html ai/duel.html ai/rooms.html ai/tsconfig*.json ai/vite*.ts ./
COPY ai/src/ src/
COPY ai/public/summit.png public/
RUN npm run build && npm run assets:verify

FROM client AS client-checks
COPY ai/tests/ tests/
COPY ai/replay/ replay/
COPY tests/fixtures/ /src/tests/fixtures/
RUN npm run typecheck && npm test && npm run replay

FROM nginx:alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8 AS web
COPY infrastructure/nginx.conf /etc/nginx/nginx.conf
COPY --from=client /src/ai/dist/ /srv/fitduel/
USER nginx
ENTRYPOINT ["nginx", "-g", "daemon off;"]

FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2 AS dependencies
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /srv
COPY backend/requirements.txt ./
RUN pip install --no-cache-dir --require-hashes -r requirements.txt && pip check

FROM dependencies AS runtime
COPY backend/alembic.ini ./
COPY backend/migrations/ migrations/
COPY backend/app/ app/
COPY rulesets/pushup.v1.json data/
COPY --from=client /src/ai/dist/vision/manifest.json data/
USER 10001:10001
CMD ["python", "-m", "app.api"]

FROM dependencies AS tools
COPY backend/requirements-dev.txt ./
RUN pip install --no-cache-dir --require-hashes -r requirements-dev.txt && pip check

FROM tools AS checks
COPY --from=runtime /srv/ /srv/
COPY backend/pyproject.toml ./
COPY backend/tests/ tests/
USER 10001:10001
ENV MYPY_CACHE_DIR=/tmp/mypy RUFF_CACHE_DIR=/tmp/ruff
RUN ruff check app migrations tests && mypy app && python -m pytest -q -p no:cacheprovider
