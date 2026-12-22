# GeoProof MVP v3

**GeoProof** — статическое PWA-приложение для съёмки на телефоне (Android Chrome и iPhone Safari). На каждом JPEG видны дата, время устройства и смещение UTC. Координаты, погрешность и адрес можно исключить для отдельного снимка.

## Состояние на 22.12.2026

| Где | Версия | Что проверено |
|---|---|---|
| Локальная сборка | Штамп версии 2 | Съёмка без геоданных при любой точности и [проверка чтения JPEG](docs/stamp-recognition.md). Прошли 156 тестов Vitest, 26 сценариев Chromium и 2 выбранных сценария WebKit |
| Предыдущая локальная сборка | `31cab7f` | Обновлены интерфейс и иконки. Исправлены смещение спуска после съёмки и перекрытие кнопок просмотра на iPhone. Прошли 154 теста Vitest, 25 сценариев Chromium и 2 выбранных сценария WebKit |
| HTTPS-стенд на момент последнего развёртывания | `be9033b` | Сборка без ключа Geoapify. Через внешний HTTPS прошли три сценария Chromium, включая съёмку, экспорт и офлайн-запуск. На этой версии пользователь обнаружил ошибки вёрстки на iPhone |

Новый интерфейс пока доступен локально. Его предстоит проверить на физических Android и iPhone по [протоколу](docs/device-checklist.md). Открытые замечания по восстановлению кеша и синхронизации согласия перечислены в [плане](docs/development-plan.md).

## Границы MVP и важные ограничения

- **Один статический сайт** в корне выделенного HTTPS-домена. Доставка — через Docker Compose и Nginx.
- **Локальная обработка и хранение**: камера, фиксация времени и геолокации, отрисовка штампа (JPEG `0.92`, длинная сторона до `2560 px` без увеличения) и внутренняя галерея в IndexedDB (`geoproof`) работают на устройстве.
- **Чего нет в MVP**: прикладного backend, серверной БД, регистрации, облачной синхронизации, Capacitor, сборок APK/IPA, сторонней аналитики и внешних шрифтов.
- **Приватность**: фотографии никогда не отправляются на сервер. Единственный опциональный внешний запрос — прямое обратное геокодирование координат через Geoapify Free при явном согласии пользователя и наличии браузерного ключа.
- **Экспорт только по действию пользователя**: после спуска готовый JPEG автоматически сохраняется во внутреннюю галерею GeoProof. Сохранение в системные «Фото» или загрузки требует явного действия пользователя через «Поделиться / Сохранить» или ручную загрузку. Закрытие системного меню само по себе не подтверждает запись в системную галерею.
- **Локальность истории**: снимки привязаны к устройству, профилю браузера, контексту запуска (обычная вкладка или иконка на экране Домой) и `origin` (схема, домен, порт). Синхронизация между вкладкой и установленной PWA не гарантируется.
- **Оговорка о достоверности**: показания часов и геопозиции устройства сами по себе **не гарантируют подлинность события**.

## Зафиксированный стек и требования

- **Фронтенд и PWA**: React `19.1.0`, TypeScript `5.8.3` (`strict`), Vite `6.3.5`, CSS Modules, `vite-plugin-pwa` `1.0.0` (Workbox, `workbox-window` `7.3.0`), IndexedDB через `idb` `8.0.3`.
- **Качество и тесты**: ESLint `9.28.0`, Vitest `3.2.2`, React Testing Library `16.3.0`, Playwright `1.66.1`.
- **Среда разработки и сборки**: Node.js LTS (`>= 22.0.0`) и `npm` с зафиксированным `package-lock.json`. Node.js используется **только** при разработке и сборке; финальный контейнер содержит только `nginx:1.27-alpine` и собранную статику.
- Для развёртывания нужны Docker Engine, команда `docker compose` и внешний HTTPS-прокси с доверенным TLS-сертификатом.

## Локальный запуск и воспроизводимые команды

Установите зависимости строго по lock-файлу:

```bash
npm ci
```

Основные команды разработки и проверки:

| Команда | Назначение |
|---|---|
| `npm run dev` | Запуск локального dev-сервера Vite (`http://localhost:5173`) |
| `npm run lint` | Проверка кода ESLint |
| `npm run typecheck` | Проверка типов TypeScript (`tsc -b --noEmit`) |
| `npm run test` | Модульные и интеграционные тесты (Vitest + React Testing Library) |
| `npm run build` | Проверка типов и production-сборка в `dist/` |
| `npm run preview` | Локальный просмотр собранного `dist/` на `http://127.0.0.1:4173` |
| `npm run test:e2e` | Сквозные тесты Playwright на production-сборке |
| `npm run check` | Полная локальная проверка: `lint` + `typecheck` + `test` + `build` |

При первом запуске Playwright на чистой машине установите браузеры:

```bash
npx playwright install chromium webkit
```

### Воспроизводимый запуск сквозных тестов Playwright

Поведение E2E-набора управляется переменными окружения:

| Переменная | Назначение |
|---|---|
| `E2E_BASE_URL` | Базовый URL тестируемого приложения (по умолчанию `http://127.0.0.1:4173` для `npm run preview`) |
| `E2E_CONTAINER_URL` | URL запущенного Docker/Nginx-контейнера для проверок заголовков безопасности, CSP, MIME, кеширования, строгого `404` и Service Worker. **Если переменная не задана, контейнерные проверки Nginx пропускаются** |
| `E2E_EXPECT_GEOAPIFY` | Ожидаемый режим `connect-src` в CSP при проверке контейнера: `0` — локальная сборка без ключа (только `'self'`), `1` — сборка с ключом Geoapify (`'self' https://api.geoapify.com`) |
| `E2E_DIST_A` | Опциональный путь к каталогу `dist` сборки A для сценария обновления `A → B` с разными JS-ресурсами |
| `E2E_DIST_B` | Опциональный путь к каталогу `dist` сборки B (используется вместе с `E2E_DIST_A`; если не заданы, тест формирует синтетическую сборку B из текущего `dist/`) |

1. **Запуск на локальном `vite preview`** (сначала выполните `npm run check`, затем в отдельном терминале запустите `npm run preview`):

```bash
# Chromium
E2E_BASE_URL=http://127.0.0.1:4173 npm run test:e2e -- --project=chromium

# WebKit (см. примечание об ограничениях Windows ниже)
E2E_BASE_URL=http://127.0.0.1:4173 npm run test:e2e -- --project=webkit
```

2. **Запуск на Docker/Nginx-контейнере без ключа Geoapify** (включая контейнерные проверки Nginx):

```bash
VITE_GEOAPIFY_API_KEY='' GEOPROOF_IMAGE_TAG=e2e-nokey VITE_APP_BUILD=e2e-nokey docker compose build
GEOPROOF_IMAGE_TAG=e2e-nokey GEOPROOF_PORT=8080 docker compose up -d

E2E_BASE_URL=http://127.0.0.1:8080 \
E2E_CONTAINER_URL=http://127.0.0.1:8080 \
E2E_EXPECT_GEOAPIFY=0 \
npm run test:e2e -- --project=chromium

E2E_BASE_URL=http://127.0.0.1:8080 \
E2E_CONTAINER_URL=http://127.0.0.1:8080 \
E2E_EXPECT_GEOAPIFY=0 \
npm run test:e2e -- --project=webkit
```

3. **Запуск на Docker/Nginx-контейнере с синтетическим ключом Geoapify** (для проверки `connect-src` и локально перехватываемого геокодирования; реальный ключ не требуется):

```bash
VITE_GEOAPIFY_API_KEY=synthetic-test-key \
GEOPROOF_IMAGE_TAG=e2e-key VITE_APP_BUILD=e2e-key docker compose build
GEOPROOF_IMAGE_TAG=e2e-key GEOPROOF_PORT=8081 docker compose up -d

E2E_BASE_URL=http://127.0.0.1:8081 \
E2E_CONTAINER_URL=http://127.0.0.1:8081 \
E2E_EXPECT_GEOAPIFY=1 \
npm run test:e2e -- --project=chromium
```

4. **Переход между двумя независимыми production-сборками `A → B`** (с разными JS-хешами):

```bash
E2E_DIST_A=/path/to/dist-a E2E_DIST_B=/path/to/dist-b \
npm run test:e2e -- --project=chromium e2e/update-and-container.spec.ts
```

> **Примечание про Playwright WebKit на Windows**: в сборке Playwright WebKit для Windows отсутствует `HTMLCanvasElement.prototype.captureStream` (необходимый для синтетического видеопотока в автотестах) и наблюдаются ограничения записи `Blob` в IndexedDB движка Playwright WebKit. Эти ограничения относятся к тестовой среде Windows WebKit, а не к работе приложения на iOS. Фактическая проверка iPhone Safari выполняется на физическом устройстве по [`docs/device-checklist.md`](docs/device-checklist.md).

> Для локальной отладки на компьютере подходят `http://localhost` и `http://127.0.0.1`. На телефоне используйте HTTPS-адрес с доверенным сертификатом, действительным для указанного домена или IP-адреса.

## Интерфейс и иконки

На первом экране нажмите «Открыть камеру». Во вкладке браузера инструкции по установке раскрываются нажатием на «Установите на главный экран». Если планируете работать с иконки, установите приложение до первой съёмки.

Если вы сомневаетесь в местоположении, нажмите **«Снять без геоданных»** рядом с индикатором точности вместо обычного спуска. Кнопка сразу делает один снимок. При низкой точности можно также выбрать **«Сохранить без геоданных»** в диалоге после спуска. Дата, время и смещение UTC сохранятся. В блоке геоданных будет только «Геопозиция недоступна». Для этого кадра GeoProof не запишет координаты, точность и адрес и не обратится к Geoapify. Пока камера открыта, поиск позиции продолжается для следующих снимков. Уже сохранённые JPEG не меняются.

В портретной ориентации кнопка слева от спуска открывает галерею, а после сохранения кадра показывает миниатюру и открывает последний снимок. Справа расположена кнопка настроек. При повороте телефона панель переходит на боковую сторону видоискателя.

В просмотре доступны масштаб 1×, 2× и 3×, «Поделиться / Сохранить», «Скачать» и «Удалить». При единственном снимке кнопки перелистывания скрыты. Перед удалением важного снимка убедитесь, что экспортированный JPEG открывается вне GeoProof.

Предпросмотр версии `31cab7f` до добавления кнопки «Снять без геоданных» — [первый запуск](docs/screenshots/ios-design-welcome.png), [камера](docs/screenshots/ios-design-camera.png), [просмотр фотографии](docs/screenshots/ios-design-viewer.png) и [настройки](docs/screenshots/ios-design-settings.png).

Исходник знака — [public/favicon.svg](public/favicon.svg). После изменения SVG запустите `node scripts/generate-icons.mjs` из корня проекта с установленными зависимостями и Chromium для Playwright. Скрипт создаёт PNG размером 192 и 512 px, а также отдельные варианты для iPhone и адаптивной маски Android в [public/icons](public/icons). В сборку входят готовые файлы.

## Распознавание штампа с помощью ИИ

Для обработки используйте исходный экспортированный JPEG. Штамп расположен внизу, занимает до 28% высоты и читается без EXIF. В версии 2 подписаны широта и долгота. [Правила извлечения полей, пример JSON и результаты проверки](docs/stamp-recognition.md) предназначены для внешней обработки. Само приложение не отправляет снимки в ИИ.

## Опциональное определение адреса (Geoapify Free)

По умолчанию определение адреса **выключено** на уровне интерфейса и хранится локально. Отключение адреса не отключает локальные координаты.

### Полностью локальная сборка (без ключа)

Оставьте `VITE_GEOAPIFY_API_KEY` пустым (поведение по умолчанию, см. [`.env.example`](.env.example)):

- Переключатель «Определять адрес» в приложении отключён с понятным пояснением.
- В заголовке `Content-Security-Policy` директива `connect-src` содержит только `'self'` (домен `https://api.geoapify.com` не разрешён).
- Никаких внешних сетевых запросов приложение не выполняет.

### Сборка с браузерным ключом Geoapify

Параметр `VITE_GEOAPIFY_API_KEY` встраивается Vite в клиентский JavaScript и **виден любому пользователю в браузере**.

1. **Никогда не добавляйте реальные ключи в Git** и не используйте секретные/серверные ключи. Локальные файлы `.env`, `.env.local`, `.env.*.local` исключены через `.gitignore` и `.dockerignore`.
2. Создайте в личном кабинете Geoapify **отдельный браузерный ключ** тарифа Geoapify Free.
3. Ограничьте ключ по **HTTP Referer / Origin** вашего рабочего HTTPS-домена (например, `https://geoproof.example.com/*`). Заголовок `Referrer-Policy: strict-origin-when-cross-origin` в конфигурации Nginx специально выбран для совместимости с этим ограничением.
4. Настройте контроль расхода и лимитов в кабинете Geoapify и проверьте CORS-ответы со своего рабочего HTTPS-домена на тестовых координатах.
5. При передаче непустого `VITE_GEOAPIFY_API_KEY` на этапе сборки Docker в `Content-Security-Policy` автоматически добавляется `https://api.geoapify.com` в `connect-src`. Сам ключ в конфигурацию Nginx не записывается и в логи сборки не выводится.
6. При полученном адресе на JPEG наносится краткая подпись источников (`© OpenStreetMap contributors · Geoapify`), а в карточке снимка и в настройках отображаются ссылки на условия OpenStreetMap и Geoapify. При сбое сети, таймауте (> 2 с), `429`, `5xx`, ошибке CORS или восстановлении черновика кадр сохраняется локально с отметкой «Адрес недоступен» без повторных запросов.
7. **Граница гарантий при отзыве согласия и одновременном отказе обоих хранилищ**: если при отключении адреса одновременно не удаётся записать запрет в IndexedDB и `localStorage`, отзыв остаётся активным в памяти текущей сессии с приоритетом над прежними разрешениями (запросы Geoapify не выполняются) и автоматически дозаписывается при восстановлении записи. До подтверждения записи интерфейс показывает предупреждение о риске при закрытии или перезагрузке приложения; если при этом также недоступен `BroadcastChannel`, доставка отзыва в другие уже открытые вкладки невозможна до восстановления хранилища.

> **Обязательно до выпуска режима с адресами**: сверьте актуальные условия [Geoapify Terms](https://www.geoapify.com/terms-and-conditions/), [тариф Geoapify](https://www.geoapify.com/pricing/) и [правила атрибуции OpenStreetMap](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines) применительно к отдельно распространяемым файлам JPEG. При отсутствии подтверждения выпускайте полностью локальную сборку без ключа.

## Установка PWA на телефоны

Рекомендуется установить GeoProof на экран Домой и запускать с иконки до первой рабочей съёмки. Если ссылка открылась во встроенном браузере мессенджера, сначала откройте её в Chrome (Android) или Safari (iPhone).

### Android (Google Chrome)

1. Откройте HTTPS-адрес GeoProof в Google Chrome.
2. Нажмите меню **`⋮`** → **«Установить и создать ярлык»** (*Install and create shortcut*) → **«Установить»** (*Install*).
3. Запустите GeoProof с появившейся иконки.

> Пункт **«Создать ярлык»** (*Create shortcut*) — отдельный вариант, который может открывать обычную вкладку браузера вместо автономного окна PWA.

### iPhone (Safari)

1. Откройте HTTPS-адрес GeoProof в Safari.
2. Нажмите **«Поделиться»** → **«На экран Домой»** (*Add to Home Screen*).
3. Убедитесь, что включён переключатель **«Открывать как веб-приложение»** (если отображается в вашей версии iOS).
4. Нажмите **«Добавить»** и запускайте GeoProof с иконки на экране Домой.

> **Изоляция истории на iPhone**: хранилище обычной вкладки Safari и приложения с экрана Домой может быть раздельным. Выгрузите важные снимки перед сменой способа запуска и регулярно сохраняйте критичные кадры во внешнее хранилище — очистка данных сайта или удаление приложения удаляют локальную историю.

## Развёртывание через Docker Compose

В репозитории подготовлены:

- [`Dockerfile`](Dockerfile) — многоэтапная сборка (`node:22-alpine` → `nginx:1.27-alpine`) с проверкой `nginx -t` и `HEALTHCHECK` на `/manifest.webmanifest`.
- [`compose.yaml`](compose.yaml) — сервис `geoproof` с `read_only: true`, `tmpfs` (`/var/cache/nginx`, `/var/run`, `/tmp`), `security_opt: [no-new-privileges:true]` и привязкой только к `127.0.0.1:${GEOPROOF_PORT:-8080}:80`.
- [`deploy/nginx.conf.template`](deploy/nginx.conf.template), [`deploy/security-headers.conf`](deploy/security-headers.conf), [`deploy/mime-manifest.types`](deploy/mime-manifest.types) — статика, MIME манифеста, политики кеширования, строгий 404 для отсутствующих ассетов и заголовки безопасности.
- [`deploy/nginx-tls.example.conf`](deploy/nginx-tls.example.conf) — шаблон внешнего HTTPS reverse proxy с Let's Encrypt.

### Сборка и запуск контейнера

Локальный режим без ключа Geoapify:

```bash
VITE_GEOAPIFY_API_KEY='' GEOPROOF_IMAGE_TAG=v0.1.0 VITE_APP_BUILD=v0.1.0 docker compose build
GEOPROOF_IMAGE_TAG=v0.1.0 docker compose up -d
```

Режим с публичным браузерным ключом Geoapify (передайте через локальный `.env` вне Git или переменные окружения сеанса):

```bash
export VITE_GEOAPIFY_API_KEY="ваш-публичный-браузерный-ключ"
GEOPROOF_IMAGE_TAG=v0.1.0 VITE_APP_BUILD=v0.1.0 docker compose build
GEOPROOF_IMAGE_TAG=v0.1.0 docker compose up -d
```

Порт на хосте задаётся через `GEOPROOF_PORT`. Примеры ниже используют значение по умолчанию `8080`. На существующем стенде Nginx принимает HTTPS на порту `8448` и передаёт запросы на `127.0.0.1:8180`. При обновлении сохраните эти порты и настройки проекта Compose. Проверить идентификатор запущенной сборки можно в разделе «Настройки» → «Автономная работа и версия».

### Вариант 1: за существующим HTTPS reverse proxy (Nginx / Caddy / Traefik)

Контейнер GeoProof не публикует порт наружу — он слушает только `127.0.0.1:8080`. Настройте ваш действующий HTTPS reverse proxy для выделенного домена в корне `/` на upstream `http://127.0.0.1:8080`:

- Передавайте `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`.
- **Не дублируйте и не перезаписывайте** заголовки `Content-Security-Policy`, `Permissions-Policy`, `Referrer-Policy`, `X-Content-Type-Options` и `Cache-Control`, которые уже отдаёт контейнер.
- **Не добавляйте** `Clear-Site-Data`.
- **Не подменяйте** ответы `404` для `/assets/*` и статических файлов страницей `index.html`.

### Вариант 2: отдельный домен с доверенным TLS (Let's Encrypt / certbot)

На чистом сервере **сначала** настройте отдачу HTTP-01 проверки по порту `80`, затем получите сертификат через `certbot --webroot`, и **только после появления файлов сертификата** подключайте HTTPS-конфигурацию [`deploy/nginx-tls.example.conf`](deploy/nginx-tls.example.conf):

1. Настройте DNS-записи `A` (и `AAAA` при наличии IPv6) выделенного домена (например, `geoproof.example.com`) на IP-адрес сервера.
2. Установите Nginx и `certbot` на хосте, создайте каталог `/var/www/certbot` и включите минимальный **HTTP-only (порт 80)** блок Nginx для прохождения HTTP-01 проверки (без `ssl_certificate`):

   ```nginx
   server {
       listen 80;
       listen [::]:80;
       server_name geoproof.example.com;

       location /.well-known/acme-challenge/ {
           root /var/www/certbot;
           try_files $uri =404;
       }

       location / {
           return 404;
       }
   }
   ```

   Проверьте конфигурацию (`sudo nginx -t`), перезагрузите Nginx (`sudo systemctl reload nginx`) и убедитесь, что тестовый файл отдаётся по HTTP:

   ```bash
   sudo mkdir -p /var/www/certbot/.well-known/acme-challenge
   echo ok | sudo tee /var/www/certbot/.well-known/acme-challenge/test
   curl -fsS http://geoproof.example.com/.well-known/acme-challenge/test
   sudo rm -f /var/www/certbot/.well-known/acme-challenge/test
   ```

3. После успешной HTTP-проверки получите доверенный сертификат Let's Encrypt через webroot:

   ```bash
   sudo certbot certonly --webroot -w /var/www/certbot -d geoproof.example.com
   ```

4. **Только после того, как сертификаты созданы** в `/etc/letsencrypt/live/geoproof.example.com/`, скопируйте [`deploy/nginx-tls.example.conf`](deploy/nginx-tls.example.conf) в `/etc/nginx/sites-available/geoproof.conf`, замените `geoproof.example.com` на свой домен, включите сайт, проверьте `sudo nginx -t` и выполните `sudo systemctl reload nginx`.
5. Проверьте автоматическое продление сертификатов (systemd-таймер `certbot.timer` или cron с последующим `systemctl reload nginx`):

   ```bash
   sudo certbot renew --dry-run
   ```

### Проверка заголовков, MIME, CSP и 404

После запуска контейнера (и отдельно снаружи HTTPS reverse proxy) проверьте ответы:

```bash
# 1. Главная страница: security-заголовки, CSP, Referrer-Policy, Permissions-Policy, no-cache
curl -sSI http://127.0.0.1:8080/

# 2. Манифест: MIME application/manifest+json и no-cache
curl -sSI http://127.0.0.1:8080/manifest.webmanifest

# 3. Service Worker: JS MIME и no-cache
curl -sSI http://127.0.0.1:8080/sw.js

# 4. Отсутствующий JS в /assets/ и с query-параметрами: строго HTTP 404 (НЕ HTML!)
curl -sSI http://127.0.0.1:8080/assets/nonexistent.js
curl -sSI "http://127.0.0.1:8080/assets/nonexistent.js?v=1"
```

Ожидаемые значения (проверяйте также на внешнем `https://<ваш-домен>`):

- `/manifest.webmanifest`: `HTTP 200`, `Content-Type: application/manifest+json`, `Cache-Control: no-cache, must-revalidate`.
- `/`, `/index.html`, `/sw.js`, `/workbox-*.js`: `Cache-Control: no-cache, must-revalidate`.
- `/assets/<хеш>.js` и `/assets/<хеш>.css`: `Cache-Control: public, max-age=31536000, immutable`, корректный MIME (`text/javascript` / `application/javascript`, `text/css`).
- `/assets/nonexistent.js` и `/assets/nonexistent.js?v=1`: строго `HTTP 404`, без возврата HTML-оболочки.
- На всех ответах (включая `404`), без дублирования на прокси:
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `Permissions-Policy: camera=(self), geolocation=(self), microphone=()`
  - `Content-Security-Policy`:
    - без ключа: `connect-src 'self'` (без `https://api.geoapify.com`);
    - с ключом: `connect-src 'self' https://api.geoapify.com`.
- Заголовок `Clear-Site-Data` отсутствует.

## Повторное развёртывание и совместимый откат

1. **Сохраняйте постоянство идентификаторов**: при обновлениях **не меняйте** `origin` (схема, домен, порт), `id` манифеста (`/`) и имя базы IndexedDB (`geoproof`). Смена любого из них отделит или сделает недоступной локальную историю на телефонах.
2. **Тегируйте каждый выпуск перед обновлением**:

   ```bash
   # Сборка и тегирование нового выпуска с сохранением предыдущего образа
   GEOPROOF_IMAGE_TAG=v0.1.1 VITE_APP_BUILD=v0.1.1 docker compose build
   GEOPROOF_IMAGE_TAG=v0.1.1 docker compose up -d
   ```

   Фиксируйте для каждого тега образа поддерживаемую версию схемы IndexedDB (`DB_VERSION`).
3. **Безопасное обновление клиента**:
   - GeoProof использует единый механизм активации и перезагрузки на базе `workbox-window` в режиме отложенного обновления (`registerType: 'prompt'`), без второго автоматического обработчика перезагрузки на событие `controlling`.
   - При запуске обновления приём новых кадров синхронно блокируется в конвейере съёмки и в интерфейсе камеры до завершения перезагрузки или безопасной отмены.
   - Перед отправкой `SKIP_WAITING` контроллер проверяет занятость текущего и остальных окон через Web Locks (`geoproof:client`) и BroadcastChannel. Активная запись, кодирование, открытый выбор точности или несохранённый кадр в памяти не прерываются автоматической перезагрузкой.
   - Если другое окно занято или блокировку Web Locks получить не удалось, приложение откладывает обновление до отправки `SKIP_WAITING`. Если запрос уже отправлен, но смена контроллера не подтверждена за отведённое время, приложение снимает блокировку съёмки без принудительной перезагрузки.
   - При запуске, возврате в приложение, восстановлении сети и смене контроллера GeoProof проверяет HTML, JS и CSS в Cache Storage. При предупреждении о неполном кеше подключитесь к сети и в настройках нажмите «Восстановить офлайн-кеш». Эта операция не очищает IndexedDB.
   - **Известное ограничение.** Если при восстановлении HTML недоступен `/sw.js`, возможен ложный статус готовности. До работы без сети завершите сохранение кадров, выгрузите важные снимки и проверьте повторный запуск с отключённой сетью в том же контексте. Не очищайте данные сайта и не удаляйте PWA для восстановления кеша. Подробности приведены в [повторном аудите](docs/codex-fixes-round-2-review.md).
4. **Совместимый откат**:
   - Если схема IndexedDB **не менялась** между выпусками, откат выполняется запуском предыдущего тега образа (`GEOPROOF_IMAGE_TAG=v0.1.0 docker compose up -d --no-build`).
   - **Запрещён откат на версию, несовместимую с уже обновлённой схемой IndexedDB** (IndexedDB не поддерживает понижение версии схемы). В таком случае выпускайте **совместимый восстановительный релиз**, который умеет читать новую схему без сброса БД и без потери пользовательских JPEG.

## Документация проекта

- [ТЗ GeoProof MVP v3](GeoProof-Codex-MVP-v3.md)
- [Архитектура](docs/architecture.md)
- [Поэтапный план разработки и проверок](docs/development-plan.md)
- [Протокол испытаний на физических устройствах](docs/device-checklist.md)
