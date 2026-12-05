# Архитектура проекта Neon Tetris

Подробная документация архитектуры веб-игры «Тетрис» (неоновый стиль). Проект — это
monorepo на npm workspaces из **трёх** пакетов: **`shared`** (`@neon-tetris/shared` — доменная
логика, общая обоим слоям: домен, движок, ввод, CQRS, WS-протокол), **frontend** (SPA на Vue 3)
и **backend** (Node.js + Express + ws).

---

## 1. Обзор проекта

- **Название пакета:** `neon-tetris` (версия 2.26.11 — мультиплеерный MVP; формат полноценной
  сборки — `2.<YY>.<MM>.<git short hash>`, источник `scripts/app-version.cjs`), приватный моно-репозиторий.
- **Цель:** браузерная игра Тетрис с неоновой графикой, двумя режимами сложности,
  REST/WS API для сохранения очков и лидербордов, и мультиплеерный MVP: комнаты по коду,
  1v1 heads-up с garbage-атаками и серверной реплей-верификацией каждого хода.
- **Архитектурные идеи:**
  - Разделение на **доменную логику** (чистые классы) и **представление** (UI).
  - Применение паттерна **CQRS** к игровому движку: команды изменяют состояние,
    запросы только читают его.
  - Конфигурирование через «замороженные» объекты (`Object.freeze`).

---

## 2. Технологический стек и версии

| Слой        | Технология / версия            | Назначение                          |
|-------------|--------------------------------|-------------------------------------|
| Frontend    | Vue 3 `^3.4`                   | UI-фреймворк (смешанный API)        |
| State       | Pinia `^2.1.7`                 | Управление состоянием                |
| Build       | Vite `^8.3`, @vitejs/plugin-vue `^6.0` | сборка, dev-сервер (порт 3001) |
| TS          | TypeScript `^5.9`              | типизация                           |
| Backend     | Node.js, Express `^4.22.3`     | HTTP/REST API                       |
| Backend     | ws `^8.16.0`                   | WebSocket-сервер (мультиплеер)      |
| Backend     | (были `better-sqlite3`, `uuid`) | зависимости **удалены** из package.json после фикса C3; id → crypto.randomUUID, persistence — через fs |
| Shared      | workspace-пакет `@neon-tetris/shared` (`shared/src`) | доменная логика, движок, ввод, CQRS и WS-протокол — общие для обоих слоёв; импорт по подпутям `@neon-tetris/shared/...` |

---

## 3. Структура репозитория

```
tetris/                          (корень monorepo, npm workspaces: shared, frontend, backend)
├── package.json                 # root scripts (dev/build/test/mp:logs/mp:replay), npm-run-all
├── tsconfig.base.json           # общие компиляторные опции
│
├── shared/                      # @neon-tetris/shared — общая доменная логика (workspace-пакет)
│   ├── src/
│   │   ├── domain/              # types.ts, board.ts, pieces.ts (SRS-матрицы, buildPiece), player-name.ts
│   │   ├── engine/              # game-engine.ts (GameEngine, SRS kick-таблицы), seed-PRNG
│   │   ├── cqrs/                # commands.ts, queries.ts
│   │   ├── input/               # input-actions.ts (KEY_MAP), repeat-controller.ts (DAS/ARR),
│   │   │                        # input-controller.ts, touch.ts
│   │   ├── net/                 # protocol.ts — типизированный WS-протокол MP (Client/ServerMsgType)
│   │   └── config/              # game-config.ts, control-hints.ts
│   └── package.json
│
├── frontend/                    # Vue 3 SPA
│   ├── package.json             # vue, pinia, @neon-tetris/shared (+ dev: vite, vue-tsc, jest)
│   ├── index.html               # точка монтирования #app
│   ├── env.d.ts                 # типы для *.vue и vite/client
│   ├── vite.config.mts          # прокси /api и /ws на :3000; define.__APP_VERSION__
│   └── src/
│       ├── main.ts              # createApp + createPinia, mount('#app')
│       ├── App.vue              # корень: переключатель MenuView / GameView / комнаты / матча
│       ├── engine/              # renderer.ts (canvas-рендер по DTO из стора)
│       ├── stores/              # pinia-хранилища
│       │   ├── gameStore.ts     # мост UI <-> движок (сингл)
│       │   ├── leaderboardStore.ts
│       │   └── multiplayerStore.ts  # WS-клиент MP: комната, матч, чат, garbage, реконнект
│       └── components/          # MenuView, GameView, GameBoard, HudView, LeaderboardView,
│                                # RoomView, MultiplayerGameView, TouchControls
│
├── backend/                     # Node.js сервер
│   ├── package.json             # express, ws, @neon-tetris/shared
│   └── src/
│       ├── index.ts             # app/httpServer/ws + upgrade-роутинг /ws + heartbeat + transportStats
│       ├── servers/
│       │   └── roomServer.ts    # WS: комнаты, lifecycle, chat, fast_phrase, relay+verify piece_lock
│       ├── config/
│       │   ├── mpConfig.ts      # транспортные лимиты/тайминги MP (env-перекрытия)
│       │   ├── mpBalance.ts     # боевая таблица MP (зеркало design.game/02_GAME_CONFIG.json)
│       │   └── runtime.ts       # BOOT_ID + RUNTIME_VERSION — идентичность процесса для логов матчей
│       ├── routes/
│       │   ├── gameRouter.ts    # REST: POST /score, GET /scores,/leaderboard,/player/:name
│       │   ├── healthRouter.ts  # GET /api/health (db/static/websocket/runtime/api)
│       │   └── mpLogRouter.ts   # GET /api/mp/matches[/:file][/replay] под MP_ADMIN_TOKEN
│       ├── middleware/
│       │   └── rate-limit.ts    # RateLimiter: скользящее окно (IP для score; кадры для WS)
│       ├── services/
│       │   ├── matchState.ts    # серверный реплей партии: верификация локов, garbage-очередь
│       │   ├── matchLog.ts      # JSONL-лог на матч (backend/data/mp-matches), приватность live
│       │   └── scoreService.ts  # persistence в data/scores.json + лидерборды
│       └── tools/
│           └── mpReplay.ts      # офлайн-реплей лога матча (npm run mp:replay [--diagnose])
│
├── scripts/                     # app-version.cjs (единый источник формата версии),
│                                # mp-logs.mjs (чтение логов MP с сервера)
├── tests/                       # E2E тесты (Playwright)
├── frontend/tests/, backend/tests/  # unit-тесты (Jest)
├── design.game/                 # дизайн-доки (GDD, 02_GAME_CONFIG.json, диаграммы, зрители, рейтинг)
├── nginx-proxy/                 # Nginx proxy + Let's Encrypt
├── docs/                        # документация
├── Dockerfile                   # multi-stage сборка (builder: shared/frontend/backend → production)
├── docker-compose.yml           # сервис с VIRTUAL_HOST; build.args.APP_VERSION
├── deploy.sh                    # SSH-деплой: clone → rsync → docker compose build/up + проверки
└── app.js                       # legacy-версия игры: НЕ подключается к frontend/index.html и не участвует в сборке
```

---

## 4. Общая архитектура (слои)

```
┌─────────────────────────────────────────────────────────────┐
│                        FRONTEND (Vue SPA)                     │
│                                                               │
│  ┌──────────┐   emits/props    ┌───────────────┐             │
│  │ MenuView │ ───────────────> │     App.vue   │             │
│  └──────────┘                  └───────┬───────┘             │
│                                         │ showGame/menu        │
│  ┌──────────┐                          ▼                     │
│  │ HudView  │◄──────────── GameView.vue ◄─ keydown + keyup    │
│  └──────────┘   watch(gameState)      (InputController)       │
│       ▲  render hold + queue canvases   ▲ TouchControls       │
│       │                                 │ (pointer, B3)       │
│  ┌────┴─────────────────────────────────┴───────────┐        │
│  │              Pinia: gameStore                   │          │
│  │  gameState(ref) · particles(ref)                │          │
│  │   • init / startGame / handleCommand            │          │
│  │   • ghostY только читает из движка (A7)         │          │
│  │   • updateParticles/spawnParticles              │          │
│  └────┬───────────────────────────────────────────┘          │
│       │ callbacks: onStateChange / onLineClear / onGameOver   │
│       ▼                                                        │
│  ┌──────────────────────── GameEngine (CQRS) ───────────────┐ │
│  │  handleCommand() → start/move/rotate/hold/drop/tick/pause…  │ │
│  │  handleQuery()  → getGameState/getNextPiece/getBoardState/  │ │
│  │                    getGhost                                  │ │
│  │  getGhostY()/landingRow() — единственный расчёт призрака    │ │
│  │   ├─ BoardManager (сетка, коллизии, clearLines)           │ │
│  │   ├─ PieceFactoryProvider / PieceFactory (7-bag)          │ │
│  │   └─ GAME_CONFIG / SCORING_CONFIG (frozen)                │ │
│  └───────────────────────────────────────────────────────────┘ │
└───────────────────────────────┬───────────────────────────────┘
                                │ (чистая логика — workspace-пакет `shared` (`shared/src`);
                                │  frontend и backend импортируют её по `@neon-tetris/shared/...`)
┌───────────────────────────────▼───────────────────────────────┐
│                        BACKEND (Node/Express)                  │
│  ┌─────────────┐   HTTP    ┌──────────────┐                    │
│  │ gameRouter  │ <────app> │ express app  │                    │
│  │ (REST scores)│          └──────────────┘                    │
│  └──────┬──────┘                                                  │
│         │ ScoreService                                            │
│         ▼                                                         │
│  data/scores.json   ←→   WebSocket roomServer (/ws)               │
└─────────────────────────────────────────────────────────────────┘
```

*Примечание: на диаграмме показан логический поток. Домен и движок физически живут в пакете
`shared` (корень репозитория, workspace `@neon-tetris/shared`) — общий и для frontend, и для
backend; на бэкенде к нему добавляются `roomServer`, `matchState` (реплей), `matchLog` и
`mpLogRouter` (детали — §4.5).*

### 4.1 Доменный слой (`shared/src/domain`)
Чистая, без-UI логика игры:
- **`types.ts`** — все типы и enum'ы проекта: `Cell`, `Position`, `Piece`, `GameState`,
  `Particle`, конфиги (`GameConfig`, `ScoringConfig`, `SpeedConfig`, `LockConfig`) и enum'ы `PieceType`, `GameMode`.
  Мёртвые `CellState`, `GameStateSnapshot`, `MoveAction`, `Action`, `TickResult`, `GhostPiece`
  удалены (блок 1 сингла, `docs/SINGLE_PLAYER_DECISIONS.md` E2). В `GameState` больше нет
  одиночного `nextPieceType`: очередь — `nextQueue: PieceType[]` (ближайшая фигура первая),
  плюс слот удержания `holdType: PieceType | null` и флаг `canHold: boolean`
  (блок 3 сингла, A4/A6).
- **`board.ts`** — класс `BoardManager`: создание/сброс сетки, `setCell`/`setCells`, валидация
  позиции (`isValidPosition`), коллизии (`hasCollision` = `!isValidPosition`, одно правило —
  одна реализация), `clearLines` (удаление заполненных строк),
  `getSnapshot`/`getCells`. **Ghost-расчёта здесь нет** (в предыдущей редакции документа он был
  приписан `board.ts` ошибочно): единственный расчёт — в движке: `GameEngine.landingRow()` + `getGhostY()` (общий шаг с `hardDrop`),
  Стор и рендерер читают готовое `GameStateDTO.ghostY`. Проверка game-over вынесена в движок (`GameEngine.spawnNextPiece`).
- **`pieces.ts`** — таблица форм всех 7 фигур (`PIECE_SHAPES`, каждая из 4 ориентаций =
  корректный тетромино по 4 клетки, все — истинные 90°-повороты) + экспортируемый
  **`PIECE_COLOR_INDEX`** (`PieceType` → индекс палитры `CELL_COLORS`; раньше был приватным `COLORS`,
  из-за чего HUD красил превью по строковому enum и получал один цвет на все фигуры — C1, закрыто в блоке 3);
  классы `PieceFactory` (7-bag рандомизатор с Fisher–Yates), `PieceFactoryProvider`, и вспомогательная
  функция **`buildPiece(type, shape)`** — собирает `{type, shape, colors}` под заданную ориентацию.
  При повороте движок пересобирает фишку через `buildPiece` (раньше менялись только индекс
  вращения и `shape`, но не цвета → «кривые» фигуры). Импортируется в `game-engine.ts` и `HudView.vue`.
- **`game-config.ts`** — замороженные константы: `SCORING_CONFIG`, `SPEED_CONFIG`, `LOCK_CONFIG`
  (`delayMs: 500`, `maxResets: 15`), `QUEUE_SIZE` (= 3), `GAME_CONFIG` (10×20, включает `lockConfig`);
  плюс `HARDCORE_SPEED_MULTIPLIER` и функция **`dropInterval(level, mode)`** —
  единственный источник интервала гравитации (блок 2 сингла, A1).

### 4.2 CQRS (`shared/src/cqrs`)
- **`commands.ts`** — enum `CommandType` и набор интерфейсов команд с `payload`.
  `RotatePiece.payload.direction` принимает `'cw' | 'ccw' | '180'` (блок 3, A5); добавлена
  `HoldPiece` без payload (блок 3, A4).
- **`queries.ts`** — enum `QueryType` и интерфейсы запросов.

### 4.3 Игровой движок (`GameEngine`, `shared/src/engine/game-engine.ts`)
Сердце логики. Хранит приватное состояние (сетка, текущая фигура, позицию, вращение,
счёт, уровень, линии, комбо, флаги) и exposes его через:
- **Команды** — `handleCommand()` = `switch` с сужением типа (не `handlerMap`): StartGame, MovePiece
  (`left`/`right`/`down`, где `down` = soft drop), RotatePiece (`cw` / `ccw` / `180`, wall-kick SRS + мгновенная смерть в Hardcore, причина пишется в `overReason`), SoftDrop,
  HardDrop, HoldPiece, Tick (`payload: { dt: number }`), Pause/Resume. Вращение больше не проходит через `MovePiece`
  (блок 1 сингла, B4).
- **Гравитация принадлежит движку** (блок 2 сингла, A1/A2/A8): `tick(dtMs)` копит `gravityAccumulator`
  и выполняет `while (accumulator >= dropInterval(level, mode))`; автопадение работает в обоих режимах
  (в Hardcore интервал пополам); дельта кадра ограничена `MAX_TICK_DELTA_MS = 250`; после фиксации
  фигуры остаток времени не «доигрывается» новой фигуре. UI передаёт только прошедшее время.
- **Lock delay (блок 3, A3)** — `tick()` развилён по состоянию фигуры: если она уже на опоре
  (`isGrounded()`), время кадра идёт в `lockAccumulator` и фигура фиксируется при
  `lockAccumulator >= LOCK_CONFIG.delayMs` (500 мс); иначе работают обычные гравитационные шаги.
  Успешные перемещение/поворот на опоре вызывают `onSuccessfulManipulation()`: таймер обнуляется,
  но не более `LOCK_CONFIG.maxResets` (15) раз — 16-й манёвр фиксирует фигуру. Отказавший ход
  таймер не сбрасывает; приземление от гравитации начинает отсчёт 500 мс со следующего `Tick`
  (фигура не фиксируется в том же кадре); soft drop на пол и hard drop фиксируют сразу.
  Пауза и фоновая вкладка таймер не тратят — он двигается только `dt`-ом.
- **Hold и очередь (блок 3, A4/A6)** — `nextQueue: PieceType[]` всегда держит `QUEUE_SIZE` (3)
  фигур и пополняется из фабрики; `holdPiece()` меняет активную фигуру местами со слотом `holdType`
  один раз на фигуру (`canHold`), сбрасывает позицию спавна, `lockAccumulator`, `lockResets` и
  `gravityAccumulator`, очков не даёт. Очередь сдвигается при фиксации фигуры и при hold.
- **Запросы** — `handleQuery()`: GetGameState / GetNextPiece / GetBoardState.
- Вспомогательное: спавн фигур (`spawnNextPiece`, `spawnPiece`, проверка game over), размещение и
  подсчёт очков (`placePiece`, `calculateScore` с комбо-множителем). **Поворот** — в
  `rotatePiece`: `cw`/`ccw` дают ±1 шаг индекса, `180` — два шага за одну команду
  (`KICKS_JLSTZ`/`KICKS_I` содержат ключи `0>2`, `2>0`, `1>3`, `3>1`; у `O` — только `(0,0)`),
  затем пробуются wall-kick'и SRS, а при успешном повороте фишка пересобирается через
  `buildPiece(type, rotatedShape)` (форма + цвета остаются согласованными). Система частиц в
  движке удалена (B6); визуальные эффекты — в хранилище/UI.

### 4.4 Pinia + UI
- **`gameStore.ts`** — мост между UI и движком: держит `gameState` (DTO) и `particles`,
  инстанцирует один `GameEngine`, переводит результат запроса в DTO (`GameStateDTO` включает
  `nextQueue: string[]`, `holdType: string | null`, `canHold: boolean`), читает из движка позицию
  «призрачной» фигуры (`engine.getGhostY()`), не ведя свою копию обхода доски. Обработкой клавиатуры стор **больше не занимается** — метод
  `handleKey` удалён в блоке 4 сингла, единственный путь ввода — слой `shared/input/` (см. 4.4.1).
  Экземпляр движка создаёт **только** `App.vue` в `onMounted` (C6: дублирующий `init()` из `MenuView`
  удалён — каждый монтаж меню подменял бы движок). Действия стора: `init`, `startGame`,
  `handleCommand`, `togglePause` (пауза и возобновление одним переключателем, C2), `stopGame`
  (C5: выход в меню гасит движок без отправки счёта), `updateState`, `spawnParticles`,
  `updateParticles`; `playerName` — ref из `localStorage` с нормализацией под потолок бэкенда (C4).
- **4.4.1 Слой ввода `shared/src/input/` (блок 4 сингла, B1/B2/B3):**
  - `input-actions.ts` — словарь `InputAction` и `KEY_MAP` (клавиша → действие), `HELD_ACTIONS`
    (`left`, `right`, `softDrop` — только они автоповторяются), `isModifiedCombo()` (Ctrl/Alt/Cmd
    остаются браузеру), `actionToCommand()` — переход к командам CQRS.
  - `repeat-controller.ts` — DAS/ARR: первый ход нажатием, далее `dasMs` пауза и `arrMs` между
    повторами; максимум один повтор за вызов `update()`; часы и диспетчер инъекционные, DOM не
    используется (тестируется фейковыми таймерами Jest).
  - `input-controller.ts` — единственный переводчик сырых событий в действия: `handleKeyDown`
    (игнорирует `e.repeat` и модифицированные комбинации), `handleKeyUp`, `pressAction`/
    `releaseAction` (тач), `update()` раз в кадр, `releaseAll()` при паузе/blur/unmount.
  - `touch.ts` + `TouchControls.vue` — определение сенсорного устройства
    (`matchMedia('(pointer: coarse)')`, переключатель `window.__FORCE_TOUCH_CONTROLS`) и панель кнопок
    для мобильных; действия те же, что у клавиатуры, поэтому тайминг и механика не дублируются.
  - `GameView.vue` создаёт `InputController` и свой `requestAnimationFrame`-цикл для ввода
    (DAS/ARR не зависят от цикла гравитации `GameBoard`); `fireAction()` решает, что действие
    значит: `pause` → `gameStore.togglePause()`, остальное → `gameStore.handleCommand(actionToCommand(...))`.
- **Компоненты:**
  - `App.vue` — переключатель между меню и игрой (`v-if="showMenu"` / `v-else`). Важно:
    `showMenu` должен быть в `return {}` из `setup()` (иначе шаблон падает с «property not defined»).
  - `GameView.vue` — контейнер: слушатели `keydown` и `keyup` на `document`, `Escape` (C7: сначала
    снять паузу, иначе меню), `Enter` после game over (рестарт тем же режимом), `window blur` и
    `visibilitychange` → `releaseAll()`, собственный rAF-цикл `input.update()`, тач-панель
    `<TouchControls :input="input" />` и мобильный медиа-запрос (`max-width: 900px`).
  - `GameBoard.vue` — canvas-рендер (сетка, уложенные ячейки, ghost, текущая фигура,
    частицы, оверлеи паузы/game over) и **игровой цикл** на `requestAnimationFrame`: каждый кадр
    отдаёт движку прошедшее время (`Tick` + `dt`), интервал и аккумулятор в UI больше не живут
    (блок 2 сингла). Рисует текущую фигуру по `currentPiece.shape`.
  - `HudView.vue` — HUD (счёт/уровень/линии/комбо), слот удержания («УДЕРЖАНИЕ») и превью
    очереди из `QUEUE_SIZE` фигур («СЛЕДУЮЩИЕ») на canvas'ах 76×76: прозрачность по удалённости
    от текущей фигуры (`QUEUE_OPACITY = [1, 0.6, 0.35]`), слот hold затемняется до `0.4`, когда
    hold на эту фигуру уже использован (`canHold === false`). Геометрия превью — `PIECE_SHAPES[type][0]`,
    цвет — `PIECE_COLOR_INDEX` (общая палитра с доской, C1). Кнопки паузы; рендерится через
    **`<template>`** (раньше был строковый `render()`, отдававший HTML как текстовый узел →
    пустой экран; см. errors.md §H). Использует `gameStore.gameState`.

### 4.5 Backend
- **`index.ts`** — Express + HTTP-сервер (порт `PORT || 3000`), роутинг `/api`,
  WebSocket-сервер (`ws`, режим `noServer`) и хендлер `upgrade` для подключения по `/ws`.
  Один экземпляр `ScoreService` создаётся в `index.ts` и передаётся всем роутерам
  (`/api/health`, `/api`, `/api/mp`), чтобы health-проверка описывала ровно то хранилище, которым
  пользуется игра. Один `MatchLogStore` + `RoomServer` на процесс; `index.ts` же навешивает
  heartbeat ws-ping и транспортные счётчики (`transportStats`) на каждый сокет.
  Порядок подключения критичен: `/api/health` → `createGameRouter` → `createMpLogRouter` →
  `express.static(frontend/dist)` → SPA catch-all `app.get('*')`. Если поставить health
  после статики, `GET /api/health` вернёт HTML вместо JSON.
- **`roomServer.ts`** — мультиплеерные комнаты (MP block B/C/D): коды комнат, lifecycle
  `lobby→playing→over`, ready/старт с общим seed, grace/rejoin-токены, чат, лимиты на
  соединение, верифицированная ретрансляция `piece_lock`, доставка `garbage_arrive` по
  `applyAt` (sweep каждые 250 мс), time-limit матча, быстрые фразы в матче (rate limit
  3 с/игрок, отдельный от лобби-чата канал); heartbeat и `maxPayload` навешаны в `index.ts`.
- **`matchState.ts`** — серверный реплей каждой идущей партии: собственный `BoardManager` +
  тот же seeded bag на игрока; каждый `piece_lock` проверяется (шаг, идентичность фигуры
  через spawned/held-зеркало с флагом `holdExtra`, границы, overlap, опора, точный счёт
  клиренсов), нарушение — `invalid_move` + terminate + forfeit; принятые клиренсы считают
  атаку (combo, perfect clear, counteract, cap) и ставят garbage в очередь с очередью-задержкой.
- **`scoreService.ts`** — persistence очков в `data/scores.json`: сохранение, топ-очки,
  лидерборд (по игроку/режиму), статистика по игроку; плюс read-only `health()` —
  проверка, что каталог данных существует, `scores.json` парсится как массив
  (отсутствующий файл = чистая установка, `count: 0`, а не ошибка) и что каталог
  доступен для записи. Проверка записи пишёт в отдельный файл `.health-probe` рядом с
  `scores.json` и удаляет его в `finally`: `health()` никогда не трогает `scores.json`
  и не меняет его mtime.
- **`gameRouter.ts`** — REST: `POST /api/score`, `GET /api/scores`, `/leaderboard`,
  `/player/:name`.
- **`healthRouter.ts`** — `GET /api/health`: всегда JSON, `200` когда все проверки ok и
  `503` когда хотя бы одна degraded. Ответ: `{ status, timestamp, uptimeSec, version,
  checks: { db, static, websocket, runtime, api } }`.
  - `db` — из `ScoreService.health()`: `writable`, `count`, `bytes`, `mtimeMs`;
  - `static` — `frontend/dist/index.html` существует и в `frontend/dist/assets` есть
    хотя бы один файл (иначе собранный SPA не отдаётся → degraded);
  - `websocket` — число живых клиентов (`wss.clients.size`, провайдером передаёт
    `index.ts`) и путь апгрейда `/ws`;
  - `runtime` — версия Node, uptime, RSS, `NODE_ENV`, `PORT`;
  - `api` — самопроверка `/api/scores` и `/api/leaderboard` через тот же `ScoreService`
    (без HTTP-запроса к самому себе), с числом записей.
  Версия берётся из `APP_VERSION` (build-arg Dockerfile: `docker-compose.yml` →
  `build.args.APP_VERSION`, значение вычисляет `deploy.sh` из клонированного репозитория
  в формате `2.{YY}.{MM}.{git short hash}`; мажор 2 — мультиплеерный MVP, источник
  формата — `scripts/app-version.cjs`, он же попадёт в FE-бандл), иначе из
  `backend/package.json` (`2.26.11`), иначе `unknown`. Пустой `APP_VERSION` (обычный `docker compose build` без аргумента)
  считается незаданным — срабатывает фолбэк на `package.json`. Каждая проверка обёрнута в `try/catch`: упавшая проверка делает
  отчёт degraded, но никогда не роняет эндпоинт; в payload нет ни абсолютных путей,
  ни секретов.
- **`mpLogRouter.ts`** — `GET /api/mp/matches[/:file][/replay]` под `MP_ADMIN_TOKEN`
  (без токена — 503, логи остаются только по SSH). Для **идущего** матча API маскирует будущее:
  `seed → null`, `nextType` вырезается, `rows` заменяются на `rowsCount`, ставится
  `X-MP-Redacted: match_live`; после `match_over`/`match_closed` возвращается всё.
- **`matchLog.ts`** (`MatchLogStore`) — на каждый матч один append-only JSONL в
  `backend/data/mp-matches/` (`match_start` с составом/сидом/конфигом, каждый `piece_lock`
  с вердиктом реплея, `garbage_scheduled`/`garbage_cancelled`, `resync_requested`,
  `socket_closed`, `match_over` с `rngCalls`, `match_closed`); схема лога v3 описана в
  `docs/MP_NETWORK.md` §8.
- **`tools/mpReplay.ts`** — офлайн-реплей лога реальным `MatchState` (`npm run mp:replay`,
  код возврата 1 при расхождении; `--diagnose` печатает diag-сводку на одном экране).
  Чтение прод-логов с сервера — `scripts/mp-logs.mjs` (`npm run mp:logs`).

---

## 5. Поток данных

### 5.1 Запуск игры
```
MenuView.startGame(mode) → gameStore.startGame(mode)
   → engine.handleCommand({StartGame, payload:{mode}})
     → reset() + spawnNextPiece(); isRunning=true
     → nextQueue пополняется до QUEUE_SIZE (3), holdType=null, canHold=true
gameStore.updateState() → пересчёт DTO + ghostY → re-render
```

### 5.2 Ввод игрока → движок
```
keydown / keyup (в GameView) → InputController
   ├ e.repeat === true или Ctrl/Alt/Cmd → событие отброшено (автоповтор ОС не управляет игрой)
   ├ held-действие (left/right/softDrop): press сразу + DAS 167 мс + ARR 33 мс в RepeatController
   │     └ каждый кадр input-цикла: input.update() → максимум один повтор
   └ одноударное действие (rotate/180/hold/drop/pause): стреляет один раз
→ GameView.fireAction(action)
   ├ pause → gameStore.togglePause()
   └ иначе → gameStore.handleCommand(actionToCommand(action))
      → engine.handleCommand({MovePiece/Rotate(cw|ccw|180)/SoftDrop/HardDrop/HoldPiece/Pause…})
        → изменение приватного состояния + onStateChange()
gameStore.updateState() → gameState.value = {...}  → watch() → GameBoard.render() + HudView (превью очереди/hold)
тач-кнопки (TouchControls) идут тем же путём: pressAction()/releaseAction() → тот же RepeatController
```

### 5.2.1 Выход в меню и заброс партии (C5/C6, блок 6)
```
Esc / «📋 Меню» → App currentView='menu' → GameView unmount
   → gameStore.stopGame() → engine.stop(): _isRunning=false, onStateChange()
     onGameOver НЕ вызывается → POST /api/score не происходит (заброшенная партия вне лидерборда)
   → GameBoard unmount → cancelAnimationFrame (цикл гравитации больше не крутится)
повторный «ИГРАТЬ» → gameStore.startGame(mode) → engine.StartGame → обычная новая партия
```

### 5.3 Игровой цикл рендера (GameBoard.vue)
`requestAnimationFrame(gameLoop)` каждую итерацию:
1. вычисляет `dt`;
2. пока игра идёт (не пауза и не game over), отправляет движку `Tick` с `{ dt }` в миллисекундах —
   решение «упала ли фигура» принимает движок (блок 2 сингла);
3. обновляет частицы (`updateParticles(dt)`);
4. рисует всё на canvas.

### 5.4 Подсчёт очков и лидерборд
```
placePiece() → clearLines() > 0
   → score += calculateScore(lines, combo) (комбо-множитель 1.5)
   → level = floor(linesCleared/10)+1
   → onLineClear() → spawnParticles()
После партии (POST /api/score) → ScoreService.saveScore() → data/scores.json
```

### 5.5 WebSocket (мультиплеер, реализовано)
Один эндпоинт `/ws` (`noServer` + ручной `upgrade` в `index.ts`, `maxPayload` 16 КиБ,
heartbeat: серверный ws-ping 30 с + клиентский app-ping 25 с). Протокол типизирован и живёт в
общем пакете: `shared/src/net/protocol.ts` (`ClientMsgType` / `ServerMsgType`, payload'ы).
Группы сообщений — комнаты (`create_room`, `join_room`, `rejoin_room`, `set_ready`, `leave_room`,
`chat`, `fast_phrase`, `room_created`/`room_snapshot`/`player_joined`/`player_left`) и матч
(`game_start` с общим seed, `piece_lock` → релей `piece_locked`, `garbage_arrive`/`garbage_applied`,
`resync_request`, `conn_test`/`conn_test_ack`, `surrender`, `match_over`, `pong`, `error`).
Клиент — `frontend/src/stores/multiplayerStore.ts` (WS + реконнект + rejoin по токену); сервер —
`RoomServer` (lifecycle, grace/rejoin, форфейты) + реплей каждого матча в `MatchState`.
Состояние комнат — в памяти процесса (рестарт деплоя убивает матчи — принято для v1, MP_RECON §4).
Полная механика сети (часы, потери, ресинхрон, диагностика, логи): `docs/MP_NETWORK.md`.

---

## 6. Конкурентность и тайминг

- Движок — **single-threaded** JS: все мутации состояния происходят синхронно внутри
  обработчиков команд; нет асинхронности в игровой логике.
- Рендер — `requestAnimationFrame` (≈60 fps), развязан от игрового темпа: UI отдаёт движку
  прошедшее время (`Tick` + `dt`), а **накопитель времени** (`gravityAccumulator`) и интервал
  (`dropInterval`) живут в движке (блок 2 сингла). Дельта кадра, которую движок принимает,
  ограничена `MAX_TICK_DELTA_MS = 250` мс.
- Lock delay (`lockAccumulator`, `lockResets`) тоже двигается **только `dt`-ом** (блок 3): ни `Date.now()`,
  ни таймаутов в движке нет, поэтому пауза и фоновая вкладка не «проедают» 500 мс и не дают лишних
  сбросов таймера.
- Частицы реализованы **одной системой** в хранилище (`store.particles`, рендерит GameBoard); движковая система частиц удалена (B6 — была мёртвой, не связана с очисткой строк).
- Persistence — атомарная запись через temp + rename (D3), конкурентность/блокировки на уровне ОС.

---

## 7. Конфигурирование

Игра полностью параметризуется через `game-config.ts`: размер поля (10×20), кривая скорости
(`initialInterval=800`, `intervalDecrease=50`, `minInterval=50`), `HARDCORE_SPEED_MULTIPLIER=0.5`,
`LOCK_CONFIG` (`delayMs=500`, `maxResets=15`), `QUEUE_SIZE=3` и таблица очков
(`single/double/triple/tetris/softDrop/hardDrop`, комбо-множитель 1.5).
Интервал гравитации берётся из одной функции — `dropInterval(level, mode)`. Изменение любого
параметра не требует правки игровой логики.

---

## 8. Ключевые решения и trade-offs

| Решение | Обоснование / компромисс |
|---------|--------------------------|
| CQRS в движке | Чёткое разделение мутаций/чтения; но добавляет обёртку `handlerMap`/switch и касты `any`. |
| Домен — workspace-пакет `shared` | Логика вынесена из UI-проекта в корневой пакет `@neon-tetris/shared` (MP блок A): frontend и backend импортируют её по подпутям, общий код компилируется один раз. Прежнее состояние (домен внутри `frontend/src` + неиспользуемый alias `@shared/*`) удалено |
| Ghost через вычисление в store | Позиция ghost считалась в Pinia (`getGhostY`) своей копией проверки коллизий; координаты были рассинхронизованы (B2). С блока 5 (A7) единственная реализация — `GameEngine.landingRow()`/`getGhostY()`, общий шаг с `hardDrop`; стор отдаёт рендереру только число `ghostY`. |
| Один `togglePause` и одна кнопка (C2) | ⏸/▶ — один элемент под управлением `isPaused`; второй обработчик (`resumeGame`) удалён: два пути паузы неизбежно разъезжаются. |
| Подсказки клавиш как данные (`CONTROL_HINTS`) | Меню и HUD рендерят один список; тест требует, чтобы каждый заявленный ключ был в `KEY_MAP` или в `VIEW_HINT_KEYS`. Минус: список надо руками синхронизировать с картой. |
| Имя игрока в `localStorage` (C4) | Клиентская нормализка повторяет потолок бэкенда (32), но доверять ей нельзя: настоящая защита очков — потолок и rate-limit (D1/D2, блок 7). |
| Скользящее окно на `POST /score` (D1) | `RateLimiter` свой, без `express-rate-limit`: 60 с / 30 запросов на IP, `429` + `Retry-After`, проверка до разбора тела (отклонённый запрос не доходит до `ScoreService`). Честная подпись результата требует серверной сессии — это решение отложено до мультиплеера, поэтому окно, а не аутентификация. |
| `app.set('trust proxy', 1)` | Без него за nginx-proxy ключом лимита стал бы адрес контейнера-прокси, и лимит гасил бы весь сайт разом. Компромисс: заголовок `X-Forwarded-For` доверяется на одном хопе — при запуске без прокси (напрямую) нужно `TRUST_PROXY=0`. |
| `engine.stop()` без `onGameOver` (C5) | Заброшенная партия не имеет права на `POST /api/score`. Компромисс: продолжить прерванную партию нельзя — только новая. |
| 7-bag рандомизатор | Гарантирует равномерное распределение фигур; реализован вручную (Fisher–Yates). |
| Файловая persistence вместо БД | Простота; запись теперь атомарная (temp+rename, D3). Зависимости `better-sqlite3`/`uuid` удалены из deps (C3). |
| Состояние MP — в памяти процесса | Комнаты/матчи живут в памяти бэкенда: рестарт деплоя убивает идущие матчи (место держится `MP_REJOIN_GRACE_MS`=120 с, дальше forfeit). Принято для v1: окно деплоя короткое, рейтинг не начисляется. Масштабирование (внешнее хранилище комнат) — не делалось |

---

## 9. Зависимости между модулями (сводка)

- `App.vue` → `MenuView`, `GameView`, `RoomView`, `MultiplayerGameView`; `main.ts` → `App`.
- `gameStore` → `GameEngine`, домен, CQRS, конфиг; управляет движком через callbacks.
- `GameBoard`/`HudView` → `gameStore.gameState` (watch/ref); `GameBoard` рисует canvas + цикл tick.
- `RoomView`/`MultiplayerGameView` → `multiplayerStore` (WS-клиент, матч с seed, тени соперников из релеев).
- `multiplayerStore` → `shared/src/net/protocol.ts` (типы сообщений), `GameEngine` (локальный движок матча).
- `GameEngine` → `BoardManager`, `PieceFactoryProvider`, `PIECE_SHAPES`, конфиги, CQRS.
- Backend: `index.ts` → `RoomServer`, `MatchLogStore`, `ScoreService`, роутеры (game/health/mpLog);
  `RoomServer` → `MatchState` (реплей) + `MatchLogStore` (запись); `gameRouter` → `ScoreService`;
  `mpLogRouter` → `MatchLogStore`; `mpReplay.ts` → `MatchState` + протокол (офлайн-разбор логов).
