# Build on any machine: `npm ci && npm run build`, then `npm ci --omit=dev --ignore-scripts`
# into ./prod-modules (see scripts/build-image.sh). No RUN steps, so cross-arch builds need no emulation.
FROM node:24-slim
ENV NODE_ENV=production \
    HUB_HOST=0.0.0.0 \
    HUB_PORT=8787 \
    HUB_DATA_DIR=/data \
    HUB_WEB_DIR=/app/dist-web
WORKDIR /app
# The data folder, owned by the app's user: a volume mounted on it starts out with the same owner.
# (Copied, not made with RUN: this Dockerfile has no RUN steps.)
COPY --chown=node:node docker/data-skel /data
COPY --chown=node:node package.json ./
COPY --chown=node:node prod-modules/node_modules ./node_modules
COPY --chown=node:node dist-server ./dist-server
COPY --chown=node:node dist-web ./dist-web
USER node
EXPOSE 8787
# Liveness only; use /readyz from an orchestrator/load balancer when storage readiness must gate traffic.
HEALTHCHECK --interval=30s --timeout=3s CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.HUB_PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist-server/server/index.js"]
