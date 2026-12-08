# Build context: repository root (npm workspaces share @boardcollab/shared)
FROM node:20-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --omit=dev
COPY shared shared
COPY server/src server/src
WORKDIR /app/server
ENV NODE_ENV=production
EXPOSE 4000
USER node
CMD ["node", "src/index.js"]
