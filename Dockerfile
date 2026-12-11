# Bawwab: one Node process (bot + dashboard + scheduler).
FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

# Install production dependencies exactly as locked.
# --ignore-scripts: none of the install scripts are needed (better-sqlite3 ships
# prebuilt binaries), and skipping them means no compilers in the image.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Node 24 runs the TypeScript files directly: no build step.
COPY src ./src
COPY scripts ./scripts

# data/ holds the WhatsApp login and the database. Mounted as a volume.
RUN mkdir -p /app/data && chown node:node /app/data && chmod 700 /app/data

# Don't run as root. The node image has a "node" user (uid 1000).
USER node

# Inside the container listen on all interfaces; docker-compose publishes the
# port on 127.0.0.1 only, so the outside world still can't reach it.
ENV HOST=0.0.0.0
EXPOSE 8080

CMD ["node", "src/index.ts"]
