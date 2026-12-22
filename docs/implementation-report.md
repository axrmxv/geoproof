# Отчёт о реализации GeoProof MVP v3

## Локальная сборка от 22.12.2026

Версия приложения `0.1.0`, метка проверенной сборки `stamp-v3`, версия штампа `3`, база IndexedDB `geoproof` версии `1`. При обновлении HTTPS-стенда с `be9033b` до `211d509` в отдельном профиле Chromium побайтно совпали 10 из 10 тестовых JPEG. Они остались доступны офлайн.

После изменения поиска координат и шрифта штампа локально прошли 173 теста Vitest, 32 сценария Chromium и 4 выбранных сценария WebKit. Для геолокации использованы синтетические данные. Проверка на физическом телефоне остаётся открытой.

[Обзор 11 экранов](screenshots/stamp-v3/overview.png) · [Запуск и проверка](../README.md) · [Архитектура и изменения относительно ТЗ](architecture.md) · [Открытые задачи](development-plan.md)

### Как изменилось приложение

- При запуске, после ручной блокировки и после пяти минут в фоне нужен PIN. Начальный код `1234` можно сменить в настройках. Блокировка действует в браузере, файлы не шифруются.
- В верхней части камеры видны часы и состояние геопозиции. В момент спуска фиксируются местные дата и время со смещением UTC. Выключение «Геоданных» останавливает поиск позиции и убирает геоданные из новых фото. Ранее сохранённые JPEG остаются без изменений.
- Поиск адреса через DaData требует нового согласия. В обычном режиме запрос возможен после записи черновика. Для запросов при открытой камере предусмотрен отдельный переключатель «Адрес до съёмки». Сервер GeoProof передаёт координаты, ключ остаётся на сервере.
- В просмотрщике появились жесты и компактная панель действий. В галерее можно выбирать снимки, делиться ими, сохранять ZIP с исходными JPEG и по желанию добавлять [метаданные для автоматической обработки](stamp-recognition.md). Групповое удаление требует подтверждения.

### Что проверено

| Проверка | Результат |
|---|---|
| `npm run check` | ESLint, TypeScript, 168 тестов в 15 файлах и production-сборка прошли |
| Docker Compose и Nginx | Сборка прошла. В локальной и контейнерной сборках совпало имя ресурса `index-B-Uu_kx8.js`. Проверены заголовки, MIME, кеширование и ответы 404 |
| Playwright, Chromium | 31 из 31 сценария. В том числе 10 уникальных кадров, восстановление, обновление без потери истории, запуск офлайн, PIN, жесты, выбор и экспорт. После распаковки архива байты JPEG сверены с локальными оригиналами |
| Отдельный контейнер без ключа, Chromium | 2 из 2 сценариев. Поиск адреса недоступен, камера не зависит от ключа |
| Playwright, WebKit на Windows | 4 из 4 выбранных сценариев. Вход и смена PIN, блокировка после фона, первый экран и заголовки Nginx |
| DaData | Ответы имитировались. Для локального Vite проверены режимы разработки и просмотра сборки. В изолированном контейнере проверены путь, заголовки и тело запроса Nginx к имитации сервиса |
| Чтение [четырёх JPEG](stamp-recognition.md) | Поля верхнего штампа совпали с эталонами на синтетических кадрах. Для оценки целевой модели на реальных сценах этих данных недостаточно |

### Что остаётся проверить

- Пройти [протокол на Android и iPhone](device-checklist.md), включая установку, работу датчиков, экспорт через системное меню, передачу в Telegram и чтение JPEG у получателя.
- Проверить рабочий ключ DaData на тестовых координатах, ограничения прокси и условия распространения JPEG с адресами. Наличие настройки в `/geocoder/status` не подтверждает принятие ключа сервисом.
- Проверить переход с версии стенда на текущую сборку. Отдельно воспроизвести пограничные случаи восстановления кеша и отзыва согласия из [плана](development-plan.md).
- Разобрать 15 предупреждений полного аудита npm, включая 3 критических. После обновления `fflate` до `0.8.4` аудит `npm audit --omit=dev` не выявил уязвимостей зависимостей приложения.

---

## Архив первоначального MVP от 21.12.2026

Ниже сохранён отчёт на дату первой реализации. Упоминания Geoapify, браузерного ключа и прежних кнопок относятся к этой версии. Для текущей настройки используйте [README](../README.md).

**Дата:** 21.12.2026  
**Версия приложения:** `0.1.0` (`package.json`, `package-lock.json` зафиксированы)  
**Версия схемы IndexedDB:** `geoproof` v1  
**Основание:** [ТЗ MVP v3](../GeoProof-Codex-MVP-v3.md), [архитектура](architecture.md), [план разработки](development-plan.md), [аудит Gemini Neon (§5)](gemini-neon-review-report.md), [AGENTS.md](../AGENTS.md).

> **Важная оговорка о достоверности данных.** Показания часов и геопозиции устройства сами по себе не гарантируют подлинность события. GeoProof фиксирует значения, предоставленные устройством в момент спуска, и наносит их в пиксели JPEG локально.

---

## 1. Статус и границы выполненного

Реализованы этапы 1–8 плана разработки в полном соответствии с ТЗ v3 и автоматическая часть этапа 9 (приёмка на эмулированных браузерах и живых Docker/Nginx-контейнерах).

- **Запланировано и реализовано:** клиентское PWA-приложение (3 экрана: «Камера», «Галерея», «Настройки»), локальное хранилище IndexedDB, конвейер захвата/восстановления/квоты, пиксельный штамп JPEG `0.92`, опциональный адаптер Geoapify Free, ручной и системный экспорт, Workbox precache и безопасное обновление без потери кадра, многоэтапный Docker + Nginx + Compose, инструкции эксплуатации в [README.md](../README.md), модульные, интеграционные, RTL и E2E-тесты.
- **Проверено автоматически:** `eslint`, `tsc -b --noEmit`, Vitest (99 тестов), production `vite build`, сборка и запуск Docker/Nginx-контейнеров без ключа и с синтетическим ключом, Playwright E2E на Chromium (против обоих живых контейнеров) и поддерживаемые сценарии на Windows WebKit.
- **Осталось непроверенным (открыто для владельца):** испытания на физических телефонах Android Chrome и iPhone Safari по [протоколу устройств](device-checklist.md), замеры производительности PNG против JPEG `0.98` и реального `clock skew` на телефонах, проверка живого браузерного ключа Geoapify с ограничениями Origin/Referer на HTTPS-домене, юридическая сверка условий распространения отдельных JPEG с адресом Geoapify Free перед публикацией, внешнее развёртывание на сервере.

---

## 2. Что реализовано

### 2.1. Архитектура и ключевые модули

| Область | Файлы | Реализованное поведение |
|---|---|---|
| Контракты и пороги | `src/types/geoproof.ts`, `src/config/constants.ts` | Единые типы и пороги: `MAX_POSITION_AGE_MS = 30000`, `MAX_FUTURE_SKEW_MS = 0` (строго 0 мс), `MAX_GOOD_ACCURACY_M = 50`, `MAX_LONG_SIDE_PX = 2560`, `FINAL_JPEG_QUALITY = 0.92`, `DRAFT_MIME_TYPE = 'image/png'`, `MAX_QUEUE_SIZE = 3`, `GEOAPIFY_TIMEOUT_MS = 2000`, лимит пакета `10` файлов / `40 МБ`. |
| Время и позиция | `src/capture/time.ts`, `src/capture/position.ts` | Единый экземпляр `Date` для штампа, имени `GeoProof_YYYYMMDD_HHmmss_SSS.jpg`, `localDateKey` и `utcOffsetMinutes` (без `-0`). Строгая проверка возраста `0–30000 мс`, отклонение `-1 мс`, допустимость реальных нулей `(0, 0, 0)`, порог `50 м`. |
| Холст и пиксельный штамп | `src/imaging/canvas-pool.ts`, `src/imaging/stamp-layout.ts`, `src/imaging/renderer.ts` | Один полноразмерный холст на окно (`SingleCanvasPool`) с обязательным `width = height = 0` в `finally`; масштабирование до `≤2560 px` и `≤16 777 216 px²` за один `drawImage` без промежуточного холста и без увеличения. Матрица всех 4 вариантов штампа, системные шрифты, перенос/обрезка адреса с приоритетом `город, улица, дом`, лимит высоты подложки `≤28%`, компактная подпись источников только при полученном адресе. Итоговый JPEG `0.92` и миниатюра `≤420 px` (`0.8`) из готового кадра, закрытие `ImageBitmap`. |
| Хранилище и конкурентность | `src/storage/db.ts`, `src/storage/locks.ts` | IndexedDB `geoproof` v1 через `idb`: `drafts`, `photos` (составной индекс `by_captured_at_id` по `[capturedAtEpochMs, id]` и `by_local_date`), `images`, `thumbnails`, `settings`. Транзакция A (`putDraft`) и атомарная транзакция B (`commitPhotoFromDraft`). Web Locks `geoproof:draft:<id>` захватываются до A и удерживаются до финализации/отказа; при восстановлении `ifAvailable: true`. Реализована fallback-аренда (`leaseTabId`, `leaseToken`, `leaseExpiresAt`) и `CrossTabSync` (`BroadcastChannel`). |
| Платформа и приватность | `src/platform/geoapify.ts`, `export.ts`, `camera.ts`, `geolocation.ts`, `environment.ts`, `storage-info.ts` | Прямой GET к Geoapify (`lang=ru`, `limit=1`, `format=json`, `cache: 'no-store'`, `credentials: 'omit'`, таймаут `2 с` включая чтение JSON, без логирования URL/ключа/координат/тела). Экспорт: `navigator.share({ files })` строго без `title`/`text`/`url` и без предшествующего `await`, `AbortError` не ошибка, fallback `<a download>` с отложенным `revokeObjectURL` и ручное сохранение `<img>` для iOS standalone. Детект Android/iOS/standalone/In-App Browser/HTTPS. |
| Конвейер и PWA | `src/capture/pipeline.ts`, `src/pwa/updater.ts` | Синхронный захват до первого `await`, очередь до 3 кадров, замороженный кадр при низкой точности / отсутствии позиции (сброс в фоне), отзыв согласия между окнами с отменой `AbortController`, восстановление черновиков без сети, режим `dbUnavailable` (съёмка в память без Geoapify), обработка `QuotaExceededError` (экспорт / повтор / подтверждённый отказ с удалением только своего черновика). Контроллер SW в режиме `prompt` с координацией `geoproof:client` / `geoproof:busy` и `BroadcastChannel` без принудительной перезагрузки не-инициатора. |
| Интерфейс (русский) | `src/features/camera/*`, `src/features/gallery/*`, `src/features/settings/*`, `src/app/*`, `src/styles/global.css` | Первый экран с установкой (скрыт в standalone), предупреждением iOS о раздельной истории и 7-дневной очистке Safari ITP и подсказкой для In-App Browser. Видоискатель `object-fit: contain` без скрытой обрезки, `100dvh`, `safe-area`, кнопка спуска `80×80 CSS px`, цели `≥48 CSS px`, ландшафт и портрет. Галерея с группировкой по датам, постраничной загрузкой без чтения полноразмерных Blob, зумом `1×/2×/3×`, листанием, ссылками OSM/Geoapify только при полученном адресе и подтверждением удаления. Настройки с оценкой хранилища, `persist()`, пакетным экспортом и версиями. |
| PWA и развёртывание | `vite.config.ts`, `public/icons/*`, `Dockerfile`, `compose.yaml`, `deploy/*`, `README.md` | Оригинальные иконки (`192`, `512`, `maskable 512`, `apple-touch-icon 180`, `favicon.svg`), стабильный `id: "/"`, Workbox precache всех 14 ресурсов оболочки, `navigateFallbackDenylist` для `/assets/` и файлов с расширением, `runtimeCaching: []`. Многоэтапный `Dockerfile` (`node:22-alpine` → `nginx:1.27-alpine`), `read_only: true` + `tmpfs`, динамический `CSP` (`connect-src`) через `deploy/generate-headers.mjs`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `nosniff`, строгий `404` для отсутствующего JS. |

### 2.2. Уточнения технических решений в ходе реализации

1. **Обновление `@playwright/test` с `1.52.0` до `1.66.1`:** в среде установлен Node.js `v24.16.0`; тестовый раннер Playwright `1.52.0` зависал при инициализации под Node 24. Обновление до `1.66.1` (зафиксировано в `package.json` и `package-lock.json`) полностью решило проблему.
2. **Генерация `security-headers.inc` через `deploy/generate-headers.mjs`:** вместо подстановки `${VITE_GEOAPIFY_API_KEY}` в строке `RUN` Dockerfile используется отдельный Node-скрипт, благодаря чему BuildKit не интерполирует значение ключа в лог шага сборки.
3. **Устранение дублей в precache Workbox (`vite.config.ts`):** так как `globPatterns` уже включает иконки и манифест, `includeAssets` оставлен пустым — итоговый precache содержит 14 уникальных записей без повторов.
4. **Правка ширины боковой кнопки «Настройки» в `CameraScreen.module.css`:** при визуальном осмотре мобильного скриншота `390×844` обнаружено подрезание текста «Настройки» в квадрате `56×56 px`; заменено на `min-width: 76px; padding: 0 10px; white-space: nowrap;`.
5. **Полифил `Blob`/`File` из `node:buffer` в `tests/setup.ts`:** `jsdom` создаёт несовместимый с Node `structuredClone` объект `Blob`, из-за чего `fake-indexeddb` обнулял `cleanBlob` до `{}`. Использование стандартных `Blob`/`File` из `node:buffer` в тестовом окружении Vitest воспроизводит браузерное поведение IndexedDB (проверено также в реальном Chromium).

---

## 3. Покрытие всех 13 замечаний аудита

| ID | Реализация и проверка | Статус |
|---|---|---|
| **P1-1** | Масштабирование `≤2560 px` и `≤16 777 216 px²` за 1 `drawImage`, `SingleCanvasPool` с `width=height=0`, формат черновика `PNG`. Проверено в `tests/unit/imaging.test.ts` и Chromium E2E (10 кадров). Замер PNG vs JPEG `0.98` на iPhone/Android открыт. | Реализовано; автотесты пройдены; физ. замер открыт |
| **P1-2** | Web Locks `geoproof:draft:<id>` до Tx A + `ifAvailable: true` в `recoverDrafts` + fallback-аренда. Проверено в `tests/integration/storage.test.ts`, `pipeline.test.ts` и Chromium E2E (два окна + задержка Geoapify 1,2 с). | Реализовано и проверено |
| **P1-3** | `prompt`-обновление, `geoproof:client`/`geoproof:busy` + `BroadcastChannel`, запрет автоперезагрузки не-инициатора, полное предкеширование без lazy-чанков, `onversionchange`/`blocked`. Проверено в Chromium E2E (A → B с 2 вкладками). | Реализовано и проверено |
| **P1-4** | При `QuotaExceededError` в A/B кадр и JPEG остаются в памяти, доступны «Экспортировать», «Повторить запись» и «Не сохранять этот кадр» с подтверждением и удалением только своего черновика. Проверено в `pipeline.test.ts` и `camera-screen.test.tsx`. | Реализовано и проверено |
| **P1-5** | Проверка `readyState >= 2`, `paused/ended`, `track.readyState === 'live' && !muted`, `orientationchange`/`resize`, `visibilitychange` + `pagehide`, `viewport-fit=cover`, раздельные подсказки разрешений для Chrome, Safari и iOS standalone. Проверено в `camera-screen.test.tsx`. | Реализовано; автотесты пройдены; физ. устройства открыты |
| **P1-6** | Строгий порог `MAX_FUTURE_SKEW_MS = 0` (`-1 мс` отклоняется), диагностический `receivedAtEpochMs` без подмены `position.timestamp`. Проверено в `position.test.ts`. Замер реального `clock skew` открыт. | Реализовано; автотесты пройдены; физ. замер открыт |
| **P1-7** | `navigator.share({ files })` строго без `title`/`text`/`url`, лимит `10` файлов / `40 МБ`, двухшаговая подготовка, `AbortError` без ошибки, поштучный fallback, `ManualIosSaveModal` для iOS standalone, отложенный `revokeObjectURL`. Проверено в `export.test.ts`, `gallery-screen.test.tsx`, Chromium E2E. | Реализовано; автотесты пройдены; физ. экспорт открыт |
| **P1-8** | `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `X-Content-Type-Options: nosniff`, динамический `CSP`, Workbox `navigateFallbackDenylist`, отсутствие логов с ключом/координатами. Проверено в `geoapify.test.ts` и E2E на живых Docker/Nginx-контейнерах (Chromium и WebKit). | Реализовано и проверено |
| **P1-9** | Все 4 варианта матрицы штампа (при `position = null` только «Геопозиция недоступна»), атрибуция в JPEG только при полученном адресе, полные ссылки OSM/Geoapify в UI, высота подложки `≤28%`. Проверено в `stamp-layout.test.ts` на 4 разрешениях. Юр. сверка тарифа для отдельных JPEG перед релизом открыта. | Реализовано; автотесты пройдены; сверка лицензии открыта |
| **P2-1** | Предупреждение iOS о раздельной истории и 7-дневной очистке Safari, In-App Browser, HTTP (`isSecureContext === false`), Настройки и восстановление черновика при A → B. Проверено в `environment.test.ts`, `camera-screen.test.tsx`, `settings-screen.test.tsx`, Chromium E2E. | Реализовано и проверено |
| **P2-2** | Единый `Date` в `captureTimestamp` и составной индекс `by_captured_at_id` (`[capturedAtEpochMs, id]`). Проверено в `time.test.ts` и `storage.test.ts` (одинаковый timestamp на границе страниц). | Реализовано и проверено |
| **P2-3** | Явный диалог/действие съёмки без координат и сброс неподтверждённого пробного кадра (`cancelPendingCapture`) в фоне. Проверено в `camera-screen.test.tsx`. | Реализовано и проверено |
| **P2-4** | Цели касания `≥48×48 CSS px`, возврат фокуса, `aria-live`, деградация при отказе `indexedDB.open()` (съёмка в память без Geoapify). Проверено в `pipeline.test.ts`, `camera-screen.test.tsx`, `gallery-screen.test.tsx`, Chromium E2E. | Реализовано и проверено |

---

## 4. Как запустить проект

Подробная инструкция и сценарии эксплуатации зафиксированы в [README.md](../README.md). Краткие команды:

```bash
npm ci
npm run dev           # локальная разработка
npm run check         # lint + typecheck + vitest + production build
npm run preview       # просмотр production-сборки на http://127.0.0.1:4173
docker compose up --build -d   # запуск production-контейнера Nginx на 127.0.0.1:8080
```

---

## 5. Результаты выполненных проверок (финальный прогон)

Все проверки ниже выполнены на итоговом состоянии кода **21.12.2026** (Node `v24.16.0`, npm `11.17.0`, Docker `29.10.1`, Playwright `1.66.1`):

| Проверка | Команда / контур | Результат |
|---|---|---|
| Линтинг | `npm run lint` (`eslint .`) | **Пройдено:** 0 ошибок, 0 предупреждений |
| Типы TypeScript strict | `npm run typecheck` (`tsc -b --noEmit`) | **Пройдено:** 0 ошибок (включая `src/`, `tests/`, `e2e/`) |
| Модульные, интеграционные и RTL-тесты | `npm run test` (`vitest run`) | **Пройдено:** 12/12 файлов, **99/99 тестов** |
| Production-сборка PWA | `npm run build` (`tsc -b && vite build`) | **Пройдено:** `dist/sw.js`, precache 14 записей (`421.18 KiB`), без незакешированных чанков |
| Валидация Compose и Docker-сборка | `docker compose config -q`; `docker build` (`geoproof:test-nokey` и `geoproof:test-withkey`) | **Пройдено:** `nginx -t` внутри образа OK; ключ не попадает в конфиг и логи BuildKit |
| HTTP-проверка живых контейнеров | `--read-only` + `tmpfs` на `127.0.0.1:18081/18082` | **Пройдено:** `CSP` (`connect-src` без/с `api.geoapify.com`), `Permissions-Policy`, `Referrer-Policy: strict-origin-when-cross-origin`, `nosniff`, MIME `application/manifest+json`, `Cache-Control`, `404` для `/assets/nonexistent.js`, `/assets/nonexistent.js?v=1`, `/missing.css` |
| Playwright E2E — Chromium vs `geoproof:test-nokey` | `playwright test --project=chromium` (`E2E_EXPECT_GEOAPIFY=0`) | **Пройдено: 7/7** (13.1 с): 10 уникальных кадров + декодирование JPEG и штампа + скачивание (SHA-256) + отмена `share` + SW + холодный офлайн + удаление + 0 утечек в сеть; восстановление черновика; два окна Web Locks; локальный режим без ключа; портрет/ландшафт и цели ≥48 px; обновление A → B (блокировка при 2 вкладках, побайтная целостность SHA-256, восстановление черновика, офлайн на B); заголовки/CSP/404 до и после SW |
| Playwright E2E — Chromium vs `geoproof:test-withkey` | `playwright test e2e/concurrency-and-geocoder.spec.ts e2e/update-and-container.spec.ts --project=chromium` (`E2E_EXPECT_GEOAPIFY=1`) | **Пройдено: 6/6** (10.9 с): включая задержку Geoapify 1200 мс в двух окнах, отзыв согласия из второй вкладки с отменой активного запроса и `CSP` с `https://api.geoapify.com` |
| Playwright E2E — WebKit 27.2 (Windows WinCairo) vs `geoproof:test-nokey` | `playwright test --project=webkit -g "геокодер Geoapify\|заголовки безопасности"` | **Пройдено: 2/2** (2.4 с): локальный режим без ключа, заголовки Nginx, `CSP`, `MIME`, `404` до и после активации Service Worker |

---

## 6. Ограничения среды и открытые риски для владельца

1. **Ограничения Windows-сборки Playwright WebKit (WinCairo):**
   - В Windows-сборке Playwright WebKit 27.2 не реализован `HTMLCanvasElement.prototype.captureStream()` (`hasCaptureStream: false`) и эфемерный контекст возвращает `UnknownError: Error preparing Blob/File data to be stored in object store` при записи `Blob` в IndexedDB. Поэтому сквозные сценарии с синтетическим видеопотоком и записью Blob в IDB были полностью прогнаны в Chromium, а в WebKit подтверждены оболочка, Service Worker, CSP, MIME и `404`. Полноценную проверку WebKit/Safari необходимо выполнить на физическом iPhone.
2. **Физические устройства (Android Chrome и iPhone Safari):**
   - Автоматические проверки эмулятора **не заменяют** испытания на реальных телефонах. Открыт весь [протокол испытаний](device-checklist.md) (пп. 1–14 и таблица замеров этапов 2–3):
     - установка по доверенному HTTPS и запуск с иконки (отдельно от вкладки);
     - фактическое разрешение камеры, поворот, сворачивание/звонок, восстановление разрешений в iOS standalone;
     - фактический `clock skew` (`Date.now() - position.timestamp`) при строгом пороге `0 мс`;
     - замеры времени кодирования и размера `PNG`-черновика в серии из 10 кадров (критерий перехода к сравнительному тесту `JPEG 0.98`: `>300 мс` или `>5 МБ`);
     - реальное место сохранения при `navigator.share({ files })` и ручном сохранении на iOS standalone, а также читаемость штампа в JPEG у получателя без GeoProof.
3. **Geoapify Free и эксплуатация:**
   - Живой браузерный ключ Geoapify не использовался (в контейнере `withkey` проверялась сборка с синтетической строкой и перехватом маршрута). Перед включением адресов в production необходимо проверить работу реального ключа с ограничениями HTTP Referer / Origin на боевом HTTPS-домене и завершить юридическую сверку достаточности компактной подписи `© OpenStreetMap contributors · Geoapify` для отдельно распространяемых JPEG.
   - В `npm audit` отмечены уязвимости в транзитивных dev-зависимостях (не попадают в статический бандл `dist/`, используемый в Nginx). При обновлении инструментов стоит пересобрать `package-lock.json` с повторным прогоном `npm run check`.
