# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ARG VITE_GEOAPIFY_API_KEY=""
ARG VITE_APP_BUILD="docker"

ENV VITE_GEOAPIFY_API_KEY=$VITE_GEOAPIFY_API_KEY
ENV VITE_APP_BUILD=$VITE_APP_BUILD

RUN npm run build

# Формируем итоговый security-headers.inc в зависимости от наличия ключа Geoapify.
# Сам ключ не записывается в конфигурацию Nginx и не интерполируется в журналы BuildKit.
RUN node deploy/generate-headers.mjs

FROM nginx:1.27-alpine

# Переносим PID-файл в /tmp для предсказуемой работы в режиме read_only: true.
RUN sed -i -E 's|pid[[:space:]]+/(var/)?run/nginx\.pid;|pid /tmp/nginx.pid;|' /etc/nginx/nginx.conf \
    && rm -f /etc/nginx/conf.d/default.conf

COPY --from=builder /app/dist /usr/share/nginx/html
COPY deploy/nginx.conf.template /etc/nginx/conf.d/default.conf
COPY deploy/mime-manifest.types /etc/nginx/conf.d/mime-manifest.types
COPY --from=builder /app/deploy-out/security-headers.inc /etc/nginx/conf.d/security-headers.inc

# Проверяем синтаксис конфигурации Nginx ещё на этапе сборки образа.
RUN nginx -t

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/manifest.webmanifest || exit 1
