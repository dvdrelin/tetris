# План блока AFK — детект простоя в матче

Статус: **реализован** (этапы A1–A4, 2026-12-05). Ветка: `dev/block-afk`. PR → develop (мердж — владельцем).
Регламент: план-док → «утверждаю» → код; этапы — отдельные коммиты + гейты; мердж PR — только владельцем.

## Контекст

- Дизайн: `design.game/07_AFK_DETECTION.md` — **утверждён** (вопросы Q1–Q4 отвечены владельцем
  интерактивно 2026-12-05, все по предложению): порог **60 с**, реакция **предупреждение →
  выбытие**, штраф **как у disconnect** (`S×0.5`, пол −0.2), bo4 — **штрафует вердикт серии**.
- Сейчас P5-штраф ловит только потерю связи (`disconnect`/`reload`, блок G); AFK не наказывается
  (см. `05_RATING_ELO_SYSTEM.md` §8).

## Рекон (якоря на 2026-12-05)

- `shared/src/net/protocol.ts:507` — union `EliminationReason` (6 значений); `:512` — интерфейс
  с полем `reason`.
- `backend/src/servers/roomServer.ts`:
  - `:101` `Room.disconnectedSeats: Set<string>`; `:401` инициализация;
  - `:1048`, `:1056` — `disconnectedSeats.clear()` (старты матча/серии — точные места уточнить
    в A2: старт bo4-серии vs старт раунда vs single-round);
  - `:1694` — clear на рематче;
  - `:788` — `private pieceLock` (точка сброса idle-таймера);
  - `:1633` — `private eliminateSeat`; `:1656` — `disconnectedSeats.add` для disconnect/reload;
  - `:1500` — rateMatch: `disconnected: room.disconnectedSeats.has(r.playerId)`;
  - `:2134` — finalizeDisconnect (`disconnect_timeout` → disconnectedSeats).
- `backend/src/config/mpConfig.ts:19` — паттерн `num('MP_START_DELAY_MS', 2000)` (env-конфиг).
- Frontend `MultiplayerGameView.vue`: `:60`/`:100` — `overReasonText` (причина match_over);
  `:357` — метка «выбыл»; `:378` — баннер `mp-eliminated` (паттерн для AFK-предупреждения);
  `:422` — стендинг.
- Тесты: fake-timers + `clock` (блок G/H в `roomServer.test.ts`); хелперы `ratingServer()`/`field()`.

## Решения (зафиксированы до кода)

1. **Порог 60 с** (Q1): `MP_CONFIG.afkTimeoutMs = num('MP_AFK_TIMEOUT_MS', 60_000)`.
2. **Реакция (Q2):** первый таймаут = предупреждение, второй = выбытие. Предупреждение — новый
   протокольный message `ServerMsgType.AfkWarning` payload `{ playerId: string; secondsLeft: number }`,
   таргетированное idle-месту (остльным не видно до самого выбытия). Frontend — баннер по паттерну
   `mp-banner-warn` (`data-testid="mp-afk-warning"`).
3. **Штраф (Q3):** выбытие с reason `afk` идёт через существующий `eliminateSeat`; `:1656`
   расширяется: `afk` добавляет место в `disconnectedSeats` — дальше всё существующее
   (rateMatch `disconnected` → `applyEliminationPenalty` `S×0.5`, пол −0.2). **Нового кода
   рейтинга не нужно.**
4. **bo4 (Q4):** AFK-метка едет в `disconnectedSeats` — оно уже серийное (блок G: чистка на
   старте серии/рематче), значит вердикт серии штрафуется автоматически. Точные места clear
   (`:1048`/`:1056`) — сверить в A2, чтобы AFK-метка жила через всю серию (как disconnect).
5. **Sticky-предупреждение:** `afkWarnedSeats: Set<string>` — выданное предупреждение действует
   до конца серии (аналогия `disconnectedSeats`): после предупреждения любой следующий таймаут =
   выбытие. Чистка: старт серии, рематч, reopenLobby (те же места, что disconnectedSeats).
6. **Idle-таймер:** per-seat `setTimeout(MP_CONFIG.afkTimeoutMs)`, сбрасывается на каждом
   принятом `PieceLock` (`:788`); живёт только в активном раунде: stop на выбытие/выход/конец
   раунда/перерыв bo4, рестарт на старте раунда. Срабатывание: не warned → warn (+старт таймера
   заново); warned → `eliminateSeat(reason: 'afk')`.
7. **Дабл-штраф исключается сам собой:** AFK и реальная потеря связи обе пишут в `disconnectedSeats`
   (Set — идемпотентно) → максимум, не сумма. Отдельного кода не нужно.
8. **Per-seat reason на wire НЕ добавляем** (объём): места уже имеют `eliminated: boolean`;
   метка «выбыл» + match-оверлей достаточно. `afk` виден в рейтинговой истории (reason) и в
   логах комнаты.
9. **Текст предупреждения** — русская строка в roomServer/mpConfig с подстановкой секунд:
   «AFK: 60 с без действий — через 60 с место выбывает» (secondsLeft из payload).

## Этапы

### A1 — shared + конфиг — ~10 строк ✅ (2026-12-05)
- `shared/src/net/protocol.ts`: `EliminationReason += 'afk'`; `ServerMsgType.AfkWarning` +
  payload-интерфейс `{ playerId, secondsLeft }` (аддитивно — форму существующих сообщений не трогаем).
- `backend/src/config/mpConfig.ts`: `afkTimeoutMs: num('MP_AFK_TIMEOUT_MS', 60_000)`.
- `npm.cmd run build:shared` (после shared-правок) + tsc. ✅ (shared 0, tsc-be 0, vue-tsc 0,
  backend jest 268 — union-расширение фронт не ломает; поле payload — `playerId` по конвенции
  протокола вместо `seatId` из решения 2).

### A2 — roomServer: таймер, предупреждение, выбытие — ~120 строк + ~8 тестов ✅ (2026-12-05)
- `Room`: `afkWarnedSeats: Set<string>`, `afkTimers: Map<string, NodeJS.Timeout>` (+ init/чистка:
  старты матча/серии/раунда, рематч, reopenLobby, eliminateSeat, leaveRoom/finalizeDisconnect).
- `pieceLock` (`:788`): сброс idle-таймера места.
- Старт раунда: запустить таймеры; конец раунда/перерыв: остановить.
- Срабатывание таймера: warn (`AfkWarning` таргетированно + `afkWarnedSeats.add`) или
  `eliminateSeat(reason: 'afk')`.
- `:1656`: условие `disconnectedSeats.add` += `'afk'`.
- Тесты (`roomServer.test.ts`, fake-timers): предупреждение через 60 с; выбытие со второго
  таймаута (reason `afk` в вердикте); сброс таймера на `PieceLock`; sticky-предупреждение в
  серии; bo4 — AFK в раунде штрафуется вердикт серии (disconnected в rateMatch); очистка на
  рематче/старте серии; таймер не срабатывает в перерыве bo4.
- Гейты: backend jest + tsc. ✅ (tsc 0; **273** = 268 + 5 новых AFK-тестов).
  **Решение по ходу:** AFK-таймаут вынесен в опцию конструктора `RoomServerOptions.afkTimeoutMs`
  (прецедент `graceMs`) — legacy-тесты получают `afkTimeoutMs: 10_000_000` (их idle-места
  кодифицируют мир до AFK-детекта; без этого два bo4-теста падали: предупреждение в 1-м раунде →
  выбытие во 2-м ломало вердикты серии). Новые тесты инжектят боевые 60 с. Тест bo4-серии: A
  локается за 0.5 с до своего таймаута каждый раунд (sticky-метка A из R2 дала бы выбытие A в R3 —
  порядок срабатывания таймеров = порядок арминга).

### A3 — frontend: баннер предупреждения — ~40 строк ✅ (2026-12-05)
- `multiplayerStore`: обработка `AfkWarning` (состояние баннера + secondsLeft; снятие при
  выбытии/конце матча/реконнекте).
- `MultiplayerGameView.vue`: баннер `mp-afk-warning` по паттерну `mp-banner-warn` (`:378`).
- Гейты: frontend jest + vue-tsc + build. ✅ (310 / 0 / 0; новых E2E нет — таймаут 60 с в E2E
  нереален, прецедент блоков G/H).

### A4 — доки + полный прогон + PR ✅ (2026-12-05)
- `07_AFK_DETECTION.md`: статус → реализован (ветка/этапы); `05_RATING_ELO_SYSTEM.md` §8:
  указатель → реализован; `design.game/README.md`: строка 07 → реализован.
- Этот план-док: статусы этапов.
- Полный прогон: backend jest, frontend jest, tsc, vue-tsc, build, playwright (67).
- PR `dev/block-afk` → develop (мердж — только владельцем). ✅ (гейты: tsc-be 0, backend **273**,
  frontend **310**, vue-tsc 0, build 0, E2E **67**).

## Риски

- **Ложные срабатывания** (лаг/фриз/фон браузера): порог 60 с + предупреждение-первым (Q1/Q2);
  троттлинг фоновой вкладки останавливает и локи, и таймер — возврат во вкладку = 60 с простоя,
  что честно трактуется как AFK.
- **Протокол**: `AfkWarning` — аддитивный тип (формула решений №6 блоков G/H: форму существующих
  сообщений не меняем).
- **bo4-перерыв**: таймер обязан быть остановлен на перерыве (иначе AFK-выбытие между раундами) —
  тест в A2.
- **Таймеры vs fake-clock**: существующий паттерн тестов (`jest.advanceTimersByTime` + `clock`)
  покрывает и grace, и AFK-ветку.

## Верификация

- Юнит-тесты A2 зелёные; полный прогон гейтов A4.
- Ручная проверка (для владельца, опционально): локальный dev с `MP_AFK_TIMEOUT_MS=5000` —
  баннер предупреждения и выбытие видны за секунды; в CI не гоняется.