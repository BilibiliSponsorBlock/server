ARG NODE_IMAGE=node:26.15.0-bookworm-slim

FROM postgres:18-bookworm AS pg-tools

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS web-builder
WORKDIR /web
ARG NPM_REGISTRY=https://registry.npmjs.org
COPY web/package.json web/package-lock.json ./
RUN npm ci --registry="$NPM_REGISTRY"
COPY web/ ./
ARG GIT_COMMIT=unknown
ARG RELEASE_TAG=
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY cmd/ cmd/
COPY internal/ internal/
ARG TARGETOS
ARG TARGETARCH
ARG GIT_COMMIT=unknown
ARG RELEASE_TAG=
RUN GOOS=$TARGETOS GOARCH=$TARGETARCH CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X github.com/BilibiliSponsorBlock/server/internal/server.Commit=${GIT_COMMIT} -X github.com/BilibiliSponsorBlock/server/internal/server.ReleaseTag=${RELEASE_TAG}" -o /out/bsb ./cmd/bsb

FROM debian:bookworm-slim AS app
WORKDIR /usr/src/app
ENV TZ=Asia/Hong_Kong

ARG DEBIAN_MIRROR=

RUN if [ -n "$DEBIAN_MIRROR" ]; then \
      sed -i "s|http://deb.debian.org/debian|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi && \
    apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates libpq5 libreadline8 liblz4-1 libzstd1 libssl3 libgssapi-krb5-2 zlib1g \
      tzdata \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo "$TZ" > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

ARG GIT_COMMIT=unknown
COPY --from=pg-tools /usr/lib/postgresql/18/bin/pg_dump /usr/local/bin/pg_dump
COPY --from=pg-tools /usr/lib/postgresql/18/bin/pg_restore /usr/local/bin/pg_restore
COPY --from=pg-tools /usr/lib/postgresql/18/bin/psql /usr/local/bin/psql
COPY --from=pg-tools /usr/lib/*-linux-gnu/libpq.so.5* /usr/local/lib/
RUN ldconfig && pg_dump --version && pg_restore --version && psql --version
LABEL org.opencontainers.image.revision=$GIT_COMMIT

COPY --from=builder /out/bsb /usr/local/bin/bsb
COPY --from=web-builder /web/dist ./web/dist
COPY docker/entrypoint.sh .
COPY databases/*.sql databases/

RUN chmod +x entrypoint.sh

EXPOSE 9876
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["bsb", "-healthcheck"]
CMD ["sh", "entrypoint.sh"]
