FROM node:20-alpine

WORKDIR /app

# Copy package metadata first for clean layer caching
COPY package.json ./

# Copy application source
COPY index.js config.json ./
COPY lib ./lib
COPY ui ./ui

# Persist runtime state, ledger, journal, and playbook outside container layer
RUN mkdir -p /app/data
VOLUME ["/app/data"]

ENV NODE_ENV=production
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "index.js"]
