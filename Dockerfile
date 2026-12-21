FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
ENV MESH_HOME=/data \
    MESH_HOST=0.0.0.0 \
    MESH_PORT=7338
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 7338
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:7338/health || exit 1
CMD ["node", "bin/agent-mesh.js", "start"]
