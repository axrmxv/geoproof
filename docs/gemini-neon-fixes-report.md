# Отчёт об исправлении дефектов GeoProof после независимого аудита Codex

Дата: 21.12.2026 · Базовый коммит: `03dd506` (`main`) · Основания: [отчёт Codex](codex-implementation-review.md), [поручение на исправления](gemini-neon-fixes.md), [ТЗ MVP v3](../GeoProof-Codex-MVP-v3.md), [архитектура](architecture.md), [план разработки](development-plan.md).

## Итог

Все **7 воспроизведённых дефектов** из отчёта Codex, предупреждения React `act()` и замечания к документации/тестам устранены, закреплены детерминированными регрессионными тестами (unit, integration и E2E Playwright) и проверены на production-сборках (локально и в контейнерах Docker/Nginx без ключа и с синтетическим ключом Geoapify). Исходный [отчёт Codex](codex-implementation-review.md) сохранён без изменений.

- `npm run check` (`eslint`, `tsc -b --noEmit`, `vitest run`, `vite build`): **PASS** — `14/14` файлов, `140/140` тестов, **0 предупреждений React `act()`**, **0 сообщений в stderr**.
- **Docker / Nginx**: `docker compose config -q`, сборки двух образов (без ключа и с синтетическим ключом), `nginx -t` и запуск с `read_only: true` + `tmpfs` + `no-new-privileges` — **PASS**.
- **Playwright Chromium (Docker, без ключа, `E2E_EXPECT_GEOAPIFY=0`)**: **19/19 PASS** (0 failed, 0 skipped).
- **Playwright Chromium (Docker, синтетический ключ, `E2E_EXPECT_GEOAPIFY=1`)**: **19/19 PASS** (0 failed, 0 skipped).
- **Playwright WebKit на Windows (Docker, без ключа)**: **3 PASS**, **11 SKIPPED**, **5 FAILED** — сбои и пропуски обусловлены ограничениями движка Playwright WebKit на Windows (отсутствие `canvas.captureStream` и сбой записи `Blob` в IndexedDB), не являющимися дефектами приложения.
- **Переход `03dd506` → исправленная сборка → совместимый откат `03dd506`** на одном локальном origin с разными JS-бандлами (`index-DaxTudWL.js` → `index-BEhxOvs4.js` → `index-DaxTudWL.js`): **PASS** (10 уникальных JPEG + 1 прерванный черновик + офлайн-снимок = 12 JPEG, побайтное совпадение SHA-256, 0 запросов Geoapify).
- **Открытые проверки**: испытания на физических телефонах Android Chrome и iPhone Safari по [протоколу устройств](device-checklist.md) на доверенном HTTPS-стенде и юридическая проверка условий распространения отдельных JPEG при работе с реальным ключом Geoapify.

---

## Организация работы

Работы распределены между пятью специализированными агентами с непересекающимися зонами владения файлами:

1. **Core Pipeline & PWA Engineer** — дефекты 1, 3, 4, 5, 7 и структурная часть дефекта 6 (`src/imaging/canvas-pool.ts`, `src/storage/locks.ts`, `src/storage/consent.ts`, `src/capture/pipeline.ts`, `src/pwa/updater.ts`, `src/app/App.tsx`, `src/features/camera/CameraScreen.tsx`).
2. **Export & Screens Engineer** — дефект 2, UI статусов офлайн/ошибок согласия и альбомная компоновка полноэкранного просмотра (`src/platform/export.ts`, `src/features/gallery/GalleryScreen.tsx`, `src/features/gallery/GalleryScreen.module.css`, `src/features/settings/SettingsScreen.tsx`, `src/features/settings/SettingsScreen.module.css`).
3. **Mobile Layout & Docs Engineer** — дефект 6 в CSS (`src/styles/global.css`, `src/app/App.module.css`, `src/features/camera/CameraScreen.module.css`) и актуализация `README.md`, `deploy/nginx-tls.example.conf`.
4. **Unit & Integration Test Engineer** — устранение `act()` и детерминированные модульные/интеграционные регрессионные тесты (`tests/`).
5. **E2E Regression Engineer** — детерминированный сквозной набор регрессий Playwright (`e2e/regressions.spec.ts`, `e2e/helpers/synthetic-device.ts`).

Для сравнения «до/после» без сброса рабочей копии эталонные сборки коммита `03dd506` (без ключа и с синтетическим ключом) были собраны до внесения правок во временный каталог и использованы для воспроизведения дефектов, снятия сравнительных скриншотов и испытания перехода `A → B → A`.

---

## Разбор исправлений по пунктам 1–7

### 1. Потеря снимка при обновлении PWA

- **Причина**:
  1. Сгенерированный клиент `virtual:pwa-register` (`vite-plugin-pwa@1.0.0`, `dist/client/build/register.js`) игнорировал аргумент `false` у `updateSW(false)` и регистрировал собственный автоматический `window.location.reload()` на событие `controlling`, обходя проверки занятости в `SwUpdateController`.
  2. Во время `isUpdating` блокировались только кнопки баннера, тогда как кнопка спуска и `CapturePipeline.captureFromVideo()` продолжали принимать новые кадры.
  3. `waitForControllerChange()` возвращал одинаковый `Promise<void>` как при реальной смене контроллера, так и по таймауту 5 с, из-за чего таймаут приводил к перезагрузке страницы.
- **Решение**:
  - Полностью удалён `virtual:pwa-register`; в [`src/pwa/updater.ts`](../src/pwa/updater.ts) напрямую используется `Workbox` из `workbox-window` (`/sw.js`, `{ scope: '/' }`) без каких-либо автоматических обработчиков `reload` на `controlling` / `controllerchange`.
  - Введён единый управляемый путь активации: `requestUpdate()` **синхронно** до первого `await` вызывает `onUpdateLockChange(true)` → `pipeline.setUpdateInProgress(true)`, немедленно блокируя спуск в UI (`CameraScreen.canCapture`) и в самом `CapturePipeline.captureFromVideo()` (`'rejected-busy'`).
  - Если спуск принят первым (включая захват PNG, очередь, рендер, диалог точности или модал сбоя хранения), `pipeline.isBusy()` возвращает `true` и `requestUpdate()` откладывает обновление без отправки `SKIP_WAITING`.
  - `waitForControllerChange()` возвращает различаемый результат `'changed' | 'timeout'`. При `'timeout'`, занятом втором окне, отсутствии Web Locks или локальной занятости страница **не перезагружается**, восстанавливается shared-блокировка `geoproof:client`, снимается `isUpdateInProgress` и пользователь может продолжить съёмку.
- **Изменённые файлы**: [`src/pwa/updater.ts`](../src/pwa/updater.ts), [`src/capture/pipeline.ts`](../src/capture/pipeline.ts), [`src/app/App.tsx`](../src/app/App.tsx), [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx), [`src/types/geoproof.ts`](../src/types/geoproof.ts).
- **Регрессионные тесты**:
  - Unit: [`tests/unit/updater.test.ts`](../tests/unit/updater.test.ts) (8 тестов на дефект 1), [`tests/unit/camera-screen.test.tsx`](../tests/unit/camera-screen.test.tsx).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — группа «Регрессия 1» (`1a`–`1d`: `SKIP_WAITING` +900 мс и PNG +3 с в обоих порядках, диалог точности, таймаут без `controllerchange`).
- **До исправления (`03dd506`)**: `1a` и `1d` **упали** — кнопка спуска оставалась активной (`enabled`) во время `isUpdating`, происходила неконтролируемая перезагрузка.
- **После исправления**: `1a`, `1b`, `1c`, `1d` — **PASS**; все 8 unit-тестов — **PASS**.

### 2. Лишнее фото в пакете экспорта

- **Причина**: в `GalleryScreen` и `SettingsScreen` асинхронная подготовка пакета (`handlePrepareBatch`) после завершения отложенных чтений `db.getImageBlob()` безусловно записывала устаревший `PreparedExport` и поштучный fallback-список в состояние, даже если выбор снимков изменился, один из файлов был снят, заменён другим при том же количестве или удалён. `handleShareBatch` не сверял точный набор ID перед вызовом `navigator.share`.
- **Решение**:
  - В [`src/platform/export.ts`](../src/platform/export.ts) добавлены `buildSelectionKey(ids)` и `isPreparedExportMatching(prepared, currentIds)`, а `PreparedExport` хранит точный упорядоченный список `photoIds` и `selectionKey`.
  - В [`src/features/gallery/GalleryScreen.tsx`](../src/features/gallery/GalleryScreen.tsx) и [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx) добавлены монотонный счётчик версий подготовки (`prepVersionRef`), синхронная актуализация ключа выбора (`selectedIdsKeyRef`) и немедленная инвалидация при любом изменении выбора, удалении фото, смене `galleryRevision`, выходе из режима выбора и размонтировании.
  - После каждого `await db.getImageBlob()` и перед записью состояния проверяются `prepVersionRef` и `selectedIdsKeyRef`; отсутствие любого Blob прерывает подготовку ошибкой вместо тихого несоответствия.
  - `handleShareBatch` **синхронно** (без предварительного `await`, сохраняя transient user activation для `navigator.share({ files })`) сверяет `isPreparedExportMatching(preparedBatch, liveSelectedIds)`. Поштучный fallback-список также привязан к `selectionKey` и точным `photoId`.
- **Изменённые файлы**: [`src/platform/export.ts`](../src/platform/export.ts), [`src/features/gallery/GalleryScreen.tsx`](../src/features/gallery/GalleryScreen.tsx), [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx), [`src/types/geoproof.ts`](../src/types/geoproof.ts).
- **Регрессионные тесты**:
  - Unit: [`tests/unit/gallery-screen.test.tsx`](../tests/unit/gallery-screen.test.tsx) (5 регрессионных тестов), [`tests/unit/settings-screen.test.tsx`](../tests/unit/settings-screen.test.tsx) (5 регрессионных тестов).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — группа «Регрессия 2» (детерминированный гейт на `IDBObjectStore.prototype.get` для `images` в Галерее и Настройках: снятие одного фото, замена `[p1, p2] → [p1, p3]`, снятие всего выбора и поштучный fallback).
- **До исправления (`03dd506`)**: тест «Регрессия 2» **упал** — после снятия `photo1` во время чтения появилась кнопка «Поделиться / Сохранить» для устаревшего пакета из 2 файлов.
- **После исправления**: все 10 unit-тестов и E2E «Регрессия 2» — **PASS** (`navigator.share` получает строго актуальный файл).

### 3. Передача координат после отключения адреса

- **Причина**:
  1. В `App.tsx` ошибка записи `db.saveSettings({ addressEnabled: false })` (например, `QuotaExceededError`) молча подавлялась; при перезапуске читалось старое согласие `true` из IndexedDB и отправлялся запрос в Geoapify.
  2. При недоступном `BroadcastChannel` отзыв согласия во втором окне не доходил до первого окна, а `CapturePipeline` не перепроверял сохранённое согласие перед отправкой HTTP-запроса.
- **Решение**:
  - Создан модуль [`src/storage/consent.ts`](../src/storage/consent.ts) с независимым локальным маркером запрета в `localStorage` (`geoproof:address-consent-v1` с флагом `forceDisabled` и меткой времени).
  - Отзыв согласия немедленно выключает передачу в памяти, прерывает активные запросы через `AbortController`, помечает очередь `addressRevoked = true`, записывает `forceDisabled: true` в `localStorage` (что также рассылает событие `storage` другим окнам без `BroadcastChannel`) и пытается записать `false` в IndexedDB. При ошибке записи в БД пользователю показывается явное предупреждение (`role="alert"`) с кнопкой «Повторить сохранение настройки», а после перезапуска `resolveEffectiveAddressConsent()` сохраняет передачу выключенной и пытается дописать `false` в БД.
  - Включение согласия (`enabled: true`) подтверждается **только после завершения транзакции** `db.saveSettings({ addressEnabled: true })`; при ошибке сохранения передача остаётся выключенной. При неопределённом состоянии (ошибка чтения БД) передача всегда выключена.
  - В [`src/app/App.tsx`](../src/app/App.tsx) добавлены подписка на `window` `'storage'`, перепроверка на `visibilitychange` (`visible`) и версионирование переключений (быстрое выключение всегда побеждает незавершённое включение).
  - В [`src/capture/pipeline.ts`](../src/capture/pipeline.ts) непосредственно перед каждым запросом `reverseGeocode` выполняется `verifyAddressConsent()` по общему хранилищу; при отзыве отправляется **0 запросов**, UI переключается в `false` через `onConsentRevoked`, а кадр сохраняется со статусом `disabled`. Восстановление черновиков никогда не обращается к Geoapify.
- **Изменённые и созданные файлы**: [`src/storage/consent.ts`](../src/storage/consent.ts) (новый), [`src/app/App.tsx`](../src/app/App.tsx), [`src/capture/pipeline.ts`](../src/capture/pipeline.ts), [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx), [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx), [`src/features/settings/SettingsScreen.module.css`](../src/features/settings/SettingsScreen.module.css).
- **Регрессионные тесты**:
  - Integration/Unit: [`tests/integration/regressions.test.ts`](../tests/integration/regressions.test.ts) (4 теста), [`tests/unit/camera-screen.test.tsx`](../tests/unit/camera-screen.test.tsx), [`tests/unit/settings-screen.test.tsx`](../tests/unit/settings-screen.test.tsx).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — группа «Регрессия 3» (`3A`: `QuotaExceededError` на `settings` + перезагрузка → 0 запросов → повторное явное включение работает; `3B`: отзыв из окна 2 при отключённом `BroadcastChannel` → 0 запросов) и [`e2e/concurrency-and-geocoder.spec.ts`](../e2e/concurrency-and-geocoder.spec.ts) (отмена активного запроса и игнорирование позднего ответа).
- **До исправления (`03dd506`)**: оба сценария `3A` и `3B` **упали** — после отзыва уходили запросы к `api.geoapify.com`.
- **После исправления**: `3A`, `3B` и все интеграционные тесты — **PASS** (**0 запросов** после отзыва; нормальное определение адреса после нового явного согласия).

### 4. Пропущенные нажатия спуска

- **Причина**: `SingleCanvasPool` не уведомлял подписчиков об изменении занятости, а `PipelineState.isCapturingCanvas` отражал только этап захвата PNG. Во время последующего рендера итогового JPEG (например, 900 мс) единственный полноразмерный холст был занят, но кнопка спуска оставалась активной, `captureFromVideo()` возвращал `'rejected-busy'`, а `CameraScreen` молча игнорировал этот исход.
- **Решение**:
  - В [`src/imaging/canvas-pool.ts`](../src/imaging/canvas-pool.ts) добавлен `subscribe(listener: (busy: boolean) => void)` с синхронным уведомлением при захвате (`0 → 1`) и освобождении (`1 → 0`) холста.
  - В [`src/capture/pipeline.ts`](../src/capture/pipeline.ts) добавлено поле состояния `isCanvasBusy`, синхронизированное с `SingleCanvasPool`.
  - В [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx) `canCapture` учитывает `!pipelineState.isCanvasBusy`; во время рендера отображается статус «Обрабатываем кадр…», а при любом получении `'rejected-busy'` / `'rejected-not-ready'` показывается явное уведомление (кадр не проглатывается молча и не подменяется более поздним).
- **Изменённые файлы**: [`src/imaging/canvas-pool.ts`](../src/imaging/canvas-pool.ts), [`src/capture/pipeline.ts`](../src/capture/pipeline.ts), [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx), [`src/types/geoproof.ts`](../src/types/geoproof.ts).
- **Регрессионные тесты**:
  - Integration/Unit: [`tests/integration/regressions.test.ts`](../tests/integration/regressions.test.ts), [`tests/unit/camera-screen.test.tsx`](../tests/unit/camera-screen.test.tsx).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — группа «Регрессия 4» (задержка `toBlob('image/jpeg')` на 900 мс: спуск блокируется на время рендера, переключение кадра/GPS не даёт скрытого захвата, второй принятый кадр точно соответствует моменту второго нажатия по цвету и координатам).
- **До исправления (`03dd506`)**: «Регрессия 4» **упала** — кнопка спуска оставалась `enabled` во время 900 мс рендера JPEG.
- **После исправления**: все unit/integration и E2E «Регрессия 4» — **PASS**.

### 5. Отказ Web Locks (`SecurityError` на `geoproof:draft:*`)

- **Причина**: в `CapturePipeline.processAcceptedCapture()`, `retryFailure()` и `recoverDrafts()` вызов `acquireDraftLock()` выполнялся без перехвата ошибок. При доступном `navigator.locks`, но отклонении `navigator.locks.request('geoproof:draft:*')` с `SecurityError`, возникало необработанное отклонение промиса (`unhandledrejection`), элемент навечно оставался в `queuedItems` («Сохраняем… (1/3)»), снимок не записывался и не предлагался для экспорта.
- **Решение**:
  - В [`src/storage/locks.ts`](../src/storage/locks.ts) исключены висячие необработанные отклонения внутри `acquireWebLock`, при этом `SecurityError` корректно передаётся вызывающему коду (не подменяя защиту тихой незащищённой записью при наличии Web Locks API).
  - В [`src/types/geoproof.ts`](../src/types/geoproof.ts) добавлена стадия сбоя `'lock'`.
  - В [`src/capture/pipeline.ts`](../src/capture/pipeline.ts) отказ `acquireDraftLock` в `processAcceptedCapture` перехватывается: запрос Geoapify не выполняется, итоговый JPEG рендерится локально в память, элемент удаляется из `queuedItems` (`queueCount === 0`), открывается диалог сбоя с экспортом из памяти, повтором записи (с проверкой `checkAlreadyCommitted` против дубликатов) и подтверждаемым отказом. Аналогично защищены `retryFailure()` и `recoverDrafts()`.
- **Изменённые файлы**: [`src/storage/locks.ts`](../src/storage/locks.ts), [`src/capture/pipeline.ts`](../src/capture/pipeline.ts), [`src/types/geoproof.ts`](../src/types/geoproof.ts).
- **Регрессионные тесты**:
  - Integration: [`tests/integration/regressions.test.ts`](../tests/integration/regressions.test.ts) (4 отдельных теста: отсутствие Web Locks API → fallback lease; занятый чужой черновик → пропуск без дубликатов; `SecurityError` на `geoproof:draft:*` → 0 `unhandledRejection`, экспорт в памяти, повтор без дубликатов и следующий спуск; подтверждённый отказ `discardFailureConfirmed()` и освобождение очереди).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — группа «Регрессия 5» (0 `pageerror`, экспорт из памяти через `navigator.share`, повтор после снятия сбоя, подтверждённый отказ и следующий спуск).
- **До исправления (`03dd506`)**: «Регрессия 5» **упала** — возникало необработанное исключение `SecurityError`, интерфейс зависал на «Сохраняем… (1/3)».
- **После исправления**: все 4 интеграционных теста и E2E «Регрессия 5» — **PASS**.

### 6. Мобильная компоновка

- **Причина**: `.screen` в `CameraScreen.module.css` жёстко задавал `height: 100dvh`, а нижняя навигация `.nav` добавляла 55 px сверх высоты экрана (`scrollHeight = 899 px` в `390×844` и `445 px` в `844×390`). На первом экране кнопка «Открыть камеру» располагалась на `y = 1226 px`; после прокрутки и перехода в камеру сохранялся `scrollY = 55 px`, уводя верхний индикатор точности за верхнюю границу экрана (`y = -38 px`). В альбомном полноэкранном просмотре (`844×390`) кнопки действий уходили ниже `390 px` (`y = 368..416 px`).
- **Решение**:
  - В [`src/styles/global.css`](../src/styles/global.css) и [`src/app/App.module.css`](../src/app/App.module.css) оболочка `.shell` зафиксирована в `100dvh` (`overflow: hidden`), `.main` занимает ровно оставшееся пространство (`flex: 1 1 0; min-height: 0;`), учтён `--gp-camera-top-inset` (класс `.shellWithBanner` и `:has(> .bannerStack)` исключают двойной отступ `safe-area-inset-top`), `.bannerStack` ограничен `max-height: 32dvh`.
  - В [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx) и [`src/features/camera/CameraScreen.module.css`](../src/features/camera/CameraScreen.module.css) кнопка **«Открыть камеру»** вынесена в верхнюю часть онбординга; `.screen` переведён с `100dvh` на `flex: 1 1 0; height: 100%; overflow: hidden;`; в [`src/app/App.tsx`](../src/app/App.tsx) добавлен сброс `window.scrollTo(0, 0)` при переходах; убран лишний `right: 120px` на `.topOverlay` в ландшафте; добавлены адаптивные брейкпоинты для узкого экрана (`<= 360 px`) и низкого ландшафта (`max-height: 450 px`) с сохранением `object-fit: contain` (100% поля зрения) и целей касания `>= 48 CSS px`.
  - В [`src/features/gallery/GalleryScreen.tsx`](../src/features/gallery/GalleryScreen.tsx) и [`src/features/gallery/GalleryScreen.module.css`](../src/features/gallery/GalleryScreen.module.css) полноэкранный просмотр в альбомной ориентации (`orientation: landscape` и `max-height: 540px`) переведён в двухколоночную раскладку (изображение слева, прокручиваемые метаданные и закреплённые внизу всегда видимые кнопки «Поделиться / Сохранить», «Скачать», «Удалить» `>= 48 CSS px` справа).
- **Изменённые файлы**: [`src/styles/global.css`](../src/styles/global.css), [`src/app/App.module.css`](../src/app/App.module.css), [`src/app/App.tsx`](../src/app/App.tsx), [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx), [`src/features/camera/CameraScreen.module.css`](../src/features/camera/CameraScreen.module.css), [`src/features/gallery/GalleryScreen.tsx`](../src/features/gallery/GalleryScreen.tsx), [`src/features/gallery/GalleryScreen.module.css`](../src/features/gallery/GalleryScreen.module.css), [`src/features/settings/SettingsScreen.module.css`](../src/features/settings/SettingsScreen.module.css).
- **Замеры видимости «до (`03dd506`) / после» в Chromium**:

| Сценарий и экран | До (`03dd506`) | После исправления |
|---|---|---|
| Онбординг `390×844`: кнопка «Открыть камеру» | `y = 1226.0 px`, вне экрана (`inViewport: false`) | `y = 102.3..154.3 px`, полностью видна (`inViewport: true`) |
| Камера `390×844` после прокрутки онбординга | `scrollHeight = 899`, `scrollY = 55`, бейдж точности `y = -38 px` (срезан) | `scrollHeight = 844`, `scrollY = 0`, бейдж точности `y = 15..32 px` (виден) |
| Камера `844×390` (альбомная) | `scrollHeight = 445`, `scrollY = 55`, бейдж точности `y = -38 px` (срезан) | `scrollHeight = 390`, `scrollY = 0`, бейдж `y = 13 px`, спуск `72×72`, nav `49 px` |
| Камера `320×568` (узкий экран) | `scrollHeight = 623`, `scrollY = 55`, бейдж точности `y = -38 px` (срезан) | `scrollHeight = 568`, `scrollY = 0`, бейдж `y = 15 px`, все цели `>= 48 px` |
| Полноэкранный просмотр `844×390` (кнопки действий) | `y = 367.8..415.8 px` (выходят за `390 px`, `allActionsInViewport: false`) | Поделиться `280..328 px`, Скачать/Удалить `334..382 px` (`allActionsInViewport: true`) |

- **Сравнительные скриншоты** (сохранены в [`docs/screenshots/`](screenshots/)):
  - Онбординг `390×844`: [до](screenshots/before-onboarding-390x844.png) · [после](screenshots/after-onboarding-390x844.png)
  - Камера `390×844` после прокрутки: [до](screenshots/before-camera-390x844.png) · [после](screenshots/after-camera-390x844.png)
  - Камера `844×390` (ландшафт): [до](screenshots/before-camera-844x390.png) · [после](screenshots/after-camera-844x390.png)
  - Камера `320×568` (узкий экран): [до](screenshots/before-camera-320x568.png) · [после](screenshots/after-camera-320x568.png)
  - Полноэкранный просмотр `844×390`: [до](screenshots/before-viewer-844x390.png) · [после](screenshots/after-viewer-844x390.png)
- **Регрессионные тесты**: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) (`6a` — проходит в Chromium и WebKit; `6b` — проверяет `390×844`, `844×390`, `320×568`, переход после прокрутки, верхний баннер обновления и его закрытие, а также полноэкранный просмотр в ландшафте).

### 7. Ошибочный статус офлайн

- **Причина**: `offlineReady` выставлялся только в коллбэке `onOfflineReady`, который срабатывал лишь при самой первой установке SW. При любом повторном открытии и холодном запуске офлайн с активным контроллером флаг оставался `false`, и Настройки показывали «Ожидает активации сервис-воркера». Ошибка регистрации SW также не отличалась от ожидания активации.
- **Решение**:
  - В [`src/types/geoproof.ts`](../src/types/geoproof.ts) `SwUpdateState` расширен полями `offlineStatus: 'checking' | 'ready' | 'pending' | 'error' | 'unsupported'` и `registerError: string | null`.
  - В [`src/pwa/updater.ts`](../src/pwa/updater.ts) реализована проверка `refreshOfflineReadiness()` при каждом запуске и на событиях SW (`installed`, `activated`, `controlling`, `waiting`, `redundant`, `controllerchange`): проверяется наличие активного SW (`controller` или `registration.active.state === 'activated'`) **и** реальное наличие кэшированной оболочки в Cache Storage (`/index.html` / `/` с `ignoreSearch: true` или непустой `workbox-precache`).
  - При холодном запуске офлайн с активным контроллером ошибка сетевой перепроверки `register()` не перетирает статус `'ready'` ошибкой регистрации; статус `'error'` выставляется только при реальной ошибке регистрации без активного SW. При наличии `waiting`-версии и активной текущей оболочки статус остаётся `'ready'` с признаком `needRefresh: true`.
  - В [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx) тексты Настроек приведены в соответствие с фактическими состояниями (`ready`, `pending`, `error` + детали ошибки, `unsupported`, а также примечание при `ready` + `needRefresh`).
- **Изменённые файлы**: [`src/pwa/updater.ts`](../src/pwa/updater.ts), [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx), [`src/app/App.tsx`](../src/app/App.tsx), [`src/types/geoproof.ts`](../src/types/geoproof.ts).
- **Регрессионные тесты**:
  - Unit: [`tests/unit/updater.test.ts`](../tests/unit/updater.test.ts) (6 тестов на дефект 7), [`tests/unit/settings-screen.test.tsx`](../tests/unit/settings-screen.test.tsx).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — группа «Регрессия 7» (первая установка, повторный запуск онлайн, холодный запуск офлайн со съёмкой, просмотром и скачиванием JPEG, и ошибка регистрации при HTTP 500 на `/sw.js`).
- **До исправления (`03dd506`)**: «Регрессия 7» **упала** на шаге повторного запуска (статус «Готово к автономному запуску» отсутствовал).
- **После исправления**: все unit-тесты и E2E «Регрессия 7» — **PASS**.

---

## Документация и качество тестов

1. **Устранены предупреждения React `act()`**:
   - В [`tests/unit/settings-screen.test.tsx`](../tests/unit/settings-screen.test.tsx) и [`tests/unit/camera-screen.test.tsx`](../tests/unit/camera-screen.test.tsx) добавлено ожидание завершения асинхронных эффектов инициализации (`useEffect` для `estimate()`/`db` и `startCamera()`). Смысл всех существовавших тестов сохранён; вывод `vitest run` чист (0 предупреждений в stderr).
2. **Обновлён [`README.md`](../README.md) и [`deploy/nginx-tls.example.conf`](../deploy/nginx-tls.example.conf)**:
   - Актуализирована версия Playwright: `1.52.0` → `1.66.1` (в соответствии с `package.json` и `package-lock.json`).
   - Добавлен раздел воспроизводимого запуска E2E с переменными `E2E_BASE_URL`, `E2E_CONTAINER_URL`, `E2E_EXPECT_GEOAPIFY`, `E2E_DIST_A`, `E2E_DIST_B`, раздельными командами для `--project=chromium` и `--project=webkit`, явным указанием пропуска контейнерной проверки без `E2E_CONTAINER_URL` и описанием ограничений WebKit на Windows.
   - Исправлен порядок первичной настройки TLS через `certbot --webroot`: сначала настройка минимального HTTP-блока (порт 80) для `/.well-known/acme-challenge/` и проверка выдачи тестового файла по HTTP (`curl`), затем выпуск сертификата `certbot certonly --webroot`, и только после этого подключение `deploy/nginx-tls.example.conf` + `nginx -t` + reload.
   - Описание обновлений PWA приведено в соответствие с фактической реализацией на `workbox-window`.

---

## Сводка выполненных проверок и команды воспроизведения

| Проверка | Команда / условия | Результат |
|---|---|---|
| Линт, типы, unit/integration, build | `npm run check` | **PASS** — ESLint 0 ошибок, `tsc` 0 ошибок, Vitest `14/14` файлов, `140/140` тестов, **0 `act()`**, production-сборка `dist/` (`index-DwU-gbWg.js`) |
| Регрессии E2E на исходном `03dd506` | `E2E_BASE_URL` / `E2E_DIST_A` → эталонная сборка `03dd506` | **Воспроизведены все 7 дефектов**: упали `1a`, `1d`, `2`, `3A`, `3B`, `4`, `5`, `6a`, `6b`, `7` |
| Docker Compose и Nginx | `docker compose config -q`, сборки без ключа и с синтетическим ключом, `nginx -t`, запуск с `read_only: true` + `tmpfs` | **PASS** для обоих образов (`geoproof:v0.1.0-fixes-nokey`, `geoproof:v0.1.0-fixes-withkey`) |
| Playwright Chromium (Docker, без ключа) | `E2E_BASE_URL=http://127.0.0.1:18080`, `E2E_CONTAINER_URL=http://127.0.0.1:18080`, `E2E_EXPECT_GEOAPIFY=0`, `npx playwright test --project=chromium` | **19/19 PASS** (0 failed, 0 skipped), включая заголовки безопасности, MIME, CSP без Geoapify, строгий 404 до и после SW |
| Playwright Chromium (Docker, синтетический ключ) | `E2E_BASE_URL=http://127.0.0.1:18081`, `E2E_CONTAINER_URL=http://127.0.0.1:18081`, `E2E_EXPECT_GEOAPIFY=1`, `npx playwright test --project=chromium` | **19/19 PASS** (0 failed, 0 skipped), включая CSP с `https://api.geoapify.com`, сценарии `3A`/`3B` и отмену запроса Geoapify |
| Playwright WebKit на Windows (Docker, без ключа) | `E2E_BASE_URL=http://127.0.0.1:18080`, `E2E_CONTAINER_URL=http://127.0.0.1:18080`, `E2E_EXPECT_GEOAPIFY=0`, `npx playwright test --project=webkit` | **3 PASS** (локальный режим Geoapify, контейнерная проверка Nginx, онбординг `6a`), **11 SKIPPED** (явно помечены ограничениями Windows WebKit), **5 FAILED** (ограничения Windows WebKit в базовых тестах: нет `canvas.captureStream` и ошибка записи `Blob` в IndexedDB) |
| Переход `03dd506` → исправленная → откат `03dd506` | Локальный переключаемый origin: `03dd506` (`index-DaxTudWL.js`) → fixed (`index-BEhxOvs4.js`) → `03dd506` (`index-DaxTudWL.js`) | **PASS**: 10 уникальных JPEG на A → 1 прерванный черновик → переход на B (10/10 SHA-256 совпали, черновик восстановлен 1 раз, 0 запросов Geoapify) → холодный запуск офлайн (статус «Готово к автономному запуску», 12-е фото, повторное скачивание старого JPEG с совпадением SHA-256) → проверка гонки дефекта 1 на новом клиенте (`B → B2`: спуск мгновенно заблокирован) → откат на A (12/12 SHA-256 совпали, 0 черновиков, 0 запросов) |

### Воспроизводимые команды запуска (PowerShell)

```powershell
# 1. Полная локальная проверка (lint + typecheck + 140 тестов + build)
$env:VITE_GEOAPIFY_API_KEY = ""; npm run check

# 2. Проверка конфигурации Compose и сборка двух Docker-образов
docker compose config -q
$env:GEOPROOF_IMAGE_TAG = "v0.1.0-nokey"; $env:VITE_GEOAPIFY_API_KEY = ""; docker compose build
$env:GEOPROOF_IMAGE_TAG = "v0.1.0-withkey"; $env:VITE_GEOAPIFY_API_KEY = "synthetic-e2e-key"; docker compose build

# 3. Контейнерный прогон без ключа (Chromium + WebKit)
docker run -d --name gp-nokey --read-only --tmpfs /var/cache/nginx:rw,noexec,nosuid --tmpfs /var/run:rw,noexec,nosuid --tmpfs /tmp:rw,noexec,nosuid --security-opt no-new-privileges:true -p 127.0.0.1:18080:80 geoproof:v0.1.0-nokey
$env:E2E_BASE_URL = "http://127.0.0.1:18080"; $env:E2E_CONTAINER_URL = "http://127.0.0.1:18080"; $env:E2E_EXPECT_GEOAPIFY = "0"
npm run test:e2e -- --project=chromium
npm run test:e2e -- --project=webkit
docker rm -f gp-nokey

# 4. Контейнерный прогон с синтетическим ключом (Chromium)
docker run -d --name gp-withkey --read-only --tmpfs /var/cache/nginx:rw,noexec,nosuid --tmpfs /var/run:rw,noexec,nosuid --tmpfs /tmp:rw,noexec,nosuid --security-opt no-new-privileges:true -p 127.0.0.1:18081:80 geoproof:v0.1.0-withkey
$env:E2E_BASE_URL = "http://127.0.0.1:18081"; $env:E2E_CONTAINER_URL = "http://127.0.0.1:18081"; $env:E2E_EXPECT_GEOAPIFY = "1"
npm run test:e2e -- --project=chromium
docker rm -f gp-withkey
```

---

## Разделение гарантий при первом переходе `03dd506` → исправленная сборка

- **При самом первом обновлении со старого клиента `03dd506` на исправленную сборку**: инициатором обновления выступает ещё старый JS-бандл (`03dd506`), в котором действует прежний обработчик `virtual:pwa-register`. Поэтому в момент первого нажатия «Обновить» со старого клиента необходимо дождаться завершения активной съёмки до нажатия кнопки обновления; уже сохранённые в IndexedDB снимки и записанные черновики (после транзакции A) полностью сохраняются и восстанавливаются новым клиентом без сети.
- **На всех последующих обновлениях (когда инициатор уже работает на исправленной сборке)**: действует единый механизм `SwUpdateController` на `workbox-window` с синхронной блокировкой спуска до первого `await`, отсутствием автоперезагрузки на `controlling` и безопасной отменой при таймауте или занятости.
- **Схема IndexedDB**: в обеих сборках используется `DB_VERSION = 1`, поэтому совместимый откат сохраняет все записи и бинарные JPEG без изменений. Миграция на будущую схему `v2` в рамках данного релиза не требуется и не проверялась.

---

## Ограничения, оставшиеся риски и открытые проверки

1. **Ограничения среды Windows WebKit (отдельно от дефектов приложения)**:
   - В Playwright WebKit на Windows отсутствуют `HTMLCanvasElement.prototype.captureStream` (невозможно подать синтетический видеопоток) и падает запись `Blob` в IndexedDB в чистой тестовой базе, а Service Worker на `http://127.0.0.1` ограничен. Эти ограничения среды не отражают работу Safari на реальном iPhone по HTTPS.
2. **Открытые испытания на физических устройствах ([протокол устройств](device-checklist.md))**:
   - Физические Android Chrome и iPhone Safari, а также доверенный публичный HTTPS-стенд не использовались в рамках данной задачи. Перед рабочим выпуском владельцу необходимо пройти [docs/device-checklist.md](device-checklist.md) на обоих устройствах (установка PWA с иконки, реальная камера и скорость кодирования PNG, расхождения timestamp GPS, поворот, фон/возврат, 10 кадров, офлайн, обновление, фактическая выгрузка через Web Share / ручное сохранение на iOS и читаемость штампа в JPEG вне GeoProof).
3. **Условия распространения JPEG с адресами (Geoapify / OSM)**:
   - Все тесты выполнялись с синтетическим ключом и локальным перехватом запросов; реальный ключ Geoapify не использовался. Перед выпуском режима с адресами остаётся обязательная проверка актуальных условий Geoapify и правил атрибуции OpenStreetMap для отдельно распространяемых JPEG (при отсутствии подтверждения использовать локальную сборку без ключа).
4. **Экстремальный двойной отказ локального хранилища**:
   - Если одновременно недоступны на запись и IndexedDB (`QuotaExceededError`), и `localStorage` (`SecurityError` / квота), отзыв согласия немедленно остановит передачу в текущей сессии и выведет ошибку сохранения, но не сможет сохраниться в браузере между перезагрузками. В остальных случаях (отказ только IndexedDB или только `localStorage`) запрет гарантированно переживает перезагрузку.
5. **Оговорка о достоверности**:
   - Показания часов и геопозиции устройства сами по себе **не гарантируют подлинность события**.
