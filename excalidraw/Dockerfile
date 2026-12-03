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
# ponytail: второй npm ci снова ходит в registry.npmjs.org и на стенде висит.
# ws уже стоит в стадии build. Потолок: единственная prod-зависимость — ws;
# появится ещё одна — добавить её в COPY.
COPY --from=build /app/node_modules/ws ./node_modules/ws
COPY server.mjs merge.mjs ./
COPY public ./public
COPY --from=build /app/dist ./dist
EXPOSE 3010
CMD ["node", "server.mjs"]
