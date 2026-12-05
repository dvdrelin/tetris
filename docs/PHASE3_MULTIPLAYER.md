# Фаза 3: Мультиплеер

**Версия:** v1.1
**Статус:** 🟨 Идёт (блок A — 2026-11-02, блок B (сервер комнат) — 2026-11-02, блок C (MP-фронтенд) — 2026-11-02, блок D (реплей+garbage+анти-чит) — 2026-11-02)
**Дата:** 2025-09-08 (v1.0) → 2026-11-02 (v1.1)

> **v1.1-уточнение:** реализация идёт по `docs/MP_RECON.md` (решения §6) и `design.game/*`.
> Канонический WS-протокол — типы `shared/src/net/protocol.ts` (GDD §2.3 + lifecycle комнат);
> семивариантный скетч ниже устарел. Комнаты MVP — по коду, без REST-эндпоинтов (п. 3.10
> закрывается WS-протоколом).

---

## To-Do List

| # | Задача | Статус |
|---|--------|--------|
| 3.1 | new: lobbyStore.ts | 🟰 заменено: комната живёт в `multiplayerStore` (нет отдельного лобби-стора) |
| 3.2 | new: LobbyView.vue | 🟰 заменено: `RoomView.vue` (лобби комнаты + чат) |
| 3.3 | new: chatStore.ts | 🟰 заменено: чат в `multiplayerStore` (cooldown на сервере) |
| 3.4 | new: ChatView.vue | 🟰 заменено: чат внутри `RoomView` |
| 3.5 | new: multiplayerStore.ts | ✅ (блок C+D: WS, реконнект, rejoin, матч-движок, garbage, буфер локов) |
| 3.6 | new: MultiplayerGameView.vue | ✅ (блок C: свой canvas + DOM-тень соперника из релеев) |
| 3.7 | backend: room logic | ✅ (блок B: коды, lifecycle, grace/rejoin, forfeits) |
| 3.8 | backend: action broadcasting | ✅ (C: релей `piece_locked`; D: верификация реплеем + `garbage_arrive`) |
| 3.9 | backend: chat messages | ✅ (блок B, cooldown+лимиты) |
| 3.10 | backend: room endpoints | ❌ по дизайну: REST-комнат нет, всё через WS (`MP_RECON.md` §7) |
| 3.11 | App.vue — интеграция | ✅ (вьюхи room/mp-game) |

---

## Архитектура

```
shared/src/net/
  protocol.ts        — типизированный WS-протокол (client/server сообщения, payload'ы, ошибки)

frontend/src/stores/
  multiplayerStore.ts  — WebSocket-клиент: комната, матч, чат, garbage, реконнект/rejoin

frontend/src/components/
  RoomView.vue         — лобби комнаты (код, игроки, ready, чат)
  MultiplayerGameView.vue — PvP-игра (canvas + тень соперника)

backend/src/servers/
  roomServer.ts        — комнаты, lifecycle, broadcasting, chat (пришёл на смену gameServer.ts)
backend/src/services/
  matchState.ts        — серверный реплей партии: верификация piece_lock + боевая очередь
  matchLog.ts          — JSONL-лог на матч (backend/data/mp-matches), приватность live-матча
backend/src/routes/
  mpLogRouter.ts       — GET /api/mp/matches[/:file][/replay] под MP_ADMIN_TOKEN
backend/src/tools/
  mpReplay.ts          — офлайн-реплей лога матча (npm run mp:replay [--diagnose])
backend/src/config/
  mpConfig.ts          — env-тюнимые параметры комнат/лимитов
  mpBalance.ts         — боевая таблица (зеркало design.game/02_GAME_CONFIG.json)
scripts/
  mp-logs.mjs          — чтение логов матчей с сервера (npm run mp:logs)
```

---

## WebSocket Protocol

Протокол типизирован и живёт в общем пакете: **`shared/src/net/protocol.ts`**
(`ClientMsgType` / `ServerMsgType`, payload-интерфейсы, `MpErrorPayload` с `field`/`value`/`hint`).
Клиент — `frontend/src/stores/multiplayerStore.ts`, сервер — `backend/src/servers/roomServer.ts`.
Черновик v1.0 из этого документа (7 типов `join/action/state/gameOver/chat/ready/start`) —
исторический, в коде никогда не был реализован. Группы реальных сообщений:

- **Комнаты:** `create_room`, `join_room`, `rejoin_room` (по токену места), `set_ready`,
  `leave_room`, `chat`, `fast_phrase` (в матче, ephemeral); сервер: `room_created`,
  `room_snapshot`, `player_joined`, `player_left`, `chat_message`, `opponent_dropped`, `error`;
- **Матч:** клиент — `piece_lock` (отчёт лока: `globalStep`, фигура, x/y/rotation, `linesCleared`,
  `held`, `trace`, `diag`), `surrender` (с причиной), `ping`, `conn_test`; сервер — `game_start`
  (общий seed + индекс игрока), `piece_locked` (релей лока оппоненту), `garbage_arrive` /
  `garbage_applied`, `resync_request`, `conn_test_ack`, `match_over`, `pong`;
- транспорт: `/ws`, `maxPayload` 16 КиБ, ws-ping 30 с (сервер) + app-ping 25 с (клиент);
  полная механика (часы, потери, ресинхрон, диагностика, логи) — **`docs/MP_NETWORK.md`**.

---

## PvP Flow (MVP, как построено)

1. Хост создаёт комнату (`create_room`) → получает код; второй игрок входит по коду (`join_room`)
2. Оба `set_ready` → сервер стартует матч (`game_start`): общий seed uint32 — один 7-bag мешок
   на комнату, у каждого свой индекс игрока
3. Матч: свой стакан считает клиентский движок, тень соперника строится только из его
   `piece_locked`-релеев; garbage-атаки по `design.game/02_GAME_CONFIG.json` (queue delay,
   counteract, иммунитет PC, кап 20) приходят `garbage_arrive` по серверным часам
4. Конец: topout / time-limit 180 с / forfeit (в т.ч. `invalid_move` после реплея или
   исчерпания ресинхрона); `match_over` с причиной уходит обеим сторонам; результат матча
   сертифицируется сервером
5. Реконнект: реjoin по токену места (sessionStorage), grace 120 с; буфер неотправанных локов
   и кольцо `reportedLocks` досылает пропущенные шаги через `resync_request`

*Исходный черновик v1.0 («выбирают друг друга», «побеждает тот, чей противник закончил первым»)
— исторический: фактический скоуп MVP зафиксирован в `MP_RECON.md` §6.*

---

## Changes Log

| Версия | Дата | Изменения |
|--------|------|-----------|
| v1.0 | 2025 | Начальная версия плана |
| v1.1 | 2026-11-02 | Статус: блоки A/B сделаны; протокол перенесён в `shared/src/net/protocol.ts`; REST-комнат нет — WS |
| v1.2 | 2026-11-02 | Блок D: `matchState.ts` (реплей+верификация+garbage-очередь), `mpBalance.ts`, `garbage_arrive`, time-limit, сертифицированные `MatchResult.lines`; зачёркнуты пункты 3.5–3.9/3.11, 3.10 закрыт как «нет по дизайну» |
| v1.3 | 2026-12-05 | Выравнивание доков: раздел «WebSocket Protocol» заменён фактическим протоколом из `shared/src/net/protocol.ts` (черновик v1.0 помечен историческим); «PvP Flow» описан как построено (комната по коду, seed, тень из релеев, ресинхрон); в структуру добавлены `matchLog.ts`, `mpLogRouter.ts`, `mpReplay.ts`, `scripts/mp-logs.mjs` |
