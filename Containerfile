FROM docker.io/library/node:24-bookworm
WORKDIR /opt/t3-link
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY runtime ./runtime
ENV HOME=/home/node DEVSPACE_CONFIG_DIR=/etc/t3-link
USER node
ENTRYPOINT ["node","runtime/server.js"]
