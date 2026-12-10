# 零依赖镜像：不需要 npm install
FROM node:20-alpine

WORKDIR /app
COPY server.js store.js package.json ./
COPY public ./public
COPY seed ./seed

ENV PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    STORAGE_DIR=/files

RUN mkdir -p /data /files && chown -R node:node /data /files
USER node

EXPOSE 8080
VOLUME ["/data", "/files"]

# 收到 SIGTERM 后先 flush 状态再退出，避免丢刚保存的配置
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

CMD ["node", "server.js"]
