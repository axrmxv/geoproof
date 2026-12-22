#!/bin/sh
set -eu
# Ключ живёт в tmpfs контейнера. Никогда не подставляем непроверенный текст в конфиг.
umask 077
case "${DADATA_API:-}" in
  '') enabled=false ;;
  *[!a-zA-Z0-9_-]*) echo 'Недопустимый формат DADATA_API' >&2; exit 1 ;;
  *) enabled=true ;;
esac
printf 'set $geocoder_enabled %s;\nset $geocoder_token "%s";\n' "$enabled" "${DADATA_API:-}" > /tmp/geocoder.inc
