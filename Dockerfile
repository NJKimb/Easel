# Easel as a website. See docs/hosting.md.
FROM node:22-slim AS build
WORKDIR /easel
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY scripts scripts
COPY src src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /easel
ENV NODE_ENV=production EASEL_DATA_DIR=/data
COPY --from=build /easel/package.json ./
COPY --from=build /easel/node_modules node_modules
COPY --from=build /easel/dist dist
RUN mkdir -m 700 /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 4777
CMD ["node", "dist/server/index.js", "site", "--host", "0.0.0.0"]
