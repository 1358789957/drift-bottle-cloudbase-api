FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV API_HOST=0.0.0.0
ENV API_PORT=3101
ENV DRIFT_DATA_DIR=/tmp/drift-bottle-data
ENV RETURN_DEV_CODE=0

COPY server ./server

EXPOSE 3101

CMD ["node", "server/index.mjs"]
