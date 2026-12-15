FROM node:24-alpine

WORKDIR /app

COPY package.json tsconfig.json ./
COPY src ./src
COPY public ./public
COPY docs ./docs

ENV HOST=0.0.0.0
ENV PORT=3456
ENV DB_PATH=/app/data/pulsewatch.sqlite

RUN mkdir -p /app/data

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:3456/api/health || exit 1

CMD ["node", "src/index.ts"]
