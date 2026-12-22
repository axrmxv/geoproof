# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ARG VITE_APP_BUILD="docker"

ENV VITE_APP_BUILD=$VITE_APP_BUILD

RUN npm run build

FROM nginx:1.27-alpine

# Переносим PID-файл в /tmp для предсказуемой работы в режиме read_only: true.
RUN sed -i -E 's|pid[[:space:]]+/(var/)?run/nginx\.pid;|pid /tmp/nginx.pid;|' /etc/nginx/nginx.conf \
    && rm -f /etc/nginx/conf.d/default.conf

COPY --from=builder /app/dist /usr/share/nginx/html
COPY deploy/nginx.conf.template /etc/nginx/conf.d/default.conf
COPY deploy/mime-manifest.types /etc/nginx/conf.d/mime-manifest.types
COPY deploy/security-headers.conf /etc/nginx/conf.d/security-headers.inc
COPY deploy/40-geocoder.sh /docker-entrypoint.d/40-geocoder.sh
RUN sed -i 's/\r$//' /docker-entrypoint.d/40-geocoder.sh \
    && chmod 755 /docker-entrypoint.d/40-geocoder.sh \
    && /docker-entrypoint.d/40-geocoder.sh

# Проверяем синтаксис конфигурации Nginx ещё на этапе сборки образа.
RUN nginx -t

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/manifest.webmanifest || exit 1
