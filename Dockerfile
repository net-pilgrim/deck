FROM node:22-alpine
# Chromium renders the exports; the noto fonts cover Latin text and emoji.
RUN apk add --no-cache chromium font-noto font-noto-emoji
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs export.mjs ./
COPY public ./public
# COPY keeps host modes (e.g. 0600) but owner becomes root; make everything readable for USER node.
RUN chmod -R a+rX /app
ENV PORT=3000 CHROMIUM=/usr/bin/chromium HOME=/tmp
EXPOSE 3000
USER node
CMD ["node", "server.mjs"]
