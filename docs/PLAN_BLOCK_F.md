# План блока F — Матчмейкинг (утверждён владельцем 2026-12-05)

> Статус: **завершён** (ветка `dev/block-f`). F1 ✅, F2 ✅, F3 ✅, F4 ✅ 2026-12-05.
> Спецификация: `design.game/05_RATING_ELO_SYSTEM.md` §4 (строки ~165–227).
> База: `dev/block-e` (PR #2 → develop на ревью; **ветку dev/block-e не трогать до мерджа**).
> После мерджа PR #2 — база F становится `develop` (rebase/retarget).

## Решения владельца (зафиксированы 2026-12-05)

1. **Shortlist**: копим четвёрку; если первый в очереди ждёт > 60 с — стартуем с кем есть (минимум 2).
2. **После подтверждения всех** (pre-match popup): игроки попадают **в лобби комнаты с авто-ready**
   (привычный экран, матч стартует сразу; переиспользовать существующие пути addPlayer/setReady/maybeStart).
3. Дефолты (владельцем не оспорены — считать утверждёнными):
   - bo4 матчится **парами** (серия 1v1); heads_up — пары; shortlist — четвёрки (см. п.1).
   - Targeting комнаты = предпочтение **первого в очереди** (§4.3: «применяется режим хоста комнаты»).
   - Точный `estimated_wait` в v1 **не считаем**: показываем «ищем…» + таймер ожидания.
   - В очередь пускаем только клиентов с `profileId` (клиент всегда его генерит, блок E1).

## Этапы (порядок фиксирован, коммит + гейты на каждом)

### F1 — Ядро очереди (backend, чистая логика) — ~400 строк + ~15 тестов
- `shared/src/net/protocol.ts`: `ClientMsgType.QueueJoin='queue_join'` `{league, targeting?}`,
  `QueueLeave='queue_leave'`, `QueueConfirm='queue_confirm'`, `QueueDecline='queue_decline'`;
  `ServerMsgType.QueueStatus='queue_status'` `{state:'queued'|'found', waitedSec}`,
  `MatchFound='match_found'` `{matchId, league, players:[{name, mmr}], confirmSec}`.
  Паттерн: ручные payload-типы + валидация в switch (как существующие сообщения); новый MpErrorCode не нужен.
- `backend/src/config/mpConfig.ts`: `queueScanMs=2000`, `queueBaseTolerance=200`,
  `queueWideTolerance=400`, `queueWideAfterMs=30_000`, `queueOpenAfterMs=60_000`,
  `matchConfirmSec=10` (+ env-оверрайды через `num(...)`, как все поля).
- `backend/src/services/matchmaker.ts` (новый): очередь на лигу; тикер-скан; допуск по §4.1:
  - база: `|ΔMMR| < 200 + (RD_A+RD_B)/2 × 0.5`;
  - > 30 с: `|ΔMMR| < 400 + (RD_A+RD_B) × 0.5`;
  - > 60 с: без ограничений.
  Изоляция режимов (§4.3): очереди heads_up / shortlist / bo4 не смешиваются.
  injected `now` (как RoomServer) — юнит-тесты без реальных таймеров.
  MMR/RD брать из ProfileService.getProfile (ensureProfile при постановке в очередь).

  **Статус: ✅ 2026-12-05.** protocol (QueueJoin/QueueLeave/QueueConfirm/QueueDecline,
  QueueStatus/MatchFound + payload-типы), mpConfig (6 полей с env-оверрайдами),
  services/matchmaker.ts (join/leave/requeue/tick/status, start/stop-интервал),
  tests/unit/matchmaker.test.ts — 19 тестов (backend 212 = 193+19; frontend 301;
  tsc/vue-tsc/build/playwright 65 — зелёные).
  **Уточнение интерпретации §4.1 (для ревью владельца):** «в очереди > N с» отсчитывается по
  старейшему участнику пары (её фактическое ожидание); у четвёрки shortlist — по первому в
  очереди. Границы строгие: ровно 30 с — ещё база, ровно 60 с — ещё широкий допуск.

### F2 — Интеграция с комнатами — ~300 строк + ~10 тестов
- Матч найден → `match_found` всем участникам; все confirmed → сервер создаёт комнату
  (league из очереди), сажает всех через `addPlayer(room, ws, name, host, client, profileId)`,
  авто-ready каждому, `maybeStart` → игра. Первый севший = host (его targeting — режим комнаты).
- Отказ/таймаут одного → остальные **возвращаются в очередь** (joined_at сохраняется),
  отказавший выходит из очереди.
- Дисконнект из очереди → удаление; из комнаты → существующий grace/forfeit (не трогать).
- Рейтинги E5 работают автоматически (обычная комната → matchOver → rateMatch).

  **Статус: ✅ 2026-12-05.** RoomServer: dispatch 4 queue-сообщений, queueJoin/queueLeave/
  queueConfirm/queueDecline, handleMatchFound (match_found + queue_status found + окно
  подтверждения), seatMatchedRoom (комната из очереди, первый севший = host с его targeting,
  авто-ready, maybeStart), collapseMatch (отказ/таймаут/дисконнект/вход в комнату — остальные
  возвращаются в очередь с сохранённым joined_at и получают queue_status queued), хук в
  onSocketClosed (дисконнект из очереди = удаление без grace), dropFromQueue при create/join/
  spectate. index.ts: один Matchmaker на процесс, onMatchFound → roomServer.handleMatchFound,
  matchmaker.start(). matchLog: prematch-событие `mm_seated`. Тесты:
  mpMatchmakerIntegration.test.ts — 11 тестов (backend 223 = 212+11; frontend 301; tsc/
  vue-tsc/build/playwright 65 — зелёные).
  **Решения по ходу (для ревью):** (1) при коллапсе таймаута выходят неподтвердившие,
  подтвердившиеся возвращаются в очередь; (2) reconnect с тем же profileId при полуживом сокете
  перепривязывает сокет и сохраняет ожидание (иначе up-to-30s «already queued» до heartbeat);
  (3) `matchConfirmMs` инжектится в RoomServerOptions (прецедент readyCheckTimeoutMs) — тесты
  без реальных 10 с; (4) тикер-скан запускает index.ts (matchmaker.start()), не RoomServer.

### F3 — Фронтенд — ~350 строк + ~8 тестов
- `multiplayerStore.ts`: refs `queueState`/`matchFound`, обработчики в `handleServerMessage`
  (тестовый шов `__handleServerMessage` уже есть), actions `joinQueue/leaveQueue/confirmMatch/declineMatch`,
  `fetchProfile` уже есть — MMR для бейджа не дублировать.
- `LobbyView.vue`: кнопка «🎯 Найти матч» на каждой лиге; статус очереди («ищем… Ns», отмена);
  pre-match popup по §4.2: карточки игроков с MMR, обратный отсчёт confirmSec, [Готов]/[Отменить].
  testids: `lobby-quick-match`, `queue-status`, `queue-cancel`, `match-found`, `match-confirm`, `match-decline`.
- После confirm → сервер сажает в комнату → обычный поток RoomCreated/RoomSnapshot → view комнаты.

  **Статус: ✅ 2026-12-05.** multiplayerStore: refs `queueState`/`matchFound`/`matchConfirmed`/
  `confirmLeft`, computed `queueWaitedSec`, actions `joinQueue/leaveQueue/confirmMatch/declineMatch`,
  обработчики `queue_status`/`match_found` в `handleServerMessage` (шов `__handleServerMessage`),
  `clearMatchState()` при RoomCreated/обрыве сокета/disconnect/отказе. LobbyView: кнопка
  «🎯 Найти матч» (активная лига), статус «Ищем матч… Ns» + отмена, попап §4.2 (карточки игроков
  с MMR, обратный отсчёт, [Готов]/[Отменить]); testids по плану: `lobby-quick-match`,
  `queue-status`, `queue-cancel`, `match-found`, `match-confirm`, `match-decline`.
  Тесты: +9 в multiplayerStore.test.ts (frontend 310 = 301+9; backend 223 без изменений;
  tsc/vue-tsc/build/playwright 65 — зелёные).
  **Решение по ходу:** локальный отсчёт подтверждения живёт в сторе и при истечении (без
  confirm) сбрасывает состояние сам — сервер при таймауте молчит, а «залипший» попап был бы
  тупиком; подтвердившийся спасён (за него прослеживает RoomCreated).

### F4 — E2E + доки — ~150 строк
- E2E (tests/e2e/): два браузера → очередь heads_up → match_found → оба confirmed → game_start
  у обоих. Сервер E2E сам поднимается конфигом (порты 3000/3001).
- Доки: 05_RATING §4 — статус реализации (как §8 в E5); README.md — устаревшие статусы
  («блок E ⏳ не реализован» → реализован в PR #2) + строка про блок F.

  **Статус: ✅ 2026-12-05.** E2E: `tests/e2e/mp-matchmaking.test.ts` — 2 теста (основной цикл
  heads_up: очередь → попап с карточками → confirm → mp-game у обоих; отмена поиска возвращает
  кнопку). Playwright: 67 = 65+2. Доки: 05_RATING §4 — статус-заметка (как §8 в E5) + строка
  «осознанно отложено» в §8 обновлена; design.game/README.md — три устаревших статуса (блок E →
  реализован в PR #2, на ревью) + блок-нота про блок F.

## Рекон-якоря (проверено на dev/block-e, 2026-12-05)

- `backend/src/servers/roomServer.ts`: dispatch `case ClientMsgType.*` ~277–289;
  `createRoom` ~297 (payload: name/maxPlayers/roomName/league/targeting/password/profileId;
  defaultMax: shortlist/bo4=4, иначе 2); `addPlayer` ~1669 (slot: id/name/playerIndex/token/ws/ready/host/profileId);
  `maybeStart` (bo4-ветка ставит seriesStartAt; force-параметр); `listRooms` ~226.
- `shared/src/net/protocol.ts`: `ClientMsgType` ~24, `ServerMsgType` ~241, `MpErrorCode` ~589.
- `backend/src/services/profileService.ts`: `getProfile/ensureProfile/applyMatchResults/getTopPlayers`.
- `backend/jest.config.js`: `@neon-tetris/shared` → `<rootDir>/../shared/src/index.ts` (ИСХОДНИК, не dist).
- Фронт: Vite-прокси /api→3000, /ws→ws://localhost:3000; store-швы `__handleServerMessage`, `myId`.

## Регламент (напоминание)

- Ветки: работа только на `dev/*`, линейная история (без merge-коммитов); коммиты `type(scope): описание` на русском.
- Windows: только `npm.cmd`/`npx.cmd` (pwsh-shims заблокированы execution policy).
- После правок `shared`: `npm.cmd run build:shared` перед backend typecheck/E2E.
- Гейты и текущий baseline (dev/block-e, 2026-12-05):
  - backend: `node node_modules\jest\bin\jest.js --config backend\jest.config.js --runInBand` — **193**;
  - frontend: из frontend `node ..\node_modules\jest\bin\jest.js --runInBand` — **301**;
  - типы: `npx.cmd tsc --noEmit -p backend\tsconfig.json`, `npx.cmd vue-tsc --noEmit -p frontend\tsconfig.json`;
  - сборка: `npm.cmd run build`;
  - E2E: `npx.cmd playwright test --config tests\playwright.config.ts` — **65** (серверы поднимает сам).
- Single-agent rule (AGENTS.md): без subagent/workflow-делегирования.
- PR-стратегия: один PR за блок; создаёт агент, ревью и мердж — владелец. PR #2 (блок E) открыт.