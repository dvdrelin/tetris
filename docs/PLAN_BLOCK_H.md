# План блока H (+I): Match Score (§1) + `best_score` + UI профиля

**Статус: утверждён владельцем 2026-12-05 (без правок).**
Ветка: `dev/block-h` от `develop @ cc0191a` (этапы H1–H4, PR → develop). После мерджа —
`dev/block-i` от обновлённого develop (I1, второй PR). Регламент прежний: линейная история,
коммиты `type(scope): описание` на русском, каждый этап = отдельный коммит + гейты + короткий
отчёт, план-док ведётся по ходу.

Базовые счётчики тестов на старте: backend **244**, frontend **310**, E2E **67**.

---

## Решения владельца (зафиксированы 2026-12-05, утверждены без правок)

1. **SurvivalScore** — время жизни *каждого* места: от номинального старта (`matchStartAt`,
   тот же часовой пояс, что и durationMs у EXP — обратный отсчёт не в счёт) до выбывания;
   выжившие — до конца матча. `floor(aliveMs / 1000 / 10)` (§1.1: +1 каждые 10 c). bo4:
   по-раундное время жизни копится в серию (чистка на старте серии и рематче).
2. **ElimBonus-атрибуция** — +20 получает атакующий, чья разрешённая атака (выстрелившая по
   жертве) была *последней* поступившей в pending-очередь жертвы до её top-out. Отслеживаются
   оба пути: отложенный выстрел (`resolveDueAttacks`) и немедленная доставка таргетинга 'all'.
   Упрощение v1: counteract/immunity **не** снимают атрибуцию (атака «была нацелена»);
   top-out не по мусору (селф-стак, forfeit, disconnect, invalid_move) бонуса не даёт.
   Строгий вариант (атрибуция только фактически легшему на доску мусору) требует менять форму
   `pending`/`GarbageArrival` (там нет `attackerId`, форма уйдёт на wire) — инвазивно, не
   рекомендую для v1.
3. **bo4 — скор серии** = сумма по-раундовых скоров (clear+PC+nullify+survival+elim каждого
   раунда) + `WinBonus 50` победителю серии **один раз** (не за каждый раунд). Места в серии
   не меняются (wins/lines — блок E3); скор — для отображения и `best_score`.
4. **best_score** = `max` скоров по матчам (bo4 — скор серии). Поле профиля `bestScore`,
   миграция старых записей (нет поля → 0), отдача через `GET /api/mp/profile` автоматически.
5. **WinBonus и форфиты** — +50 победителю любого вердикта (last_standing/forfeit/survival/
   points). Heads_up forfeit: победителю +50, проигравшему ElimBonus не начисляется
   (forfeit ≠ top-out).
6. **Протокол** — заполняется существующее поле `MatchResult.score` (сейчас всегда 0);
   форма протокола не меняется, обновляется только комментарий у поля.
7. **UI (I1)** — (а) строка скора в оверлее результата
   (`MultiplayerGameView.vue` ~398–401, рядом с MMR/EXP); (б) в лобби-блоке профиля вторая
   строка: PC / отправлено / нейтрализовано / best_score (`LobbyView.vue` ~161–165, с
   `data-testid`). Без profileId (не рейтингуются) — строка статистики скрывается.

---

## Этапы

### H1 — константы скора в shared + clearScore и атрибуция в MatchState — ~70 строк + ~8 тестов ✅ (2026-12-05)

- **Новый** `shared/src/domain/matchScore.ts`: `CLEAR_SCORES = [0, 1, 3, 6, 12]` (индекс =
  число сожжённых линий, §1.1), `SCORE_PERFECT_CLEAR = 15`, `SCORE_PER_NULLIFIED_ROW = 2`,
  `SCORE_WIN = 50`, `SCORE_ELIM = 20`; реэкспорт из index shared.
- `matchState.ts`:
  - `SimPlayer` += `clearScore: number` (init 0 в конструкторе);
  - `applyLock`: после `sp.linesCleared += cleared` (~557) — накопление
    `CLEAR_SCORES[clamp(cleared, 1, 4)]`;
  - атрибуция: приватный `lastAttackerByVictim: Map<string, string>` + хелпер
    `noteIncomingGarbage(victimId, attackerId)` в ДВУХ местах пуша в `victim.pending`:
    ~279 (разрешённая отложенная атака, `attack.attackerId`) и ~606 (ветка 'all',
    атакующий = локирующий);
  - аксессоры: `certifiedClearScore(playerId): number | null`,
    `lastGarbageAttacker(victimId): string | null`.
- **После правок shared: `npm.cmd run build:shared` перед backend typecheck/тестами.**
- Тесты (`matchState.test.ts`): clearScore по клирам 1/3/6/12 и накопление по локакам;
  атрибуция — отложенная атака и 'all'; без мусора атрибуции нет; выбывание жертвы не
  стирает еёlast-атрибуцию (её ещё читают на вердикте); неизвестный сид → null.
- Гейты: backend jest, `tsc --noEmit`.

**Решения по ходу H1 (для ревью):**
- Накопление: `CLEAR_SCORES[Math.min(cleared, CLEAR_SCORES.length - 1)]` — cleared=0 дал бы CLEAR_SCORES[0]=0 (защита; сервер клир=0 у аттакующего локов не даёт очков, и это верно).
- `globalStep` в `piece_lock` — счётчик на место (не на матч): в тестах каждый сид стартует с шага 1.
- Атрибуция пишется в момент пуша в `victim.pending` (оба пути: resolveDueAttacks и 'all'); капп-обрезка (n≤0) атрибуцию не обновляет — недоставленная атака не «причина».

### H2 — вердикт: aliveMs + eliminationsCaused + скор в MatchResult — ~130 строк + ~10 тестов ✅ (2026-12-05)

- `Room` += `aliveMsBySeat: Map<string, number>`, `eliminationsCaused: Map<string, number>`,
  `seriesScores: Map<string, number>` (bo4); init в ДВУХ местах создания комнаты (~389, ~1854).
- `eliminateSeat` (когда фаза playing): `aliveMsBySeat += now - matchStartAt` (место выбывает
  сейчас); при `reason === 'topout'` — атрибуция через `state.lastGarbageAttacker(victim)`:
  если атакующий найден, ≠ жертве и ещё в матче → `eliminationsCaused(attacker)++`.
- `matchOver`: выжившие получают хвост времени жизни (`+= now - matchStartAt`); скор места =
  `clearScore + 15×PC + 2×nullified + floor(aliveMs/10s) + 50×(победитель) + 20×elimCaused`
  (PC/nullified — аксессоры G1, clearScore — H1); заполнить `score` в constructing результатов
  (~1526, вместо `score: 0`; комментарий обновить).
- `endRound`: по-раундовый скор места копится в `seriesScores` (рядом с `seriesLines`,
  ~1191–1200); `endSeries`: `score = seriesScores + 50×seriesWinner` → `seriesResults`
  (~1334 вместо `score: 0`). Чистка `seriesScores`/`aliveMsBySeat` — старт серии
  (`maybeStart` bo4-ветка), старт single-round матча и `reopenLobby`.
- `rateMatch`: скор места едет в participants (через `statsById`/`ParticipantMatchStats`
  += `score` — деталь реализации H3).
- Тесты (`roomServer.test.ts`): компоненты скора (win-бонус, survival монотонен по времени
  жизни, elim-атрибуция на top-out, НЕТ бонуса на surrender/forfeit/invalid_move); bo4 —
  сумма раундов + 50 победителю серии один раз; heads_up forfeit — 50 победителю; score в
  `match_over` на wire.
- Гейты: backend jest, `tsc --noEmit`.

**Решения по ходу H2 (для ревью):**
- **Клэмп survival**: выходы во время обратного отсчёта дают `now - matchStartAt < 0`; `floor(-0.2) = -1` — скор становился бы отрицательным. В `composeMatchScore` добавлен `Math.max(0, aliveMs)` (нашёл тест «bare surrenders»: 49 вместо 50).
- Расчёт скоров вынесен **до** конструктора `results` в matchOver (иначе TDZ по `scoresById`).
- bo4: `aliveMsBySeat`/`eliminationsCaused` чистятся в `startRound` (по-раундовые), копятся в `seriesScores` в `endRound`; WinBonus один раз в `endSeries` (пост-обработка `seriesResults`, сама функция не тронута — её `score: 0` перекрывается).
- Тест проводки ElimBonus использует private-касты (`(server as any).matchStates`, `lastAttackerByVictim`) — первый такой прецедент в roomServer.test; сам механизм атрибуции покрыт в H1 (matchState.test).
- heads_up forfeit: брошенное место не вызывается через `eliminateSeat` (другая ветка finalizeDisconnect) — хвост survival получает в matchOver как «не выбывшее»; скор 0 при обратном отсчёте — корректно.

### H3 — `best_score` в профиле — ~50 строк + ~6 тестов ✅ (2026-12-05)

- `profileService.ts`: `PlayerProfileRecord` += `bestScore: number` (init 0 в `ensureProfile`,
  нормализация старых записей в `loadProfiles` — как счётчики G3);
  `MatchParticipantInput` += `score?: number` (default 0);
  `applyMatchResults`: `prof.bestScore = Math.max(prof.bestScore, Math.max(0, Math.floor(score)))`.
- `roomServer.ts`: скор места (уже посчитан в H2) передаётся в participants.
- `frontend/src/stores/multiplayerStore.ts`: `MyProfileView` += `bestScore: number`
  (зеркало, без UI — UI в I1).
- Тесты: `profileService.test.ts` — best_score = max по матчам (bo4 — скор серии приходит
  как есть), миграция старой записи → 0, мусор (отрицательный/NaN) → floor 0;
  `roomServer.test.ts` — скор доезжает до профиля после матча.
- Гейты: backend jest, frontend jest, `tsc`, `vue-tsc`, `npm.cmd run build`.

**Решения по ходу H3 (для ревью):**
- Скор едет в `rateMatch` **через `results`** (`score: r.score` в participants) — `ParticipantMatchStats` не трогали (поле `score` там не нужно: берётся прямо из результата).
- Garbage-защита best_score строже, чем у счётчиков G3: `Number.isFinite(rawScore) ? max(0, floor) : 0`. У G3-счётчиков тот же `Math.max(0, Math.floor(NaN)) = NaN` — теоретическая дыра, но в production-пути числа сертифицированные (не NaN); не чинил вне объёма (можно отдельной мелкой задачей).
- `GET /api/mp/profile` отдаёт `bestScore` автоматически (запись сериализуется целиком); `MyProfileView` += зеркало (UI — I1).

### H4 — доки + полный прогон — ~70 строк доков ✅ (2026-12-05)

- `design.game/05_RATING_ELO_SYSTEM.md`: §1 — заметка «реализовано (блок H)» (формула по
  таблице 1.1/1.2); §8 — «Match Score» и `best_score` переезжают в реализованное; список
  осознанно отложенного по этому документу закрывается полностью.
- `design.game/README.md`: строка таблицы 05 + блок-нота H (формат как у F/G).
- `docs/PLAN_BLOCK_H.md` — статусы этапов (вести по ходу).
- E2E: новых нет (преемник решения №8 блока G); Playwright остаётся 67 зелёными.
- Гейты: полный прогон — backend jest, frontend jest, tsc, vue-tsc, build, playwright. ✅ (backend 264, frontend 310, tsc 0, vue-tsc 0, build 0, playwright 67/67).
- PR `dev/block-h` → develop (мердж — только владельцем). ✅ PR #5.

### I1 — UI профиля и скора (frontend, после мерджа H) — ~110 строк + ~4 теста ✅ (2026-12-05)

- `MultiplayerGameView.vue` (~398–401): строка «Score {{ score }}» в оверлее результата
  (рядом с MMR/EXP; для не-рейтинговых сидов скор всё равно виден — он из match_over).
- `LobbyView.vue` (~161–165 + computed ~63–66): вторая строка блока профиля —
  `PC {{ perfectClears }} · атаки {{ totalAttacksSent }}/{{ totalAttacksNullified }} · рекорд {{ bestScore }}`
  с `data-testid`; без profileId строка скрыта.
- Тесты: компонентные (если есть покрытие оверлея/лобби в frontend jest) + ручная проверка
  типов; E2E — только существующие 67 (если оверлей/лобби-тесты зацепятся — чинить в этом же
  этапе).
- Гейты: frontend jest, `vue-tsc`, `npm.cmd run build`, playwright (полный).
- Ветка `dev/block-i` от обновлённого develop; PR → develop; доки (README/§8 — строка про UI)
  в этом же PR.

**Решения по ходу I1 (для ревью):**
- `LobbyView.vue` — не `<script setup>`, а `defineComponent` с явным `setup()` и return-объектом:
  новые computed обязательно добавлять в `return` (vue-tsc ловит: TS2339 в шаблоне). В
  `MultiplayerGameView.vue` возвращение уже добавлено сразу — там ошибок не было.
- Компонентных тестов на LobbyView/оверлей в frontend jest нет (проверено) — новые не заводили
  (план это допускал); покрытие — vue-tsc + E2E 67 (ничего не зацепилось).

---

## Рекон-якоря (проверено на develop @ cc0191a, 2026-12-05)

- `design.game/05_RATING_ELO_SYSTEM.md`: §1 — строки 7–35 (таблица источников 1.1, формула 1.2);
  §6-пример с `best_score` ~289.
- `shared/src/net/protocol.ts`: `MatchResult.score` ~633 (комментарий ~632: «score stays 0
  until block D» — устарел, обновить в H2), `GarbageArrival {rows, applyAt}` ~571–574
  (НЕТ `attackerId` — поэтому атрибуция по resolved-атакам, решение №2), `PlayerMatchRating` ~618.
- `backend/src/services/matchState.ts`: `SimPlayer.pending/delivered: GarbageArrival[]` ~94–96,
  `sp.linesCleared += cleared` ~557, PC ~568–569, counteract-nullified ~578, пуш 'all' ~606,
  пуш разрешённой атаки ~279 (+`attackerId` ~280), аксессоры ~400–412, `eliminatePlayer` ~232.
- `backend/src/servers/roomServer.ts`: `seriesResults` `score: 0` ~1334, результаты matchOver
  `score: 0` ~1526, `durationMs` ~1531, `statsById` ~1534–1541, вызов `rateMatch` ~1542,
  `eliminateSeat` ~1560+ (`state.eliminatePlayer` ~1577), накопление `seriesLines` в endRound
  ~1191–1200, bo4-старт серии ~1026, `reopenLobby` ~1615+, создание комнаты ~389 и ~1854,
  surrender-cause 'topout' ~696–715.
- `backend/src/services/profileService.ts`: `PlayerProfileRecord` (после G3: +3 счётчика),
  `applyMatchResults` (EXP ~200+), `MatchParticipantInput` (после G3), `ParticipantMatchStats`.
- Фронт: `MultiplayerGameView.vue` оверлей MMR/EXP ~398–401; `LobbyView.vue` бейджи профиля
  ~161–165 + computed ~63–66 (файл в `components/`, не `views/`); `multiplayerStore.ts`
  `MyProfileView` (после G3: +3 поля).

## Рамки (что НЕ делаем в этом блоке)

- Не трогаем порядок мест (wins/lines/elimination — блок E3/E5 остаётся как есть); скор —
  отображение и `best_score`, не ранжирование.
- Не вводим AFK-детект (вне объёма G, решение №2).
- Не меняем форму `GarbageArrival`/wire-протокол (решение №6 + решение №2).
- Не добавляем новых E2E (преемник решения №8).