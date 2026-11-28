# Wayfinder AI — Production Cloud Dockerfile
FROM node:22-alpine

WORKDIR /app

# Copy server files and package manifest (.dockerignore excludes server/data)
COPY package.json ./
COPY server/ ./server/

ENV NODE_ENV=production
ENV PORT=3000
ENV WAYFINDER_DB_PATH=/data/wayfinder.db

# Non-root runtime user; /data is the persistent volume mount point
RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 3000

CMD ["node", "server/index.js"]
