# Отчёт о втором раунде исправлений GeoProof после повторного аудита Codex

Дата: 21.12.2026 · Базовый коммит: `03dd506` (`main`, рабочее дерево с незакоммиченными правками первого и второго раундов) · Основания: [повторный аудит Codex](codex-fixes-review.md), [задание второго раунда](gemini-neon-fixes-round-2.md), [отчёт первого раунда](gemini-neon-fixes-report.md), [ТЗ MVP v3](../GeoProof-Codex-MVP-v3.md), [архитектура](architecture.md), [план разработки](development-plan.md).

## Итог

Все **три дефекта** из [повторного аудита Codex](codex-fixes-review.md) (двойной отказ хранилищ при отзыве согласия, цикл запросов Web Locks в `syncBusyWebLock`, неполная проверка офлайн-кеша) и противоречивый статус «✓ Сохраняем…» при ошибке хранения устранены, закреплены детерминированными тестами и проверены на production-сборках и Docker/Nginx-контейнерах. Все предыдущие отчёты ([первый аудит](codex-implementation-review.md), [отчёт 1-го раунда](gemini-neon-fixes-report.md), [повторный аудит](codex-fixes-review.md)) и сравнительные скриншоты (`docs/screenshots/`) сохранены.

- **`npm run check`** (`eslint`, `tsc -b --noEmit`, `vitest run`, `vite build`): **PASS** — `14/14` файлов, **`154/154` тестов**, **0 предупреждений React `act()`**, **0 сообщений в stderr**.
- **Воспроизведение «до» на эталонной сборке 1-го раунда**: все 4 новых E2E-теста (`Регрессия 8`, `9A`, `9B`, `10`) **упали** на сборке первого раунда (подтвердив `101` попытку `geoproof:busy`, отсутствие предупреждения о риске при закрытии и пропуск удалённого `/assets/index-*.js` в кеше) и **прошли** после исправлений.
- **Docker / Nginx**: `docker compose config -q`, сборки двух образов (`v0.1.0-r2-nokey` и `v0.1.0-r2-withkey`), `nginx -t` и запуск с `read_only: true`, `tmpfs` и `no-new-privileges` — **PASS**.
- **Playwright Chromium (Docker, без ключа, `E2E_EXPECT_GEOAPIFY=0`)**: **23/23 PASS** (0 failed, 0 skipped), включая все 7 сценариев первого аудита, 3 сценария второго аудита и проверку Nginx (CSP, MIME, заголовки, 404 до и после SW).
- **Playwright Chromium (Docker, синтетический ключ, `E2E_EXPECT_GEOAPIFY=1`)**: **23/23 PASS** (0 failed, 0 skipped).
- **Playwright WebKit на Windows (Docker, без ключа)**: **3 PASS**, **15 SKIPPED**, **5 FAILED** — сбои и пропуски вызваны ограничениями Playwright WebKit на Windows (`canvas.captureStream`, запись `Blob` в IndexedDB, SW на `http://127.0.0.1`), не являющимися дефектами приложения.
- **Переход `Раунд 1` → `Раунд 2` → совместимый откат `Раунд 1`** на одном локальном origin (`index-DCWXfFAy.js` → `index-CtVtJ_a_.js` → `index-DCWXfFAy.js`): **PASS** (10 исходных JPEG + 1 восстановленный черновик без сети + 1 офлайн-снимок после очистки HTTP-кеша через CDP + 1 снимок в гонке спуска/обновления в двух окнах = **13/13** совпадений SHA-256, 0 черновиков, 0 запросов Geoapify).
- **Открытые проверки**: испытания на физических Android Chrome и iPhone Safari по [протоколу устройств](device-checklist.md) на доверенном HTTPS-стенде и проверка условий распространения отдельных JPEG с реальным ключом Geoapify.

---

## Организация работы

Работа распределена между четырьмя параллельными агентами с непересекающимся владением файлами:

1. **Consent & Locks Engineer** — дефекты 1 и 2, а также устранение противоречивого статуса при ошибке хранения ([`src/storage/consent.ts`](../src/storage/consent.ts), [`src/capture/pipeline.ts`](../src/capture/pipeline.ts), [`src/app/App.tsx`](../src/app/App.tsx), [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx)).
2. **Offline Shell Integrity Engineer** — дефект 3, защита `SwUpdateController` при отказе Web Locks и документация ([`src/pwa/updater.ts`](../src/pwa/updater.ts), [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx), [`README.md`](../README.md)).
3. **Round-2 Unit & Integration Test Engineer** — модульные и интеграционные регрессии в [`tests/unit/updater.test.ts`](../tests/unit/updater.test.ts), [`tests/integration/regressions.test.ts`](../tests/integration/regressions.test.ts), [`tests/unit/camera-screen.test.tsx`](../tests/unit/camera-screen.test.tsx), [`tests/unit/settings-screen.test.tsx`](../tests/unit/settings-screen.test.tsx).
4. **Round-2 E2E Test Engineer** — сквозные детерминированные сценарии `Регрессия 8`, `9A`, `9B`, `10` в [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) и хелперы в [`e2e/helpers/synthetic-device.ts`](../e2e/helpers/synthetic-device.ts).

До внесения правок текущее рабочее дерево 1-го раунда было собрано в отдельный временный каталог (`round1-dist-nokey` / `round1-dist-withkey`) для честного сравнения «до/после» и испытания перехода `R1 → R2 → R1`.

---

## Разбор исправлений

### 1. Сохранение отзыва согласия при одновременном отказе IndexedDB и localStorage

- **Причина**: при одновременном `QuotaExceededError` на `IDBObjectStore.put('settings')` и `Storage.setItem('geoproof:address-consent-v1')` отзыв согласия не фиксировался ни в одном хранилище. При последующем `visibilitychange` (`hidden → visible`) в той же вкладке `syncEffectiveConsent()` перечитывал старое `addressEnabled: true` из IndexedDB, включал переключатель обратно, снимал предупреждение и пропускал запрос к Geoapify.
- **Решение**:
  - В [`src/storage/consent.ts`](../src/storage/consent.ts) добавлен `ConsentSessionManager`, хранящий несохранённый отзыв в памяти текущей сессии (`pendingRevocation`, `externalRevocationPending`) и монотонный счётчик операций (`opVersion`), благодаря чему:
    - Несохранённый отзыв в памяти имеет **безусловный приоритет** над старым `addressEnabled: true` в IndexedDB и `localStorage`.
    - При отказе обоих хранилищ выводится отдельное предупреждение с явным указанием риска возврата старого разрешения при закрытии/перезагрузке приложения (`CONSENT_REVOCATION_MEMORY_ONLY_WARNING`).
    - При возврате из фона (`visibilitychange → visible`), событиях `storage` и `BroadcastChannel` функция `syncAndHealConsent()` не включает согласие обратно, а **повторяет сохранение запрета**; при успехе (после восстановления записи) авто-исцеляет БД и `localStorage` и снимает предупреждение, оставляя переключатель выключенным.
    - В `verifyForGeocode()` при активном несохранённом отзыве возвращается `false` немедленно (гарантируя **0 запросов** к Geoapify).
    - В `enableConsent()` согласие включается только после нового явного действия пользователя и подтверждения записи в БД; запоздалая старая запись `true` после более нового отзыва автоматически откатывается в `false` и не перезаписывает новое решение.
    - При получении внешнего отзыва по `BroadcastChannel` второе окно также фиксирует запрет в памяти (`markExternalRevocation()`) и перепроверяет/долечивает БД.
  - В [`src/app/App.tsx`](../src/app/App.tsx) и [`src/capture/pipeline.ts`](../src/capture/pipeline.ts) `ConsentSessionManager` подключён ко всем переключениям, событиям жизненного цикла и проверке перед запросом геокодера.
- **Изменённые файлы**: [`src/storage/consent.ts`](../src/storage/consent.ts), [`src/app/App.tsx`](../src/app/App.tsx), [`src/capture/pipeline.ts`](../src/capture/pipeline.ts).
- **Тесты**:
  - Integration: [`tests/integration/regressions.test.ts`](../tests/integration/regressions.test.ts) (2 теста: двойной отказ + `syncAndHealConsent` до и после восстановления + имитация перезагрузки + явное повторное включение; откат запоздалой старой операции `enableConsent`).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — «Регрессия 8» (сборка с синтетическим ключом, перехват `api.geoapify.com`).
- **До исправления (сборка 1-го раунда)**: при возврате из фона (`visibilitychange`) переключатель возвращался в `true`, предупреждение о риске закрытия отсутствовало, при снимке уходил **1 запрос** Geoapify; тест «Регрессия 8» **упал**.
- **После исправления**:
  - Число запросов Geoapify после отзыва (при сохраняющемся двойном отказе + `visibilitychange`, после восстановления записи + `visibilitychange` и после перезагрузки): **0**.
  - После нового явного согласия пользователя: **1** штатный запрос (`addressStatus === 'resolved'`).
  - Отмена начатого запроса, игнорирование позднего ответа и 0 запросов при восстановлении черновиков подтверждены тестами `concurrency-and-geocoder.spec.ts` и `regressions.test.ts`.
- **Границы гарантий при одновременном отказе сохранения и связи**:
  - Пока вкладка открыта — отзыв действует безусловно в памяти (`0` запросов) и автоматически записывается в хранилища при первом восстановлении записи.
  - Если **одновременно** недоступны запись в IndexedDB, запись в `localStorage` и `BroadcastChannel`, передать отзыв в другое уже открытое окно или сохранить его после закрытия/перезагрузки приложения технически невозможно из-за отсутствия доступных каналов IPC и хранения браузера — об этом пользователь получает явное предупреждение в интерфейсе.

### 2. Исключение цикла запросов Web Locks и противоречивого статуса «✓ Сохраняем…»

- **Причина**:
  1. В `CapturePipeline.syncBusyWebLock()` отказ `navigator.locks.request('geoproof:busy')` поглощался в `.catch()`, а `.finally()` при активном `busyLockWanted` немедленно снова вызывал `syncBusyWebLock()`, создавая бесконечный цикл микрозадач (в эксперименте Codex с предохранителем 100 — **101 попытка** `geoproof:busy` на один спуск).
  2. В `CapturePipeline` при переходе в состояние `failure` не сбрасывался `statusMessage: 'Сохраняем…'`, а в `CameraScreen` иконка `✓` подставлялась для любого `statusMessage` при `queueCount === 0`, из-за чего поверх диалога сбоя отображалось противоречивое «✓ Сохраняем…».
  3. В `SwUpdateController` при отказе Web Locks с `SecurityError` причина блокировки обновления не отличалась от занятости другой вкладкой.
- **Решение**:
  - В [`src/capture/pipeline.ts`](../src/capture/pipeline.ts) введён флаг `busyLockFailed`: отказ захвата (`try/catch` + `.catch`) отделён от штатного освобождения; повтор в `.finally()` выполняется **только** при штатном освобождении (`!acquisitionFailed`), а `busyLockFailed` сбрасывается при возврате конвейера в простой (`!shouldHold`) и в `dispose()`.
  - Во всех ветках установки `failure` в [`src/capture/pipeline.ts`](../src/capture/pipeline.ts) явно выставляется `statusMessage: null`.
  - В [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx) при `pipelineState.failure !== null` бейдж «Сохраняем…» не выводится, вместо него отображается бейдж ошибки `✕ Снимок не сохранён`; галочка `✓` используется строго только для `'Сохранено в GeoProof'`.
  - В [`src/pwa/updater.ts`](../src/pwa/updater.ts) `acquireSharedClientLock()` обёрнут в `try/catch` без повторов при отказе, а `requestUpdate()` различает `lockError`: при отказе Web Locks не отправляет `SKIP_WAITING`, не перезагружает страницу, снимает блокировку спуска и выводит сообщение о недоступности блокировок браузера.
- **Изменённые файлы**: [`src/capture/pipeline.ts`](../src/capture/pipeline.ts), [`src/features/camera/CameraScreen.tsx`](../src/features/camera/CameraScreen.tsx), [`src/pwa/updater.ts`](../src/pwa/updater.ts).
- **Тесты**:
  - Unit/Integration: [`tests/integration/regressions.test.ts`](../tests/integration/regressions.test.ts) (отказ всех имён с предохранителем 100; отдельный отказ только `geoproof:busy`; ранее добавленные тесты отсутствия API, чужого занятого черновика и отказа `geoproof:draft:*`), [`tests/unit/updater.test.ts`](../tests/unit/updater.test.ts), [`tests/unit/camera-screen.test.tsx`](../tests/unit/camera-screen.test.tsx).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — «Регрессия 9» (`9A`: отказ всех имён с предохранителем 100 при съёмке; `9B`: обновление PWA в двух окнах при отказе всех имён Web Locks).
- **Число попыток блокировки по именам (с предохранителем 100 отказов на имя)**:

| Блокировка | До исправления (1-й раунд) | После исправления (2-й раунд) |
|---|---|---|
| `geoproof:busy` (при съёмке) | **101** (цикл до срабатывания предохранителя) | **1** (стабилизируется немедленно, таймеры и UI отзывчивы) |
| `geoproof:draft:<id>` (при съёмке) | **1** | **1** (кадр в памяти: экспорт, повтор без дубликатов, отказ) |
| `geoproof:client` (в двух окнах при обновлении) | Не отличалось от занятости другой вкладкой | **1–2** (без цикла, без `SKIP_WAITING` и перезагрузки, спуск разблокирован) |
| Статус в верхней панели при сбое | Противоречивое «✓ Сохраняем…» | `✕ Снимок не сохранён` (без `✓` и без «Сохраняем…») |

### 3. Проверка полноты офлайн-оболочки одной версии и безопасное восстановление кеша

- **Причина**: `hasCachedShell()` в `src/pwa/updater.ts` считал кеш готовым при наличии одного `/index.html` или любой непустой записи в `workbox-precache`, не проверяя наличие основного JS-модуля (`/assets/index-*.js`), CSS (`/assets/index-*.css`) и соответствия ресурсов одной версии.
- **Решение**:
  - В [`src/types/geoproof.ts`](../src/types/geoproof.ts) добавлен статус `'incomplete'`, поля `offlineCacheWarning`, `missingShellResources`, `isRepairingCache`.
  - В [`src/pwa/updater.ts`](../src/pwa/updater.ts) реализована проверка `inspectOfflineShell()`:
    - Извлекает все обязательные ресурсы запуска (`<script src>`, `<link rel="stylesheet" href>`, `<link rel="modulepreload" href>`) из каждого кешированного `/index.html` и сверяет их с ресурсами запущенного документа.
    - Проверяет наличие каждого обязательного JS и CSS в Cache Storage (`response.ok` и `Content-Type` не `text/html`).
    - Обнаруживает удаление основного JS, удаление HTML, удаление CSS и ситуацию, когда в кеше остались ресурсы другой версии.
    - Автоматически перепроверяется при запуске, возврате в приложение (`visibilitychange → visible`), возврате сети (`online`), смене контроллера (`controllerchange`) и событиях жизненного цикла Workbox (с учётом активного и ожидающего SW).
  - Реализовано безопасное онлайн-восстановление `repairOfflineCache()`:
    - Блокируется при занятом конвейере (`isLocallyBusy()`) и в офлайне; не трогает IndexedDB (`geoproof`), фотографии, черновики и настройки; не использует `Clear-Site-Data`.
    - Проверяет наличие обновления SW (`registration.update()`): если на сервере появилась новая версия, переводит в штатный безопасный поток `needRefresh` без смешивания версий.
    - Для текущей версии парсит precache-манифест из `/sw.js`, догружает отсутствующие/повреждённые HTML, JS, CSS и манифест с `{ cache: 'reload' }` под точными Workbox-ключами (`?__WB_REVISION__=...` для ревизионных файлов) и переводит статус обратно в `'ready'`.
  - В [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx) и [`src/app/App.tsx`](../src/app/App.tsx) при статусе `'incomplete'` отображаются предупреждение `role="alert"` («Офлайн-кеш неполный — автономный запуск не гарантирован») и кнопка **«Восстановить офлайн-кеш»**.
- **Изменённые файлы**: [`src/types/geoproof.ts`](../src/types/geoproof.ts), [`src/pwa/updater.ts`](../src/pwa/updater.ts), [`src/features/settings/SettingsScreen.tsx`](../src/features/settings/SettingsScreen.tsx), [`src/app/App.tsx`](../src/app/App.tsx), [`README.md`](../README.md).
- **Тесты**:
  - Unit: [`tests/unit/updater.test.ts`](../tests/unit/updater.test.ts) (7 новых тестов: полный кеш, удаление JS, удаление HTML, удаление CSS, ресурсы другой версии, `repairOfflineCache`, отказ при занятости/офлайне/новой версии), [`tests/unit/settings-screen.test.tsx`](../tests/unit/settings-screen.test.tsx).
  - E2E: [`e2e/regressions.spec.ts`](../e2e/regressions.spec.ts) — «Регрессия 10».
- **Статус кеша и сверка JPEG до и после восстановления**:

| Проверка повреждения кеша | До исправления (1-й раунд) | После исправления (2-й раунд) | После онлайн-восстановления |
|---|---|---|---|
| Удалён `/assets/index-*.js` (`controllerchange`) | Ложно «Готово к автономному запуску» → пустой `#root` офлайн | «Офлайн-кеш неполный — автономный запуск не гарантирован» | «Готово к автономному запуску» |
| Удалён `/index.html` (`visibilitychange`) | Ложно «Готово» (при других записях в precache) | «Офлайн-кеш неполный…» (`missing: ['/index.html']`) | «Готово к автономному запуску» |
| Удалён `/assets/index-*.css` (`visibilitychange`) | Ложно «Готово» | «Офлайн-кеш неполный…» | «Готово к автономному запуску» |
| В кеше ресурсы другой версии (`visibilitychange`) | Ложно «Готово» | «Офлайн-кеш неполный…» (предупреждение о другой версии) | «Готово к автономному запуску» |
| Холодный запуск офлайн после `Network.clearBrowserCache` (CDP) | Не запускался (`#root` пуст) | — | Полный запуск `#root`, съёмка 3-го фото офлайн, просмотр и скачивание валидного JPEG (`ffd8`), **100% совпадение ID и SHA-256** всех ранее сохранённых фото в IndexedDB |

---

## Сводка всех проверок и команды воспроизведения

| Проверка | Команда / конфигурация | Результат |
|---|---|---|
| Линт, типы, unit/integration, build | `npm run check` | **PASS** — ESLint 0 ошибок, `tsc` 0 ошибок, Vitest **`154/154`** (14 файлов), **0 `act()`**, production-сборка `dist/` (`index-CtVtJ_a_.js`) |
| Регрессии 2-го раунда на сборке 1-го раунда | `E2E_BASE_URL` / `E2E_DIST_A` → `round1-dist-withkey`, `npx playwright test e2e/regressions.spec.ts -g "Регрессия (8\|9\|10)"` | **4/4 FAILED** (подтверждено обнаружение всех 3 дефектов до правок, включая `geoproof:busy = 101`) |
| Docker Compose и Nginx | `docker compose config -q`, сборки `v0.1.0-r2-nokey` и `v0.1.0-r2-withkey`, `nginx -t`, запуск с `read_only: true` + `tmpfs` | **PASS** для обеих конфигураций |
| Playwright Chromium (Docker, без ключа) | `E2E_BASE_URL=http://127.0.0.1:18080`, `E2E_CONTAINER_URL=http://127.0.0.1:18080`, `E2E_EXPECT_GEOAPIFY=0`, `npx playwright test --project=chromium` | **23/23 PASS** (0 failed, 0 skipped): все 7 сценариев 1-го аудита + 3 сценария 2-го аудита + проверка Nginx (CSP, MIME, заголовки, 404, SW) |
| Playwright Chromium (Docker, синтетический ключ) | `E2E_BASE_URL=http://127.0.0.1:18081`, `E2E_CONTAINER_URL=http://127.0.0.1:18081`, `E2E_EXPECT_GEOAPIFY=1`, `npx playwright test --project=chromium` | **23/23 PASS** (0 failed, 0 skipped): полный прогон с Geoapify CSP, `3A`/`3B`, `8`, `9A`/`9B`, `10` |
| Playwright WebKit на Windows (Docker, без ключа) | `E2E_BASE_URL=http://127.0.0.1:18080`, `E2E_CONTAINER_URL=http://127.0.0.1:18080`, `E2E_EXPECT_GEOAPIFY=0`, `npx playwright test --project=webkit` | **3 PASS** (локальный режим Geoapify, контейнерная проверка Nginx, онбординг `6a`), **15 SKIPPED** (явно помечены ограничениями Windows WebKit), **5 FAILED** (ограничения среды Windows WebKit: отсутствие `canvas.captureStream` и ошибка записи `Blob` в IndexedDB) |
| Переход `R1` → `R2` → откат `R1` | Локальный переключаемый origin: `R1` (`index-DCWXfFAy.js`) → `R2` (`index-CtVtJ_a_.js`) → `R1` (`index-DCWXfFAy.js`) | **PASS**: 10 уникальных JPEG на R1 → блокировка обновления при 2 окнах (`stayed1/2: true`) → переход на R2 (**10/10** SHA-256 совпали, 1 прерванный черновик восстановлен однократно без сети, 0 запросов Geoapify) → `Network.clearBrowserCache` + холодный офлайн-запуск (12-е фото, повторное скачивание старого JPEG с совпадением SHA-256) → гонка спуска в 2-м окне + «Обновить» в 1-м окне на R2 (обновление отложено, 13-е фото сохранено без перезагрузки) → откат на R1 (**13/13** SHA-256 совпали, 0 черновиков, 0 запросов Geoapify) |

### Воспроизводимые команды запуска (PowerShell)

```powershell
# 1. Полная локальная проверка (lint + typecheck + 154 теста + build)
$env:VITE_GEOAPIFY_API_KEY = ""; npm run check

# 2. Проверка Compose и сборка двух образов (без ключа и с синтетическим ключом)
docker compose config -q
$env:GEOPROOF_IMAGE_TAG = "v0.1.0-r2-nokey"; $env:VITE_GEOAPIFY_API_KEY = ""; docker compose build
$env:GEOPROOF_IMAGE_TAG = "v0.1.0-r2-withkey"; $env:VITE_GEOAPIFY_API_KEY = "synthetic-docker-key-r2"; docker compose build

# 3. Контейнерные проверки без ключа (Chromium 23/23 + WebKit)
docker run -d --name gp-r2-nokey --read-only --tmpfs /var/cache/nginx:rw,noexec,nosuid --tmpfs /var/run:rw,noexec,nosuid --tmpfs /tmp:rw,noexec,nosuid --security-opt no-new-privileges:true -p 127.0.0.1:18080:80 geoproof:v0.1.0-r2-nokey
docker exec gp-r2-nokey nginx -t
$env:E2E_BASE_URL = "http://127.0.0.1:18080"; $env:E2E_CONTAINER_URL = "http://127.0.0.1:18080"; $env:E2E_EXPECT_GEOAPIFY = "0"
npm run test:e2e -- --project=chromium
npm run test:e2e -- --project=webkit
docker rm -f gp-r2-nokey

# 4. Контейнерные проверки с синтетическим ключом (Chromium 23/23)
docker run -d --name gp-r2-withkey --read-only --tmpfs /var/cache/nginx:rw,noexec,nosuid --tmpfs /var/run:rw,noexec,nosuid --tmpfs /tmp:rw,noexec,nosuid --security-opt no-new-privileges:true -p 127.0.0.1:18081:80 geoproof:v0.1.0-r2-withkey
docker exec gp-r2-withkey nginx -t
$env:E2E_BASE_URL = "http://127.0.0.1:18081"; $env:E2E_CONTAINER_URL = "http://127.0.0.1:18081"; $env:E2E_EXPECT_GEOAPIFY = "1"
npm run test:e2e -- --project=chromium
docker rm -f gp-r2-withkey
```

---

## Ограничения среды, оставшиеся риски и открытые проверки

1. **Ограничения Playwright WebKit на Windows**: в этой среде отсутствуют `canvas.captureStream` и стабильная запись `Blob` в IndexedDB, а SW на `http://127.0.0.1` ограничен. Это ограничения тестового движка на Windows, но они не заменяют проверку реального iPhone Safari по HTTPS.
2. **Открытые испытания на физических устройствах ([протокол устройств](device-checklist.md))**: физические Android Chrome и iPhone Safari и доверенный HTTPS-стенд в рамках задачи не использовались. Перед рабочим выпуском требуется выполнить [docs/device-checklist.md](device-checklist.md) на обеих платформах (установка PWA, реальное разрешение и скорость PNG / сравнение с JPEG 0.98 при превышении порогов, расхождение GPS timestamp, фон/поворот, 10 кадров, офлайн, обновление, системный экспорт и читаемость штампа в JPEG вне GeoProof).
3. **Режим с адресами (Geoapify / OSM)**: все тесты выполнялись с синтетическим ключом и локальным перехватом; живой ключ Geoapify, ограничения `Origin`/`Referer` и юридическая проверка условий распространения отдельных JPEG по правилам Geoapify и OpenStreetMap остаются открытыми до включения ключа в production.
4. **Граница двойного отказа хранилищ + отсутствие IPC**: если одновременно заблокированы запись в IndexedDB, запись в `localStorage` и `BroadcastChannel`, отзыв согласия гарантирован в памяти активной вкладки (с авто-исцелением при восстановлении записи), но не может пережить закрытие приложения или доставиться в другую вкладку до восстановления хотя бы одного хранилища/канала; пользователь получает явное предупреждение об этом риске.
5. **Схема IndexedDB**: во всех проверенных сборках (`03dd506`, R1, R2) используется `DB_VERSION = 1`; будущие миграции схемы (`v1 → v2`) потребуют отдельной проверки при изменении модели данных.
6. **Оговорка о достоверности**: показания часов и геопозиции устройства сами по себе **не гарантируют подлинность события**.
