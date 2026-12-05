# План блока G — Штраф дисконнект/AFK + PC-бонус + поля профиля (утверждён владельцем 2026-12-05)

> Статус: **в работе**. Утверждён владельцем 2026-12-05 без правок — все 8 решений ниже
> зафиксированы и продублированы в `design.game/05_RATING_ELO_SYSTEM.md` §8.
> Спецификация: `design.game/05_RATING_ELO_SYSTEM.md` §8 («осознанно отложено», строки ~341–349),
> §2.1 (PC-бонус EXP +10), §3.3/P5 (штраф `S×0.5`, пол −0.2), §6 (поля профиля);
> `design.game/06_DEEP_DIVE_AND_FIX_PROMPTS.md` §P5 (строки ~350–372 — формулировка штрафа).
> База: `develop` == `main` == `origin` == f71eca3, дерево чистое. Ветка: `dev/block-g` от develop.
> Match Score (§1) в блок **не входит** — осознанно отложен до сертификации реплеем движка.

## Контекст: что уже есть (проверено реко-ном 2026-12-05)

- `shared/src/domain/rating.ts`: `applyEliminationPenalty(s, disconnected)` **уже существует**
  (P5, E5): `Math.max(-0.2, s * 0.5)`; юнит-тест есть (`rating.test.ts` «P5: a disconnect/AFK
  halves S with a -0.2 floor»).
- `backend/src/services/profileService.ts`: `MatchParticipantInput.disconnected?` **уже есть**
  (~строка 90) и **уже применяется** в `applyMatchResults` (~строка 183).
- **Дыра ровно одна**: `roomServer.rateMatch` (~1419–1435) собирает participants **без**
  `disconnected` — флаг никогда не передаётся, штраф мёртв. Причина по §8: «на момент matchOver
  нет чистого per-player reason выбывания» — `room.eliminated` это `Set<string>` id (~93),
  причина уходит только в matchLog и вайр `PlayerEliminated`, на комнату не запоминается.
- PC/атаки: `MatchState` детектит Perfect Clear (`applyLock`, `isBoardEmpty`, ~535) и ведёт
  `lastPerfectAt` (иммунитет), но **per-player счётчиков PC и атак нет** (`SimPlayer` ~85–102:
  только `linesCleared`, `appliedRows`). В профиле нет `perfectClears` /
  `totalAttacksSent` / `totalAttacksNullified` / `bestScore` (`PlayerProfileRecord` ~32–50).
- AFK-детекта в коде **нет вообще** (grep «afk» — только доки и комментарии к штрафу).

## Решения владельца (зафиксированы 2026-12-05, утверждены без правок)

1. **Какие причины выбывания дают штраф** (по `EliminationReason`, protocol.ts ~507):
   - `disconnect` (grace истёк) — **штраф**. Ядро спецификации.
   - `reload` (клиент сообщил о потере доски после перезагрузки) — **штраф**. Иначе reload
     становится дырой: перезагрузившийся игрок уходит от штрафа так же, как отвалившийся.
   - `left` (осознанный выход в матче) и `surrender` — **без штрафа**: добровольный поступок,
     игроку и так худший исход.
   - `topout` — **без штрафа**: честное поражение.
   - `invalid_move` (античит-форфейт) — **без штрафа**: правило уже отдало ему матч.
2. **AFK-детект — вне объёма блока G**: детекции простоя в коде нет; AFK-игрок приходит к
   top-out или тайм-лимитам, т.е. к честному поражению без дисконнекта. Кик за простои —
   инвазивное геймплей-решение, отдельный блок при желании владельца. Формулировку
   «дисконнект/AFK» в доках трактуем как «потеря связи» (socket drop, reload).
3. **bo4 (серия)**: дисконнект в любом раунде серии → **штраф на вердикте серии** (рейтинг
   bo4 один на серию, K=24). Метка живёт между раундами (счётчики раунда сбрасываются, а
   серия — нет), чистится на старте серии и на рематче. Иначе серия была бы дырой для
   ухода от штрафа.
4. **`best_score` откладывается вместе с Match Score**: `MatchResult.score` держится 0 до
   сертификации реплеем, поле было бы мёртвым. В этом блоке копятся `perfect_clears`,
   `total_attacks_sent`, `total_attacks_nullified` (§6).
5. **Определения атак** (для `total_attacks_sent` / `total_attacks_nullified`):
   - `attacks_sent` — строки мусора, **фактически доставленные** жертве (после cap: в
     `all`-ветке — `n` на жертву; в отложенных — `n` при срабатывании). Списанное cap/
     eliminated/no_targets — не считается.
   - `attacks_nullified` — строки **входящего** мусора, нейтрализованные игроком: counteract
     (свои сжёговые линии, ~538–546) + drops по PC-иммунитету (~190–198). Cancels по
     `eliminated`/`cap` — не засчитываются (это не действие игрока).
6. **Протокол не трогаем**: `MatchResult`/`MatchOver` без новых полей; статистика живёт
   сервер-side и отдаётся только через `GET /api/mp/profile` (роутер возвращает запись
   целиком — новые поля появятся в API автоматически). PC-EXP виден на фронте через уже
   существующий `expGained` в оверлее результата.
7. **Фронтенд**: только зеркало типов (`MyProfileView` += 3 поля), **нового UI нет**
   (бейджи лобби как есть; витрину профиля — отдельный блок, если захочет владелец).
8. **E2E — без новых тестов**: покрытие unit+интеграционными тестами roomServer с инжектом
   profileService/now/grace.

## Этапы (порядок фиксирован, коммит + гейты на каждом, короткий отчёт после этапа)

### G1 — Счётчики per-player в MatchState (backend, чистая логика) — ~80 строк + ~8 тестов
- `backend/src/services/matchState.ts`: в `SimPlayer` добавить `perfectClears`, `rowsSent`,
  `rowsNullified` (init 0 в конструкторе, рядом с `lastPerfectAt`/`linesCleared`).
- Инкременты:
  - `perfectClears`: в `applyLock` при `perfect` (~535–536, рядом с `lastPerfectAt`);
  - `rowsNullified`: counteract-цикл `applyLock` (~541–546, по `oldest.rows.length` каждой
    снятой arrival) + `takeDueArrivals` immunitty-drop (~190–198, `a.rows.length`);
  - `rowsSent`: `all`-ветка атаки (~570–574, `n` на жертву) + `resolveDueAttacks` (~268–269,
    `n` после cap).
- Аксессоры рядом с `certifiedLines` (~380): `certifiedPerfectClears/certifiedAttacksSent/
  certifiedAttacksNullified(playerId)` (те же `null`-семантика, что у lines).
- Тесты: `matchState.test.ts` — PC-счётчик растёт на perfect clear (не на обычном клире);
  counteract засчитывает nullified; иммунизм-дроп засчитывает; cap/no_targets в sent не идут;
  элиминация не меняет счётчики.
- Гейты: backend jest, `tsc --noEmit` (shared не трогает).

  **Статус: ✅ 2026-12-05.** `SimPlayer` += `perfectClears`/`rowsSent`/`rowsNullified` (init 0);
  инкременты: PC на perfect в `applyLock`; counteract + PC-иммунитет → `rowsNullified`;
  фактически доставленные строки (all-ветка + `resolveDueAttacks`) → `rowsSent` (cancels по
  cap/eliminated/no_targets не считаются). Аксессоры `certifiedPerfectClears`/
  `certifiedAttacksSent`/`certifiedAttacksNullified` (null-семантика как у `certifiedLines`).
  Тесты: `matchState.test.ts` +8 (backend **231** = 223+8, 17 suites; tsc 0).
  **Решение по ходу (для ревью):** sent считается в момент постановки в очередь ('all') /
  срабатывания (deferred) и НЕ откатывается при элиминации — счётчик отражает «строки,
  доставленные на момент X»; cancel по 'eliminated' — не нульфикация (не действие игрока).

### G2 — Причина дисконнекта + штраф в рейтинг (backend) — ~120 строк + ~10 тестов
- `Room` += `disconnectedSeats: Set<string>` (~93, рядом с `eliminated`); init в ДВУХ местах
  создания комнаты: `createRoom` (~384) и `seatMatchedRoom` (~1836, блок F).
- Отметка (единственные точки, покрывающие все пути):
  - `eliminateSeat` (~1526): при `reason === 'disconnect' || reason === 'reload'` →
    `room.disconnectedSeats.add(slot.id)` (покрывает FFA: grace-истечение ~1991, reload из
    `surrender()` ~703–705; `left`/`surrender`/`topout`/`invalid_move` — нет);
  - `finalizeDisconnect` (~1978): heads_up-ветка — при `reason === 'disconnect_timeout'`
    отметить до `matchOver('forfeit', …)` (~1998); `'left'` — нет. В heads_up S проигравшего
    = 0, штраф арифметически no-op, но флаг проходим для согласованности и лога.
- Очистка: старт матча/серии (~1015–1027, где `eliminated.clear()`/`seriesWins.clear()`) и
  `reopenLobby` (~1568).
- `rateMatch` (~1422–1428): participants += `disconnected: room.disconnectedSeats.has(id)`.
  `applyMatchResults` уже применяет штраф — profileService в G2 не меняется.
- Тесты: `roomServer.test.ts`/`mpRooms.test.ts` + интеграция с profileService (temp dbPath,
  инжекты now/grace, как в F2): shortlist — dropped-seat eliminated → last_standing → дельта
  MMR у оставшихся соответствует S×0.5 у выбывшего (сверка с ручным расчётом); reload
  штрафует; left/surrender/topout — не штрафуют; heads_up forfeit — флаг проходит;
  bo4 — метка переживает раунд, чистится на старте серии/рематче; disconnected-seat в bo4
  получает удвоенный негатив на вердикте серии.
- Гейты: backend jest, `tsc --noEmit`.

  **Статус: ✅ 2026-12-05.** `Room.disconnectedSeats: Set<string>` (init в ДВУХ местах создания
  комнаты: `createRoom` и `seatMatchedRoom` — блок F); метки ставятся в `eliminateSeat`
  ('disconnect'/'reload') и в heads_up-ветке `finalizeDisconnect` ('disconnect_timeout'; там
  S=1/0 — арифметически no-op, но для согласованности); чистятся на старте серии (bo4-ветка
  `maybeStart`), на старте матча (single-round) и в `reopenLobby` (рематч); `startRound` НЕ
  чистит — в bo4 метка живёт всю серию. `rateMatch` передаёт `disconnected` в participants
  (штраф в `applyMatchResults` уже был — profileService в G2 не менялся).
  Тесты: `roomServer.test.ts` +7 (backend **238** = 231+7; tsc 0): 4-игроковый shortlist —
  штраф кусает 3-е место (−32/3 против −16/3 без штрафа); reload штрафует; surrender/left —
  нет (контролы); bo4 — метка переживает раунды, серия штрафуется на вердикте (−8 против −4);
  рематч чистит метки (второй матч рейтингует по оставшимся MMR); heads_up — ±24 без изменений.
  **Решения по ходу (для ревью):** (1) в tie-break рангов выбывших последний выбывший выше —
  ушедший первым при равенстве линий оказывается последним (S=0, штраф no-op); штраф «кусает»
  только на средних местах — тесты это учитывают (порядок элиминаций B→C→D). (2) profileId —
  минимум 8 символов (`PROFILE_ID_RE`), тесты используют `pid-000X`. (3) Второй матч
  рейтингует по MMR, оставшимся после первого — ожидание пересчитывается из снапшота стора
  (`ffaExpectedScore`/`mmrDelta`), не хардкод.

### G3 — Поля профиля + PC-EXP бонус (backend + shared + зеркало типов фронта) — ~180 строк + ~12 тестов
- `shared/src/domain/rating.ts`: константа `EXP_PER_PERFECT_CLEAR = 10` (§2.1) рядом с
  `durationBonus`. **После правок shared: `npm.cmd run build:shared` перед backend
  typecheck/E2E** (правило регламента).
- `profileService.ts`:
  - `PlayerProfileRecord` += `perfectClears`, `totalAttacksSent`, `totalAttacksNullified`
    (числа, ≥0); init в `ensureProfile`; нормализация старых записей в `loadProfiles`
    (нет поля → 0), чтобы players.json с E5-записями не давал `undefined`-арифметики;
  - `MatchParticipantInput` += `perfectClears?`, `attacksSent?`, `attacksNullified?`
    (default 0);
  - `applyMatchResults`: копить три счётчика в запись; `expGained = expForPlacement +
    durationBonus + EXP_PER_PERFECT_CLEAR × perfectClears` (§2.1). Wire-форма
    `PlayerMatchRating` не меняется (expGained уже едет в `MatchResult.rating`).
- `roomServer.ts`: статистика в participants:
  - single-round (`matchOver` ~1485): брать из `MatchState` аксессорами G1 (null → 0, как
    `certifiedLines` fallback);
  - bo4: копить по раундам в `room.seriesStats` (Map playerId → {pc, sent, nullified}) в
    `endRound` (~1179–1182, рядом с `seriesLines`), чистка на старте серии/рематче;
    `endSeries`/`seriesResults`-путь отдаёт их в `rateMatch`;
  - `rateMatch` получает статистику параметром (не через `MatchResult` — протокол не трогаем,
    решение №6); в match_log `match_over`/`series_over` статистика не добавляется (вос
    становится из реплея).
- `frontend/src/stores/multiplayerStore.ts`: `MyProfileView` (~26–40) += 3 поля (зеркало
  API; UI не трогаем, решение №7).
- Тесты: `profileService.test.ts` — накопление счётчиков, EXP с PC-бонусом (100-я место +
  2 PC + длительность = точное число), миграция старой записи (поля → 0), unrated-seat не
  копит; `rating.test.ts` — константа/формула; интеграционный: matchOver/series → applyMatch
  Results с реальными счётчиками MatchState (pc>0 в CONTROLLED сценарии).
- Гейты: backend jest, frontend jest, `tsc`, `vue-tsc`, `npm.cmd run build`.

  **Статус: ✅ 2026-12-05.** shared: `EXP_PER_PERFECT_CLEAR = 10` (рядом с `durationBonus`).
  profileService: `PlayerProfileRecord` += `perfectClears`/`totalAttacksSent`/
  `totalAttacksNullified` (+ нормализация старых записей в `loadProfiles`, init в
  `ensureProfile`); `MatchParticipantInput` += `perfectClears?`/`attacksSent?`/`attacksNullified?`;
  новый тип `ParticipantMatchStats`; `applyMatchResults`: накопление (floor ≥ 0) и EXP
  `+ 10×PC` поверх placement+duration. roomServer: `Room.seriesStats` (Map, чистка на старте
  серии и рематче); `endRound` копит по-раундные счётчики из MatchState в серию; `matchOver`
  строит `statsById` из живого MatchState (single-round), `endSeries` — из `seriesStats`;
  `rateMatch(..., statsById?)` отдаёт статистику в participants (не через `MatchResult` —
  протокол не тронут, решение №6; match_log не менялся). Фронт: `MyProfileView` += 3 поля
  (зеркало, без UI — решение №7); GET /api/mp/profile отдаёт новые поля автоматически.
  Тесты: +6 (backend **244** = 238+6; frontend 310, vue-tsc 0, build ✓): rating — константа 10;
  profileService — новые поля при создании, PC→EXP (+10 каждое) и накопление по матчам,
  flooring мусора, миграция старой записи (поля → 0, накопление продолжает с нуля);
  roomServer — проводка matchOver→stats→профиль (нули без клиров) и bo4-проводка серии.
  **Решение по ходу (для ревью):** интеграционный тест с ненулевыми счётчиками требует
  полного replay-харнеса (greedy-движок с тем же seed, как в mpMatchIntegration) — вне объёма
  блока G; сами счётчики покрыты юнит-тестами G1, накопление/EXP — юнит-тестами profileService,
  проводка — roomServer-тестом с нулями. Unrated-seat не копит — покрыто существующим E5
  тестом (profileId отсутствует → в applyMatchResults не попадает).

### G4 — Доки (+ полный прогон гейтов) — ~100 строк доков
- `design.game/05_RATING_ELO_SYSTEM.md` §8: штраф/PC-бонус/поля профиля → «реализовано
  (блок G)»; в «осознанно отложено» остаются Match Score (§1) и `best_score` (ссылка на G,
  решение №4); строка про AFK — уточнение трактовки (решение №2).
- `design.game/README.md` — блок-нота про блок G (формат как у блока F).
- `docs/PLAN_BLOCK_G.md` — статусы этапов (вести по ходу).
- E2E: по решению №8 (default — без новых тестов; Playwright остаётся 67 зелёными).
- Гейты: полный прогон — backend jest, frontend jest, tsc, vue-tsc, build, playwright.

  **Статус: ✅ 2026-12-05.** `05_RATING_ELO_SYSTEM.md` §8: заголовок «блоки E5 и G»; новая секция
  «Реализовано в блоке G» (штраф потери связи / PC-бонус / поля профиля); отложенное обновлено
  (изначально отложенное закрыто, отложены остаются `best_score` и AFK-детект простоя); решение
  владельца помечено «реализован». `design.game/README.md`: строка таблицы 05 + блок-нота G
  (формат как у блока F). Полный прогон гейтов: backend **244**, frontend **310**, tsc 0,
  vue-tsc 0, build ✓, playwright **67** ✓ (решение №8 — новых E2E нет).

## Рекон-якоря (проверено на develop @ f71eca3, 2026-12-05)

- `shared/src/domain/rating.ts`: `ffaSValue` ~86, `applyEliminationPenalty` ~102–105,
  `EXP_BY_PLACEMENT` ~146, `durationBonus` ~154.
- `shared/src/net/protocol.ts`: `EliminationReason` ~507, `MatchOverDetail` ~553,
  `PlayerMatchRating` ~618, `MatchResult` ~627 (score: 0 до реплея — комментарий ~632).
- `backend/src/services/profileService.ts`: `PlayerProfileRecord` ~32–50, `loadProfiles`
  ~58 (нормализация старых записей), `MatchParticipantInput.disconnected` ~90,
  `ensureProfile` ~127, `applyMatchResults` ~156 (S+штраф ~181–183, EXP ~200).
- `backend/src/services/matchState.ts`: `SimPlayer` ~85–102 (`lastPerfectAt` ~99,
  `linesCleared` ~101), конструктор ~141–156, `takeDueArrivals` ~185 (иммунитет ~190–198),
  `resolveDueAttacks` ~243 (cap ~262–269), `certifiedLines` ~380, `applyLock` ~438
  (perfect ~535, counteract ~538–546, all-атака ~561–575, deferred ~576–581).
- `backend/src/servers/roomServer.ts`: `PlayerSlot` ~58, `Room` ~76 (`eliminated` ~93),
  создание комнат ~384 и ~1830–1844 (seatMatchedRoom, блок F), сброс серии ~1015–1020,
  `startMatch` MatchState ~1029, `startRound` ~1097 (eliminated.clear ~1102, MatchState
  ~1106), `endRound` ~1170 (seriesLines ~1179–1182), `endSeries` ~1221 (rateMatch ~1239),
  `seriesResults` ~1295, `rateMatch` ~1419 (participants ~1422–1428 — без disconnected),
  `matchOver` ~1453 (results ~1485–1493, rateMatch ~1497), `eliminateSeat` ~1526
  (eliminated.add ~1540), `reopenLobby` ~1566, leave-путь ~660–674, surrender-путь
  ~699–708, invalid_move ~864/~927, onSocketClosed/grace ~1930–1976,
  `finalizeDisconnect` ~1978 (FFA-элиминация ~1991, heads_up forfeit ~1998), graceMs ~218
  (`MP_CONFIG.rejoinGraceMs`, mpConfig.ts ~21, default 120 s).
- `backend/src/config/mpBalance.ts`: `perfectClearBonus` ~9 (это БОНУС АТАКИ в строках,
  не EXP — не путать), `perfectClearImmunityMs` ~10.
- `backend/src/routes/mpProfileRouter.ts`: GET /api/mp/profile ~14–21 (отдаёт запись целиком).
- Фронт: `multiplayerStore.ts` `MyProfileView` ~26–40, `fetchProfile` ~827;
  `LobbyView.vue` бейджи профиля ~63–66.
- Тесты: `backend/tests/unit/` — `rating.test.ts` (штраф уже покрыт как чистая функция, ~81),
  `profileService.test.ts`, `matchState.test.ts`, `roomServer.test.ts`, `mpRooms.test.ts`,
  `mpMatchIntegration.test.ts`; `backend/jest.config.js`: `@neon-tetris/shared` → исходник.
- Подвохи среды (из передачи): доки местами CRLF; stderr git/ssh в pwsh — шум
  NativeCommandError (суждать по `$LASTEXITCODE`); «Jest did not exit one second after» —
  предсуществующее, exit 0; деплой — только `bash deploy.sh` через
  `'C:\Program Files\Git\bin\bash.exe'`.

## Регламент (напоминание)

- Ветки: `dev/block-g` от develop; линейная история (без merge-коммитов); коммиты
  `type(scope): описание` по-русски; каждый этап — отдельный коммит + гейты + отчёт.
  PR в develop создаёт агент, мерджит только владелец. Чужие ветки (dev/block-e и пр.) не трогать.
- Windows: только `npm.cmd`/`npx.cmd` (pwsh-shims заблокированы политикой).
- После правок `shared` (G3): `npm.cmd run build:shared` перед backend typecheck и E2E.
- Гейты и baseline (develop @ f71eca3, 2026-12-05):
  - backend: `node node_modules\jest\bin\jest.js --config backend\jest.config.js --runInBand` — **223**;
  - frontend: из frontend `node ..\node_modules\jest\bin\jest.js --runInBand` — **310**;
  - типы: `npx.cmd tsc --noEmit -p backend\tsconfig.json`, `npx.cmd vue-tsc --noEmit -p frontend\tsconfig.json`;
  - сборка: `npm.cmd run build`;
  - E2E: `npx.cmd playwright test --config tests\playwright.config.ts` — **67** (серверы поднимает сам).
- Single-agent rule (AGENTS.md): без subagent/workflow-делегирования.
- Пояс Europe/Moscow. План-док дополнять статусом этапов по ходу (для ревью владельца).