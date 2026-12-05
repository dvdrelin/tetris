# 🎮 Neon Tetris

Красочный, яркий аркадный Тетрис с неоновой стилистикой на Vue 3 + Express.

## ✨ Особенности

- **Неоновая графика** — светящиеся блоки, частицы, анимированный фон
- **2 режима** — Аркадный (авто-дроп, комбо) и Хардкор (мгновенная смерть при блокировке)
- **7-Bag randomizer** — честное распределение фигур; seed-PRNG — общий мешок на MP-матч
- **Ghost piece** — предсказание места падения (единственный расчёт — в движке, `GameEngine.getGhostY()`)
- **Комбо-система** — множитель за последовательные очистки
- **Таблица рекордов** — сохранение лучших результатов на сервере
- **Канонические SRS wall kicks** — 8 направленных пар 90°-поворотов + 180°, отдельные таблицы для I и JLSTZ
- **Мультиплеер (выпущен)** — комнаты по коду, матчмейкинг-очередь,
  лиги heads-up (1v1), shortlist (FFA до 4) и bo4-серии; garbage-атаки, зрители,
  реконнект/rejoin; рейтинг ELO с профилями и Match Score; AFK-детект; серверный реплей проверяет каждый лок,
  логи матчей и офлайн-реплей
- **Мобильное управление** — тач-панель кнопок, тот же путь ввода, что у клавиатуры

> **Ввод:** клавиатура (слушатели `keydown`/`keyup` в `GameView.vue` → `InputController`
> (`shared/src/input/`) → `gameStore.handleCommand`) и, на сенсорных устройствах
> (`matchMedia('(pointer: coarse)')`), панель `TouchControls.vue`. Оба пути порождают одни и
> те же `InputAction` — тайминг (DAS/ARR) и механика не дублируются.

## 🎮 Управление

| Клавиша | Действие |
|---------|----------|
| ← → / A D | Движение (DAS 167 мс / ARR 33 мс) |
| ↑ / W / X | Вращение CW |
| Z / Q | Вращение CCW |
| R | Вращение 180° |
| ↓ / S | Soft Drop |
| Space | Hard Drop |
| C / Shift | Hold |
| P | Пауза |
| Esc | Снять паузу, иначе выход в меню |
| Enter | Рестарт после Game Over |

Карта клавиш — единый источник `KEY_MAP` в `shared/src/input/input-actions.ts`; подсказки меню и HUD
рендерятся из того же `CONTROL_HINTS`.

## 🚀 Запуск локально

```bash
npm install
npm run dev          # shared (tsc -w) + frontend (:3001) + backend (:3000)
npm run build        # shared (tsc) + backend (tsc) + frontend (vue-tsc + vite build → frontend/dist)
```

## 🌿 Ветвление (регламент)

Вся работа ведётся в отдельных ветках **`dev/{имя-на-английском}`**, ответвленных от
**`develop`**; прямых коммитов в `develop` и `main` нет. `main` содержит только релизы/прод.
Полный регламент (именование, сливы с сохранением линейной истории, версии и теги) —
[docs/WORKFLOW.md](docs/WORKFLOW.md).

## 🐳 Деплой с Docker

### Docker Compose (с HTTPS)

```bash
# Запустить nginx-proxy + Let's Encrypt
cd nginx-proxy && docker compose up -d

# Запустить Neon Tetris
cd .. && docker compose up -d
```

### Доступ

- 🔒 **HTTPS:** https://ntetris.ddns.net (Let's Encrypt)
- 🔀 **HTTP → HTTPS:** http://ntetris.ddns.net → https://ntetris.ddns.net

### Docker (без прокси)

```bash
# Собрать образ
docker build -t neon-tetris .

# Запустить
docker run -p 3000:3000 neon-tetris
```

### SSH-деплой одним скриптом

```bash
bash deploy.sh root <HOST> 3000        # SSH key по умолчанию: ~/.ssh/id_ed25519
```

`deploy.sh` работает только через Docker: клонирует репозиторий на сервер, синхронизирует
`rsync`-ом (не трогая `backend/data` и `nginx-proxy`), вычисляет `APP_VERSION` в формате
`2.<YY>.<MM>.<git short hash>` (например `2.26.11.317de99`; мажор ставится вручную —
2 = мультиплеерный MVP), передаёт её build-аргом в `docker compose build` (оттуда — в
ENV контейнера для `GET /api/health` и в FE-бандл: чип версии в правом верхнем углу меню)
и сам проверяет ответ сайта, `GET /api/health` (снаружи и изнутри
контейнера), JSON API, совпадение `version` из health с вычисленной и совпадение хэша бандла
«отдаётся / в образе».
PM2 в скрипте больше нет — этого контура на сервере тоже нет. Процедура и проверки:
`docs/SESSION_CONTEXT.md` → «Боевое окружение (действующий деплой)».

## 📁 Структура проекта

```
tetris/
├── shared/src/               # @neon-tetris/shared — общая доменная логика (workspace-пакет)
│   ├── domain/               #   types, board, pieces (SRS-матрицы), player-name, matchScore (Match Score — блок H)
│   ├── engine/               #   game-engine.ts (GameEngine, SRS-кики), seed-PRNG
│   ├── cqrs/                 #   commands, queries
│   ├── input/                #   input-actions (KEY_MAP), repeat-controller (DAS/ARR), touch
│   ├── net/                  #   protocol.ts — типизированный WS-протокол MP
│   └── config/               #   game-config, control-hints
├── frontend/src/             # Vue 3 + Pinia + TypeScript
│   ├── components/           # MenuView, GameView, GameBoard, HudView, LeaderboardView,
│   │                         # RoomView, LobbyView, MultiplayerGameView, SpectatorView, TouchControls
│   ├── engine/               # renderer.ts (canvas-рендер по DTO из стора)
│   └── stores/               # gameStore, leaderboardStore, multiplayerStore
├── backend/src/              # Express + ws
│   ├── servers/              # roomServer.ts — MP-комнаты (пришёл на смену удалённого GameServer)
│   ├── routes/               # gameRouter, healthRouter, mpLogRouter (/api/mp/matches — под токеном),
│   │                         # mpRoomsRouter (/api/mp/rooms), mpProfileRouter (/api/mp/profile)
│   ├── services/             # scoreService, matchState (серверный реплей), matchLog (JSONL),
│   │                         # profileService (профили + рейтинг ELO), matchmaker (очередь)
│   ├── tools/                # mpReplay.ts — офлайн-реплей логов матчей
│   └── config/               # mpConfig (лимиты/тайминги), mpBalance (зеркало 02_GAME_CONFIG.json)
├── scripts/                  # app-version.cjs (формат версии), mp-logs.mjs (чтение логов MP)
├── tests/                    # E2E тесты (Playwright)
├── frontend/tests/, backend/tests/   # Unit тесты (Jest)
├── design.game/              # дизайн-доки: GDD, конфиг, диаграммы, зрители (04), рейтинг (05), deep-dive (06), AFK (07)
├── nginx-proxy/              # Nginx proxy + Let's Encrypt
├── docs/                     # Документация
└── app.js                    # legacy-версия игры: НЕ подключается к frontend/index.html и не участвует в сборке
```

## 📚 Документация

| Документ | Описание | Статус |
|----------|----------|--------|
| [PLAN.md](docs/PLAN.md) | **Главный план** — фазы 1–5 + деплой-контур | v1.6 |
| [WORKFLOW.md](docs/WORKFLOW.md) | **Регламент разработки** — ветвление dev/* от develop, сливы, релизы | действует |
| [PHASE1_FIXES.md](docs/PHASE1_FIXES.md) | **Фаза 1: Исправление багов** — Game Over, score, menu, leaderboard | ✅ Завершено (история) |
| [PHASE2_ARCHITECTURE.md](docs/PHASE2_ARCHITECTURE.md) | **Фаза 2: Архитектура + Тесты** — SRP, render loop fix | ✅ Завершено (история) |
| [PHASE3_MULTIPLAYER.md](docs/PHASE3_MULTIPLAYER.md) | **Фаза 3: Мультиплеер** — MVP-скоуп, протокол, flow | ✅ Завершено (MVP) |
| [MP_RECON.md](docs/MP_RECON.md) | Разведка MP: решения (§6) и журнал реализации блоков A–D + раунды | актуально |
| [MP_NETWORK.md](docs/MP_NETWORK.md) | Сетевая механика MP: транспорт, потери, ресинхрон, диагностика, логи | актуально |
| [SINGLE_PLAYER_DECISIONS.md](docs/SINGLE_PLAYER_DECISIONS.md) | Решения по синглу (блоки 1–7): механика, управление, UI, бэкенд | ✅ Завершено |
| [architecture.md](docs/architecture.md) | **Архитектура** — слои, потоки данных, решения, trade-offs | актуально |
| [ROTATION_SYSTEM_REFERENCE.md](docs/ROTATION_SYSTEM_REFERENCE.md) | **Вращение фигур** — матрицы и SRS kick-таблицы боевого движка | актуально |
| [errors.md](docs/errors.md) | **Реестр ошибок** A–I со статусами «исправлено» | перепроверен аудитом |
| [AUDIT_REPORT.md](docs/AUDIT_REPORT.md) | **Аудит**: противоречия доков ↔ кода, регрессия вращения, P0–P3 и замеры | история (§1–§10 — до починки; §12.4 обновлён) |
| [SESSION_CONTEXT.md](docs/SESSION_CONTEXT.md) | **Контекст сессии** — полное состояние проекта и журнал раундов | актуально |
| [design.game/README.md](design.game/README.md) | Дизайн-доки: GDD, балансный конфиг, диаграммы, зрители (04), рейтинг (05), deep-dive (06), AFK-детект (07) | дизайн-база + статус реализации |

## 🧪 Тестирование

```bash
npm run test            # Jest (frontend + backend workspaces)
npm run test:e2e        # Playwright E2E
npm run mp:logs         # чтение логов MP-матчей с сервера (нужен MP_ADMIN_TOKEN)
npm run mp:replay -- <файл> [--diagnose]   # офлайн-реплей лога матча
```

**Результаты (актуально на 2026-12-05, develop @ `06e91c2`):**
- Frontend unit: **310 тестов** (движок, board, pieces, renderer, rotation-geometry/-kicks, seeded bag,
  garbage, mechanics, input, multiplayerStore, protocol, UI, профиль/лобби)
- Backend unit: **273 теста** в 18 suitах (scoreService, gameRouter, health, rateLimit, roomServer —
  grace/reconnect, рейтинг и AFK-детект, matchState, matchLog, mpResync, mpConnTest, mpLockShape,
  sharedEngine, gameConfigSchema, mpMatchIntegration)
- E2E (Playwright): **67 тестов** в 18 файлах (game flow, keyboard, пауза/рестарт, leaderboard +
  деградация, health, меню-раскладка на 6 разрешениях, touch, имя игрока, rate-limit,
  MP-комната, shortlist, bo4-серия, матчмейкинг, наблюдатель, лобби, причина смерти в хардкоре,
  UI-обратная связь)

## 🔒 Зависимости

`npm audit` → **found 0 vulnerabilities** (было 42: 7 moderate / 35 high). Удалён неиспользуемый
`ssh-mcp` и мёртвые `@types/uuid` / `@types/better-sqlite3`; обновлены `vite 8.3.2`,
`@vitejs/plugin-vue 6.0.9`, `jest 30.5.2`, `ts-jest 29.4.14`, `@types/jest 30.0.0`, `express 4.22.3`,
`tsx 4.23.15` (вместо `ts-node-dev`), `@vue/test-utils 2.5.1`. Конфиг Vite — `frontend/vite.config.mts`
(ESM). Подробности: `docs/AUDIT_REPORT.md` §12.7 и `docs/errors.md` E2.

В PowerShell шимы `npm.ps1` и `npx.ps1` блокируются политикой выполнения — работают `npm.cmd` и `npx.cmd`,
либо прямые бинарники:
`node node_modules\jest\bin\jest.js --config frontend\jest.config.js`,
`node node_modules\@playwright\test\cli.js test --config tests\playwright.config.ts`.
Раньше весь npm ломался из-за `proxy`/`https-proxy` на мёртвый `127.0.0.1:1301` в пользовательском
`%USERPROFILE%\.npmrc` (`ECONNREFUSED`); эти строки удалены — реестр доступен напрямую
(подробности: `docs/AUDIT_REPORT.md` §12.5).

## 🏗 Архитектура

- **Monorepo, 3 workspace-пакета**: `shared` (`@neon-tetris/shared` — домен, движок, ввод, CQRS,
  WS-протокол), `frontend` (Vue 3 + Pinia), `backend` (Express + ws). Фронт и бэк импортируют
  общий код по подпутям `@neon-tetris/shared/...`
- **CQRS** — Commands (Start, Move, Rotate, Drop, Hold, Tick) / Queries (GetState, GetNextPiece, GetBoardState);
  query-путь реализован в движке, но UI им не пользуется (см. `docs/errors.md` C2 — открыто намеренно)
- **OOP** — GameEngine, BoardManager, PieceFactory
- **SOLID** — каждая ответственность в отдельном классе
- **Pinia** — state management (gameStore, leaderboardStore, multiplayerStore)
- **REST API**: `/api/score`, `/api/scores`, `/api/leaderboard`, `/api/player/:name`,
  `/api/health`, `/api/mp/rooms` (публичный список комнат), `/api/mp/profile` (свой профиль),
  `/api/mp/matches` (под `MP_ADMIN_TOKEN`)
- **Мультиплеер (выпущен 2026-11-02, развивается)**: комнаты по коду через один WS-эндпоинт `/ws`
  (`backend/src/servers/roomServer.ts`, lifecycle `lobby→playing→over`, grace/rejoin-токены),
  лиги heads-up/shortlist/bo4, матчмейкинг-очередь с подтверждением (`services/matchmaker.ts`), зрители,
  AFK-детект простоя; по итогам матча — рейтинг ELO и Match Score (`services/profileService.ts`,
  `shared/src/domain/matchScore.ts`).
  Типизированный протокол в `shared/src/net/protocol.ts`, клиент — `frontend/src/stores/multiplayerStore.ts`.
  Сервер ведёт реплей каждого матча (`services/matchState.ts`): каждый `piece_lock` проверяется
  полностью, нарушение → `invalid_move` + forfeit; мягкий ресинхрон пропущенных шагов; логи матчей
  — JSONL (`services/matchLog.ts`) с диагностикой и приватностью живого матча.
  Механика сети: `docs/MP_NETWORK.md`; решения и журнал реализации: `docs/MP_RECON.md`; дизайн
  рейтинга/профилей/AFK: `design.game/05_RATING_ELO_SYSTEM.md`, `design.game/07_AFK_DETECTION.md`
