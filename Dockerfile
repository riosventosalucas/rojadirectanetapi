FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY database.js migrate.js push.js seed.js server.js ./
ENV NODE_ENV=production HOST=0.0.0.0 DATA_DIR=/data DB_DRIVER=mysql
USER node
EXPOSE 3100
CMD ["node","server.js"]
