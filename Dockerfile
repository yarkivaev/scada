ARG NODE_BUILD_IMAGE=node:22-bookworm
ARG NODE_RUNTIME_IMAGE=node:22-bookworm-slim

FROM ${NODE_BUILD_IMAGE} AS dependencies
WORKDIR /opt/scada
COPY package.json package-lock.json ./
ENV npm_config_nodedir=/usr/local
RUN npm ci --omit=dev --no-audit --no-fund

FROM ${NODE_RUNTIME_IMAGE}
RUN if ! command -v python3 >/dev/null || [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends ca-certificates python3 \
      && rm -rf /var/lib/apt/lists/*; \
    fi

ENV NODE_ENV=production
WORKDIR /opt/scada
COPY --from=dependencies /opt/scada/node_modules ./node_modules
COPY package.json index.js ./
COPY src/ ./src/
COPY db/ ./db/
COPY charts/ ./charts/
COPY scripts/scada-install-app /usr/local/bin/scada-install-app
RUN ln -s /opt/scada/src/bin/scada.js /usr/local/bin/scada \
 && ln -s /opt/scada /opt/scada/node_modules/@yarkivaev/scada \
 && install -d -o node -g node /opt/scada/app

USER node
ENTRYPOINT ["scada"]
