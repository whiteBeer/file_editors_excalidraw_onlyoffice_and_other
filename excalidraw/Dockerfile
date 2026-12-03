FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY editor ./editor
COPY vite.config.js ./
RUN npm run build

FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
# Повторный npm ci бьётся в registry.npmjs.org. На стенде реестр не отвечает,
# а пакеты уже лежат в кэше стадии build.
COPY --from=build /root/.npm /root/.npm
RUN npm ci --omit=dev --offline && rm -rf /root/.npm
COPY server.mjs merge.mjs ./
COPY public ./public
COPY --from=build /app/dist ./dist
EXPOSE 3010
CMD ["node", "server.mjs"]
