FROM node:24.24.0-bookworm-slim
WORKDIR /opt/origread
COPY --chown=node:node cli.mjs ./
USER node
ENV SYNC_SERVER_ROOT=/data SYNC_SERVER_HOST=0.0.0.0 SYNC_SERVER_PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:8787/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
ENTRYPOINT ["node","cli.mjs"]
CMD ["serve"]
