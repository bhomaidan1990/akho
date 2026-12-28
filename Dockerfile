FROM node:24.24.0-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV CI=true \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /src
COPY . .
RUN npm ci \
 && npm ci --prefix desktop \
 && npm run build:engine --prefix desktop \
 && rm -rf desktop/node_modules \
 && npm ci --prefix desktop --omit=dev --install-links

FROM node:24.24.0-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ffmpeg \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOME=/tmp \
    CONTINUE_GLOBAL_DIR=/continue \
    CONTINUE_USER_DATA_DIR=/continue
WORKDIR /app
COPY --from=build /src/desktop/package.json ./
COPY --from=build /src/desktop/node_modules ./node_modules
COPY --from=build /src/desktop/models ./models
COPY --from=build /src/desktop/out ./out
USER node
WORKDIR /workspace
ENTRYPOINT ["node", "/app/out/engine.cjs"]
CMD ["/workspace"]
