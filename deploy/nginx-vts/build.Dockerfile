FROM node:22.23.2-bookworm-slim
RUN apt-get -o Acquire::Retries=3 update && apt-get -o Acquire::Retries=3 install -y --no-install-recommends build-essential libpcre2-dev libssl-dev zlib1g-dev
COPY vts-source /build/vts
COPY nginx-source /build/nginx
WORKDIR /build/nginx
RUN auto/configure --with-compat --with-debug --with-http_ssl_module --with-http_realip_module --with-http_stub_status_module --with-http_v2_module --with-threads --add-dynamic-module=/build/vts && make -j2 modules
