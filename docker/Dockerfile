ARG NODE_IMAGE=node:22.23.2-bookworm-slim

FROM postgres:18-bookworm AS pg-tools

FROM ${NODE_IMAGE} AS web-builder
WORKDIR /web
ARG NPM_REGISTRY=https://registry.npmjs.org
COPY web/package.json web/package-lock.json ./
RUN npm ci --registry="$NPM_REGISTRY"
COPY web/ ./
RUN npm run build

FROM ${NODE_IMAGE} AS builder

ARG DEBIAN_MIRROR=
ARG NPM_REGISTRY=https://registry.npmjs.org

RUN if [ -n "$DEBIAN_MIRROR" ]; then \
      sed -i "s|http://deb.debian.org/debian|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      python3 \
      make \
      g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --registry="$NPM_REGISTRY"
COPY tsconfig.json ./
COPY src ./src
RUN npm run tsc

FROM builder AS production-dependencies
RUN npm prune --omit=dev

FROM ${NODE_IMAGE} AS app
WORKDIR /usr/src/app
ENV TZ=Asia/Hong_Kong

ARG DEBIAN_MIRROR=

RUN if [ -n "$DEBIAN_MIRROR" ]; then \
      sed -i "s|http://deb.debian.org/debian|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi && \
    apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libpq5 libreadline8 liblz4-1 libzstd1 libssl3 libgssapi-krb5-2 zlib1g \
      zip \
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
ENV BSB_GIT_COMMIT=$GIT_COMMIT
LABEL org.opencontainers.image.revision=$GIT_COMMIT

COPY --from=production-dependencies ./node_modules ./node_modules
COPY --from=builder ./dist ./dist
RUN printf '%s\n' "$GIT_COMMIT" > ./dist/commit.txt
COPY --from=web-builder /web/dist ./web/dist
COPY docker/entrypoint.sh .
COPY databases/*.sql databases/

RUN chmod +x entrypoint.sh

EXPOSE 9876
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "const port=require('./dist/src/config').config.port; fetch('http://127.0.0.1:'+port+'/api/ready').then((response)=>{if(!response.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["sh", "entrypoint.sh"]
