# 08 — Классы, прокачка и умения (дизайн)

Статус: **предложение** (ожидает решений владельца Q1–Q8, §13).
Концептуальный источник — внешний проект **TetrisDnD** (`D:\AllProject\TetrisDnD`, pnpm-workspace
packages/{core,data,content,...}); целевая реализация — этот репозиторий (Neon Tetris).
План-док `docs/PLAN_BLOCK_CLASSES.md` (этапы I1–I4) будет подготовлен после утверждения Q1–Q8 —
по образцу блока AFK (`design.game/07_AFK_DETECTION.md`, `docs/PLAN_BLOCK_AFK.md`).

## 1. Проблема / мотивация

Неоновый Тетрис уже имеет зрелый PvP-каркас: лобби по коду, WS `/ws`, лиги
`heads_up`/`shortlist`/`bo4` (`shared/src/net/protocol.ts:17`), серверную симуляцию матча с
реплей-валидацией каждого `PieceLock`, garbage-пайплайн с атаками и зачётом
(`backend/src/servers/roomServer.ts`, sweep `:1449-1484`), рейтинг с аккаунт-уровнем
(`shared/src/domain/rating.ts:179`, `backend/src/services/profileService.ts`).

Чего в нём нет — **игровой идентичности кроме счёта**: все матчи играются «одним классом»,
глубина ограничена линиями/combo/атаками. TetrisDnD (проект владельца) уже спроектировал и
кодово реализовал асимметричную систему из трёх классов с умением-слотами и прокачкой:

- rogue «Разбойник» — «Крадёт фигуры, портит пул соперника и прячет свои ряды»;
- warrior «Воин» — «Пробивает свой завал и сдвигает ряды, чтобы закрыть дыры»;
- mage «Маг» — «Сжигает свой завал и замедляет чужие фигуры».

Задача — перенести эту систему в Neon Tetris **не сломав server-canonical реплей** и не
тронувши формулы рейтинга (P5 и т.д.).

## 2. Цель / не-цели

**Цель:** классы (3), умений (слоты 1–2–3), прокачки классов (XP/уровни/очки умений) и
протокольной интеграции — аддитивно, поверх существующих пайплайнов garbage/профиля/lobby.

**Не-цели:**
- не менять формулы MMR/уровня аккаунта (`shared/src/domain/rating.ts`) — ось «класс» отдельная;
- не переносить из TetrisDnD: mutators/руны, fate meter, dungeon runs, deck, single-offline фазы
  (см. `TetrisDnD/docs/design/SINGLE_OFFLINE_PHASES.md`) — это другой режим игры;
- PvE вводится как **тренировочный** режим: одиночный матч против ИИ-бота для отработки комбо,
  прокачки класса и умений (§17); баланс MP при этом не затрагивается;
- не менять валидацию `PieceLock` (блок D) для умений тира T1;
- не вводить zod: в этом репозитории его нет (проверено по всем четырём package.json); параметры
  валидируются вручную по образцу `bad()` в `backend/src/servers/roomServer.ts`.

## 3. Соответствие TetrisDnD → Neon Tetris

| Концепт | Источник (TetrisDnD) | Адаптация здесь |
|---|---|---|
| Каталог классов | `packages/data/classes/{rogue,warrior,mage}.json` (schemaVersion 1) | Чистый каталог `shared/src/config/classes.ts` (без zod) |
| Модуль умения: data + чистый `execute(ctx)` | `packages/core/src/character/ability.ts` (`AbilityContext`, `AbilityResult{effects, events, cooldownMs, chargesSpent}`) | Серверная реализация в `backend/src/services/matchState.ts`-слое; клиент **не исполняет** умения, только рендерит |
| Карточки умений | `packages/core/src/abilities/{rogue,warrior,mage}.ts` | §6 (MP-адаптация, тиринг) |
| abilityBook (стоимость разблокировки, role pve/pvp/both) | `packages/data/classes/*.json` (`abilityIds` + `abilityBook[{id, role, cost}]`) | §7.2, costs как предложения |
| XP-кривая (геометрическая) | `packages/data/progression/default-xp-curve.json` (maxLevel 60, baseCost 10024, costRatio 1.06) | Ретюнинг под масштаб MP-матчей (§7.3) |
| Таблица атаки/garbage | `packages/data/garbage/default-garbage.json` | **Не переносим**: у Neon Tetris свои числа атаки — `design.game/02_GAME_CONFIG.json` (`attack.base_lines` single 1/double 2/triple 4/tetris 7/pc 10, `combo_multiplier`, `per_player_garbage_cap 20`) |
| Тики 60/с | весь core | Все длительности в **мс** (паттерн `MP_CONFIG`, `backend/src/config/mpConfig.ts`) |
| Скоринг с классовым множителем | TetrisDnD docs/product-context.md | V1 без множителя — Q8 |

## 4. Архитектура: server-canonical умения

### 4.1 Принципы

1. **Сервер — источник истины.** Клиент шлёт намерение (`AbilityUse`), сервер валидирует
   (класс, фаза, лига, разблокировка, cooldown, charges, rate-limit) и применяет эффект **в своей
   симуляции**, затем релеит конкретный результат (`AbilityCast`) всем в комнате. Это тот же
   принцип, что уже используется для garbage и `PieceLock`-реплея.
2. **Детерминизм.** Никакого rng с клиента: «мусорная» фигура для `steal-from-queue`/
   `substitute-piece` выбирается серверной ротацией `['O','Z','S','I']` по счётчику (паттерн
   `pickJunk` из `TetrisDnD/packages/core/src/abilities/rogue.ts`). Replay каждого `PieceLock`
   остаётся валидным.
3. **Аддитивность протокола.** Все новые поля — optional; старые клиенты живут (прецедент блоков
   G/H/AFK). Комнаты с выключенным флагом `MP_CLASSES_ENABLED=0` играются ванильно.
4. **Таргетинг атак** — через существующий `TargetingMode` комнаты (`top`/`all`/`random`,
   `shared/src/net/protocol.ts:20`): умение-атака бьёт в ту же цель, что и обычная атака garbage.

### 4.2 Тиры (ключевое инженерное решение)

Валидация матча сервер реплеит по `PieceLock`: любое умение, мутирующее **проверяемое состояние**
(очередь, топология поля), обязано быть учтено в реплее. Отсюда тиры:

- **T1 — «поверх существующих пайплайнов»**: эффект не трогает проверяемое состояние.
  Атака garbage → существующий пайплайн (`resolveDueAttacks`, доставка `GarbageArrival`
  `roomServer.ts:1476-1479`, reason `'ability'`); визуальные дебаффы (fog, замедление падения) →
  сервер выдаёт длительность, клиент применяет, реплей не затрагивается.
- **T2 — «канал учёта abilityEdits» (предложение)**: мутации очереди/поля, учитываемые по образцу
  `garbageRows` из `PieceLockPayload` (`shared/src/net/protocol.ts:149-192`): монотонный счётчик
  применённых мутаций + `seq` каждой `AbilityCast`; сервер применяет в своём порядке обработки,
  клиент — в полученном; расхождения гасятся существующим `ResyncRequest` (`protocol.ts:619`).
  Это самый большой инженерный риск блока (см. §12) — поэтому вынесен в отдельный этап I2b.
- **T3 — не входит в блок**: требует перестройки реплея (на сейчас нет ни одного умения, которому
  это нужно).

### 4.3 Эффект-примитивы (маппинг с TetrisDnD)

| Примитив | TetrisDnD-реализация | Тир здесь |
|---|---|---|
| `queue-garbage` (lines, reason 'ability') | warrior/mage | T1 (пайплайн атак) |
| `fog` (скрытие нижних рядов чужого экрана) | rogue `smoke-screen` | T1 (визуал) |
| `gravity-modifier` (скорость падения чужих фигур) | mage `time-slow`, rogue `shuffle-queue` | T1 (визуал/тайминг; сервер не валидирует темп локов) |
| `substitute-active-piece`, `take-queued-piece`/`insert-queue-piece` | rogue | T2 (очередь = проверяемое состояние) |
| `collapse-rows`, `insert-empty-rows`, `shift-rows`, `remove-cells` | warrior/mage/rogue | T2 (топология поля) |

## 5. Каталог классов (MP-адаптация)

Симметрия по силе / асимметрия по стилю — как в TetrisDnD (docs/product-context.md).

| Класс | Иконка | id | Блейб | Стиль | Слоты (1-2-3) |
|---|---|---|---|---|---|
| Разбойник | <img src="../frontend/public/assets/classes/class_rogue.png" width="48" alt="rogue"> | `rogue` | «Разбойник» | Кража фигур, порча пула соперника, скрытие своих рядов | steal-from-queue, substitute-piece, smoke-screen |
| Воин | <img src="../frontend/public/assets/classes/class_warrior.png" width="48" alt="warrior"> | `warrior` | «Воин» | Пробой своего завала, сдвиг рядов, переброс мусора | breach, transfer-lines, earthquake |
| Маг | <img src="../frontend/public/assets/classes/class_mage.png" width="48" alt="mage"> | `mage` | «Маг» | Сжигание своего завала, волны мусора, замедление чужих фигур | purge-flame, garbage-surge, time-slow |

Порядок слотов 1-2-3 сохраняется из `abilityIds` классовых JSON (удобно для UI-кнопок HUD).

## 6. Карточки умений

Начальные значения — из TetrisDnD (тики пересчитаны: 60 тиков = 1000 мс). Баланс правится в
`mpBalance.ts` / `02_GAME_CONFIG.json`, не в коде (§10).

### 6.1 Rogue

| Умение | Иконка | CD | Charges | Мишень | Параметры (нач.) | Эффект | Тир |
|---|---|---|---|---|---|---|---|
| **Перехват** (`steal-from-queue`) | <img src="../frontend/public/assets/abilities/steal_from_queue.png" width="40" alt="steal-from-queue"> | 15 000 | — | opponent | `queueIndex` 0..4 (def 0); junk — серверная ротация `O/Z/S/I` | Фигура оппонента на позиции `queueIndex` изымается, в конец его очереди ставится мусор | T2 |
| **Подмена** (`substitute-piece`) | <img src="../frontend/public/assets/abilities/substitute_piece.png" width="40" alt="substitute-piece"> | 4 000 | 3 | opponent | — | Активная фигура оппонента подменяется на мусор | T2 |
| **Дымовая завеса** (`smoke-screen`) | <img src="../frontend/public/assets/abilities/smoke_screen.png" width="40" alt="smoke-screen"> | 18 000 | — | opponent | `hiddenRows` 6, `durationMs` 6000 | Нижние 6 рядов поля цели скрыты **на её собственном экране** на 6 с (визуал; для соперника/зрителей поле видно) | T1 |

PvE-умения rogue (`shuffle-queue`, `picklock`, `cut-corners`, `alleyway`, `coin-flip`) и
PvP-расширение — §17.2; роль каждого умения — в `abilityBook` (`pve`/`pvp`/`both`).

### 6.2 Warrior

| Умение | Иконка | CD | Charges | Мишень | Параметры (нач.) | Эффект | Тир |
|---|---|---|---|---|---|---|---|
| **Прорыв** (`breach`) | <img src="../frontend/public/assets/abilities/breach.png" width="40" alt="breach"> | 20 000 | — | self | `rows` 3 | Вставка `rows` пустых рядов в самый плотный ряд (стек поднимается) | T2 |
| **Переброска** (`transfer-lines`) | <img src="../frontend/public/assets/abilities/transfer_lines.png" width="40" alt="transfer-lines"> | 18 000 | — | self+opponent | `rows` 3 | Схлопнуть `rows` самых нижних плотных рядов себя + отправить `rows` линий мусора оппоненту (reason `'ability'`) | T2 (своя часть) + T1 (garbage) |
| **Землетрясение** (`earthquake`) | <img src="../frontend/public/assets/abilities/earthquake.png" width="40" alt="earthquake"> | 22 000 | — | self+opponent | `rows` 3, `deltaCol` 1, `garbageLines` 2 | Сдвиг нижней band ряда на `deltaCol` (направление серверное) + 2 линии мусора оппоненту | T2 (сдвиг) + T1 (garbage) |

### 6.3 Mage

| Умение | Иконка | CD | Charges | Мишень | Параметры (нач.) | Эффект | Тир |
|---|---|---|---|---|---|---|---|
| **Очищающее пламя** (`purge-flame`) | <img src="../frontend/public/assets/abilities/purge_flame.png" width="40" alt="purge-flame"> | 12 000 | — | self | `rows` 3 | Сжечь `rows` самых нижних занятых рядов **без** семантики line-clear (не платит garbage/combo) | T2 |
| **Волна мусора** (`garbage-surge`) | <img src="../frontend/public/assets/abilities/garbage_surge.png" width="40" alt="garbage-surge"> | 15 000 | — | opponent | `baseLines` 1, `perCombo` 0.5, `maxLines` 3 | `lines = min(maxLines, baseLines + floor(combo × perCombo))` → garbage оппоненту (reason `'ability'`) | T1 |
| **Замедление времени** (`time-slow`) | <img src="../frontend/public/assets/abilities/time_slow.png" width="40" alt="time-slow"> | 20 000 | — | opponent | `gravityMultiplier` 0.55, `durationMs` 10000 | Фигуры цели падают на 45% медленнее 10 с (сервер выдаёт окно, клиент применяет; сервер темп не валидирует — реплей цел) | T1 |

### 6.4 Рекомендуемый состав v1

- **Этап I2a (T1, без нового учёта реплея):** `smoke-screen`, `garbage-surge`, `time-slow`,
  garbage-часть `earthquake` (как «Толчок» — 2 линии оппоненту, сдвиговая часть отложена в I2b).
- **Этап I2b (T2, канал `abilityEdits`):** `steal-from-queue`, `substitute-piece`,
  `transfer-lines`, полная `earthquake`, `breach`, `purge-flame`.
- Класс разблокировки умений внутри класса — очками (§7.2), поэтому «слабый старт класса»
  (одна стартовая ability с cost 0) сохраняется из TetrisDnD.

## 7. Прокачка классов

### 7.1 Хранилище и источник XP

- Аккаунт в Neon Tetris — `profileId` в localStorage без серверных аккаунтов
  (`shared/src/domain/player-profile.ts`); профиль живёт в JSON-файле `backend/data/players.json`
  (атомарная запись, паттерн `backend/src/services/profileService.ts`).
- **Аддитивные поля** в `PlayerProfileRecord` (`profileService.ts:33-59`):
  `classes?: Record<ClassId, { xp: number; level: number; abilityPoints: number; unlockedAbilityIds: string[] }>`;
  при загрузке старых сейвов — нормализация в `{xp:0, level:1, abilityPoints:0, unlocked: стартовая}`
  (тот же паттерн, что у `perfectClears`/`totalAttacksSent` из блока G).
- **Источник XP — только рейтинговые матчи** с `profileId` (места без `profileId` не качаются —
  существующее правило «без profileId не рейтингуются»); формула-предложение:
  `classXp = min(CAP, floor(score/2) + (win ? 250 : 0) + 25 × lines)`, CAP = 1500 за матч (Q3).
- **Аккаунт-уровень (`levelFromExp`, `rating.ts:179`) не трогаем** — отдельная ось прогресса;
  в `PlayerMatchRating` (`protocol.ts:629-636`) добавляются дельты класса (см. §9).

### 7.2 Очки умений и разблокировка

- +1 очко умений за каждый level-up класса.
- Стоимость разблокировки в abilityBook (предложение, Q3): слот 1 — 0 (открыт сразу),
  слот 2 — 2 очка, слот 3 — 3 очка. Итого полное открытие класса = 5 очков ≈ 6-й уровень.
- Асимметрия TetrisDnD сохраняется: у rogue стартовое умение с cost 0, у warrior/mage в PvP-сете
  все «полевые» умения стоят очков — ванильный стартовый набор v1 (§6.4) каждый игрок получает сам.

### 7.3 Кривая (ретюнинг под MP-масштаб)

Форма — геометрическая, как в `TetrisDnD/packages/data/progression/default-xp-curve.json`
(`cost(n→n+1) = baseCost × costRatio^n`), но числа под масштаб матча 90–300 с:

| Параметр | TetrisDnD | Предложение для MP |
|---|---|---|
| baseCost | 10024 | 4000 |
| costRatio | 1.06 | 1.18 |
| maxLevel | 60 | 25 |

Кумулятивный XP (предложение): L2 = 4000, L3 = 8720, L4 ≈ 14 290, L5 ≈ 20 862, L6 ≈ 28 617.
Полное открытие класса (5 очков → L6) ≈ 28,6 тыс. class XP ≈ 15–25 рейтинговых матчей —
долгая, но не пахотная прокачка.

### 7.4 Анти-фарм

- CAP class XP за матч (§7.1); XP только из рейтинговых матчей с profileId;
- серверная кулдаумно-событийная валидация (`AbilityCooldown`/`AbilityCharges` — §9);
- rate-limit middleware комнаты покрывает `AbilityUse` (паттерн `msgWindowMs/msgMaxPerWindow`,
  `mpConfig.ts`); AFK-умолчание умений не обходит: таймер простоя сбрасывается на `AbilityUse` (Q7).

## 8. Выбор класса (flow)

1. **Лобби:** пик класса в `RoomView` до `SetReady` (новый `ClientMsgType.ClassPick`); смена класса
   снимает ready. Комната с `MP_CLASSES_ENABLED=0` пик не показывает — ванильный матч.
2. **Матчмейкинг (блок F):** пик остаётся в лобби-попе матча (`match_found` confirm) — вариант
   «поп-оверлей», по образцу confirm-окна блока F (Q4).
3. **bo4:** класс фиксируется на всю серию (решение Q4); cooldowns сбрасываются на старте каждого
   раунда (раунд 90 с — кулдауны 12–22 с дают 4–6 кастов/раунд); перерыв bo4 замораживает таймеры
   умений (паттерн заморозки garbage-свипа `roomServer.ts:1454`).
4. **GameStartPayload:** класс и левелаут получателя передаются в старте матча
   (`shared/src/net/protocol.ts:489-504`) — реплей/спектейт/поздний rejoin видят класс.
5. **Спектейторы (док 04):** класс + уровень — бейджи в `RoomPlayerRef` и на досках зрителей;
   fog цели зрителям НЕ скрыт (§12).
6. **Rejoin/grace:** cooldowns и charges живут на сервере и переживают grace-переподключение
   (`rejoinGraceMs`); клиент при реконнекте получает состояние умений в resync-данных.

## 9. Протокол (аддитивно, `shared/src/net/protocol.ts`)

| Что | Поле/значение | Назначение |
|---|---|---|
| `ClientMsgType.ClassPick` (new, `'class_pick'`) | `{ classId }` | Лобби: выбрать класс (до ready; повторный пик снимает ready) |
| `ClientMsgType.AbilityUse` (new, `'ability_use'`) | `{ abilityId, params? }` | Активный матч: намерение каста; сервер валидирует и применяет |
| `ServerMsgType.AbilityCast` (new, `'ability_cast'`) | `{ casterId, abilityId, seq, targetId?, params, data }` | Ретрансляция конкретного результата (числа, junk-figura — серверные); `data` — конкретный эффект для рендера (строки, ряды, мусор) |
| `RoomPlayerRef` += | `class?: ClassId`, `classLevel?: number` | Бейджи лобби/серии/спектейта (optional) |
| `GameStartPayload` += | классы игроков (в `players[]` или map `playerId → {classId, unlockedAbilityIds}`) | Старт матча |
| `PieceLockPayload` += | `abilityEdits?: number` | Монотонный счётчик применённых T2-мутаций (учёт для реплея, по образцу `garbageRows`) — только с этапа I2b |
| `PlayerMatchRating` += | `classXpGained?: number`, `classLevelUps?: {classId, level}[]` | Дельты прогресса на экране результатов |
| `MatchResult` += | `class?: ClassId` (optional) | Отображение в результатах матча |
| `MpErrorCode` += | `AbilityLocked`, `AbilityCooldown`, `AbilityCharges`, `AbilityBadParams`, `ClassNotPicked` | Ошибки валидации каста (enum `protocol.ts:665-678`) |

Конвенция как у блоков G/H/AFK: только optional-поля, формулы существующих сообщений не менять;
обработчики в `roomServer.onMessage` (из боя llegan только известные типы — `AbilityUse` добавляется
в whitelist фазы playing).

## 10. Конфиг и баланс

- **Каталог** классов/умений (id, слоты, costs, базовые параметры) — `shared/src/config/classes.ts`
  (чистые данные, без zod; в TetrisDnD параметры валидировал `ZodTypeAny` paramsSchema — здесь
  ручная валидация по `bad()`-паттерну).
- **Числа баланса** (CD, charges, hiddenRows, gravityMultiplier, junk-ротация, CAP XP, параметры
  кривой) — паттерн `num('MP_XXX', default)` в `backend/src/config/mpConfig.ts` (96 строк,
  `Object.freeze`), компилируемое зеркало `backend/src/config/mpBalance.ts`, дизайн-источник —
  `design.game/02_GAME_CONFIG.json` (новый раздел `abilities`: `{ enabled, cooldowns_ms, charges,
  junk_rotation, fog_rows, gravity_multiplier, xp_cap_per_match, curve: {base_cost, cost_ratio,
  max_level}, unlock_costs }`). Правило репо: менять баланс — править `02_GAME_CONFIG.json` и
  `mpBalance.ts` одновременно.
- **Фиче-флаг** `MP_CLASSES_ENABLED` (env `MP_CLASSES_ENABLED`, дефолт 0 до одобрения Q1–Q8):
  выключен — ванильный матч, пик не предлагается, `AbilityUse` отклоняются `ClassNotPicked`.

## 11. Интеграция с существующими системами

| Система | Точка интеграции |
|---|---|
| Garbage-пайплайн | Умения-атаки входят через существующие атаки: `resolveDueAttacks(now)` в sweep (`roomServer.ts:1449-1484`) с reason `'ability'`; действуют `per_player_garbage_cap 20` и targeting-режим комнаты |
| Блок G (certified attacks) | Ability-garbage учитывается в `totalAttacksSent`/certified-статистике (`roomServer.ts:1238-1239`, `profileService.ts`) |
| Блок H (credit) | Топут от ability-garbage даёт +20 (`eliminationsCaused`) последнему атакующему (`roomServer.ts:1679-1684`) |
| Рейтинг P5 | MMR не меняется от класса/умений; `applyMatchResults` (`profileService.ts:246-247`) получает только дельту class XP отдельно от exp/level аккаунта |
| AFK (блок) | `AbilityUse` — сигнал активности: сбрасывает idle-таймер места (`resetAfkTimer`, `roomServer.ts:2141-2197`) — Q7 |
| matchLog (JSONL) | События `ability_use` (валидный/отклонён+код), `ability_cast`, `ability_applied` — по образцу `garbage_scheduled` (`roomServer.ts`) при `logsEnabled` |
| Rate-limit | `AbilityUse` проходит middleware окна сообщений (`msgWindowMs/msgMaxPerWindow`, `maxViolations 30`); главная节流 — кулдауны умений |
| Реконнект | Resync-данные матча дополняются cooldowns/charges/seq (`ResyncRequest`, `protocol.ts:619`) |
| Бой/реплей (блок D) | T1 не затрагивает проверяемое состояние; T2 — через `abilityEdits`-счётчик + `ResyncRequest` как страховка |

## 12. Риски

1. **Replay-дивергенция (T2)** — главный риск: мутации очереди/поля между сервером и клиентом
   (гонка in-flight `PieceLock` и `AbilityCast`). Митиги: этаппнг I2a→I2b, `abilityEdits` seq +
   `ResyncRequest`, E2E на двух браузерах. При провале E2E — T2-умения остаются за флагом.
2. **Баланс в рейтинге**: ability-garbage попадает в certified-статистику и может искажать
   ожидания от боёв; митиг — кулдауны/charges из каталога, CAP, наблюдение за статистикой до
   включения в bo4.
3. **Fog fairness**: на мобильных экранах 6 скрытых рядов могут закрывать почти всю доску цели;
   `hiddenRows` — конфиг (Q5); зрителям не скрываем (иначе нечестный spectator-опыт).
4. **Фарм прогрессии**: CAP за матч + только рейтинговые матчи с profileId (§7.4).
5. **Совместимость старых клиентов**: все поля optional; при `MP_CLASSES_ENABLED=0` протокол
   не расширяется поведенчески; E2E «старый клиент в комнате с классами» — обязателен.
6. **bo4-идентичность**: смена класса между раундами сломала бы серию — Q4 (фиксация на серию).
7. **time-slow и темп локов**: сервер не валидирует скорость падения, но Debuff может ощущаться
   нечестно при лагах; митиг — честный серверный `durationMs` и баннер с обратным отсчётом.

## 13. Открытые вопросы (предложения владельца ждут)

- **Q1. Раскрытие класса.** Предлагается: класс виден в лобби/серии/у зрителей сразу (проще баланс
  и ожидание). Альтернатива — скрыть до первого каста.
- **Q2. PvE-умения.** Решено владельцем: PvE вводится как тренировочный режим (§17.1), отсечение
  умений снято; расширенный каталог — §17.2-17.4 с ролью `pve`/`pvp`/`both` в `abilityBook`.
  В PvP-лобби умения с ролью `pve` недоступны (§17.5).
- **Q3. Числа прокачки.** Предлагается §7.3: baseCost 4000, costRatio 1.18, maxLevel 25,
  costs 0/2/3, CAP 1500 XP/матч, формула class XP из §7.1.
- **Q4. bo4 и матчмейкинг.** Предлагается: класс фиксируется на всю серию; пик — в лобби до ready
  (вариант: поп-оверей в блоке F при `match_found`).
- **Q5. Fog.** Предлагается: `hiddenRows` конфиг (дефолт 6, мобильный пресет 4); зрителям не
  скрывать.
- **Q6. Тиринг v1.** Предлагается: I2a = T1-умения, I2b = канал `abilityEdits` + T2 (решение
  «Ship T1 first» vs «всё сразу»).
- **Q7. AFK.** Предлагается: `AbilityUse` сбрасывает idle-таймер (умение = действие).
- **Q8. Скоринг.** Предлагается: в v1 **без** классового множителя счёта (как в TetrisDnD есть
  class multiplier — не переносим); классы влияют только на доску/очередь/garbage.

## 14. Верификация (гейты этапов)

- **Backend jest** (прецедент блоков G/H/AFK — 273 теста): валидация `ClassPick`/`AbilityUse`
  (фаза, лига, разблокировка, cooldown/charges через fake timers), детерминизм junk-ротации,
  нормализация старых сейвов `players.json`, bo4-сброс кулдаунов, `abilityEdits`-учёт (I2b),
  rate-limit.
- **tsc / vue-tsc / build** — 0 ошибок (гейт как в блоке AFK).
- **Frontend**: кейсы `multiplayerStore` на `AbilityCast` (паттерн `afkWarning`,
  `frontend/src/stores/multiplayerStore.ts:186`), баннеры по `mp-banner-warn`
  (`frontend/src/components/MultiplayerGameView.vue:378`), HUD-кнопки умений с cooldown-оверлеями.
- **E2E** (прецедент блока E, два браузерных контекста): пик класса → старт → каст
  `garbage-surge` → у цели `GarbageArrive` + баннер; «старый клиент» (без класса) в комнате с
  классами — ванильный матч.
- **Ручной прогон**: bo4-серия с классами, spectator-вид, реконнект в кулдауне.

## 15. Этапы (черновик плана-дока)

Ветка разработки — `dev/block-classes` от `develop` (регламент репо: мердж PR только владельцем).

- **I1 — Shared/протокол**: `shared/src/config/classes.ts` (каталог), типы/enum протокола (§9),
  фиче-флаг `MP_CLASSES_ENABLED` в `mpConfig.ts`. Гейты: tsc, юнит-тесты каталога.
- **I2a — Backend T1**: `ClassPick` в лобби, персист в `profileService` (+нормализация), валидация
  кастов, эффекты T1 через garbage-пайплайн и серверные окна дебаффов, релеи `AbilityCast`,
  AFK-сброс, matchLog-события, дельты класса в `PlayerMatchRating`. Гейты: jest, tsc.
- **I2b — Backend T2**: канал `abilityEdits` (счётчик в `PieceLockPayload`, seq в `AbilityCast`,
  resync-дополнения), T2-умения за под-флагом. Гейты: jest, E2E-дивергенция.
- **I3 — Frontend**: пик класса в лобби, HUD-умения (кнопки 1-2-3, cooldown-оверлеи, charges),
  баннеры `AbilityCast`, бейджи классов (лобби/серия/spectator), экран результатов с class XP.
  Гейты: vue-tsc, build, E2E.
- **I4 — Доки и приёмка**: статус этого дока, `docs/PLAN_BLOCK_CLASSES.md` («решения по ходу»),
  полный прогон гейтов, PR `dev/block-classes` → `develop`.

## 16. Ассеты (GameAssetStudio, проект `neon_tetris_classes`)

Всё сгенерировано в GameAssetStudio и лежит в репозитории в
`frontend/public/assets/{classes,abilities,board,vfx,audio}` (Vite раздаёт как `/assets/...`).

Провенанс: стили — Qwen-Image (NVFP4, tier `pbr20`) + BiRefNet cutout, 256×256 RGBA;
VFX — кинематические флипбуки 12 кадров 128×128 @ 16 fps (`fast_kinematics`, additive);
SFX — Stable Audio Open Small (Stability Community License, коммерч. < $1M/год);
музыка — ACE-Step 1.5 (MIT).

### 16.1 Иконки классов и умений (256×256, прозрачный фон)

| Группа | Файлы (в `frontend/public/assets/`) | Job GAS |
|---|---|---|
| Классы | `classes/class_rogue.png`, `classes/class_warrior.png`, `classes/class_mage.png` | `20261208_105146_nt_classes_icons` |
| Умения rogue | `abilities/{steal_from_queue,substitute_piece,smoke_screen}.png` | `20261208_105146_nt_ability_icons` |
| Умения warrior | `abilities/{breach,transfer_lines,earthquake}.png` | `20261208_105146_nt_ability_icons` |
| Умения mage | `abilities/{purge_flame,garbage_surge,time_slow}.png` | `20261208_105146_nt_ability_icons` |

Галерея оригиналов (256×256, прозрачный фон):

| Класс / умение | Rogue | Warrior | Mage |
|---|---|---|---|
| **Класс** | <img src="../frontend/public/assets/classes/class_rogue.png" width="96" alt="rogue"> | <img src="../frontend/public/assets/classes/class_warrior.png" width="96" alt="warrior"> | <img src="../frontend/public/assets/classes/class_mage.png" width="96" alt="mage"> |
| **Слот 1** | <img src="../frontend/public/assets/abilities/steal_from_queue.png" width="96" alt="steal-from-queue"> | <img src="../frontend/public/assets/abilities/breach.png" width="96" alt="breach"> | <img src="../frontend/public/assets/abilities/purge_flame.png" width="96" alt="purge-flame"> |
| **Слот 2** | <img src="../frontend/public/assets/abilities/substitute_piece.png" width="96" alt="substitute-piece"> | <img src="../frontend/public/assets/abilities/transfer_lines.png" width="96" alt="transfer-lines"> | <img src="../frontend/public/assets/abilities/garbage_surge.png" width="96" alt="garbage-surge"> |
| **Слот 3** | <img src="../frontend/public/assets/abilities/smoke_screen.png" width="96" alt="smoke-screen"> | <img src="../frontend/public/assets/abilities/earthquake.png" width="96" alt="earthquake"> | <img src="../frontend/public/assets/abilities/time_slow.png" width="96" alt="time-slow"> |

QA-примечание: `class_mage` — флаг `interior_alpha_holes` (3 дырки / 26 px — негативное
пространство вокруг парящей книги, приемлемо); у `time_slow`/`purge_flame` `stray_alpha_islands`
— намеренные детальные фрагменты (осколки-тетромино / искры пламени). Регенерация не требуется.

### 16.2 Поле и фигуры (DnD-стиль)

| Ассет | Файл | Назначение |
|---|---|---|
| Блок-сет 7 тетрамино | `board/tetris_blockset_dnd.png` (384×384) | Лист-сет: для интеграции нарезать на 7 спрайтов по ячейкам (QA-флаг `collage_multi_grid` ожидаем для сета) |
| Блок-плитка «железо» | `board/tetris_iron_block_tile.png` (384×384) | Тайл мусорного/каменного блока (железо + золото + самоцветы) |
| Фон поля | `board/tetris_board_backdrop.png` (512×1024) | Вертикальный под-фон 10×20 (замок, факелы, руны); job `20261208_113901_nt_board_backdrop_v2`. QA-флаги `edge_clipped`/`subject_too_large` — ложные для full-bleed подложки (заполняет весь холст) |

### 16.3 VFX-флипбуки (`frontend/public/assets/vfx/`)

| Кит | Файлы | Триггер |
|---|---|---|
| `nt_line_clear_burst` | `vfx/nt_line_clear_burst/sheet.png` + `frames/frame_00..11.png` | Очистка линии (cyan-white ударная волна, искры) |
| `nt_mage_burn` | `vfx/nt_mage_burn/sheet.png` + кадры |Mage-умение `purge-flame` (фиолетово-синее пламя, угли) |
| `nt_warrior_crush` | `vfx/nt_warrior_crush/sheet.png` + кадры | `earthquake`/`breach` (пылевая волна, осколки камня) |

Стрип-атлас 12×128px, additive blend — рендерить покадрово по таймеру умений (§6).

Примечание: кинематические кадры отрендерены полностью (детерминированный `fast_kinematics`,
GPU-video режимы wan2.2/ltx в GAS недоступны); AI-pass «hero core» в батче
`20261208_111149_vfx_batch` был прерван (интеррапт ComfyUI при разборе зависшего job-а
фона) — статус китов в GAS остался `queued`, но `sheet/frames/preview/hero` есть на диске
и в репозитории. Hero-кадры можно перегенерить повторным батчем при желании.

### 16.4 Аудио (`frontend/public/assets/audio/`)

| Кит | Содержимое | Использование |
|---|---|---|
| `20261208_111150_nt_classes_sfx` | 6 cue × 2 тейка: `rogue_steal`, `rogue_smoke_screen`, `warrior_breach`, `warrior_earthquake`, `mage_purge_flame`, `mage_time_slow` (.ogg) | События кастов (§9 `AbilityCast`) |
| `20261208_111150_nt_theme_menu` | Меню/лобби, C minor, 100 BPM, loop 32 с (.ogg) | `MenuView`/`RoomView` |
| `20261208_111151_nt_theme_battle` | Бой, D minor, 140 BPM, loop 32 с (.ogg) | `MultiplayerGameView` |

Статус движков: GPU-движки (Stable Audio Open Small / ACE-Step 1.5) в контейнере
`studio-audio` недоступны — генерация автоматически упала на детерминированный
процедурный синтез (`procedural_synth`/`procedural_music`, лицензия CC0). Все 16 тейков
прошли Audio QA (score 100: non_silent, no_clipping, loudness_ok, loop_seamless).
В репозиторий скопирован тейк v1 каждого cue (`audio/sfx/<cue>.ogg`) и по одному треке
(`audio/nt_theme_menu.ogg`, `audio/nt_theme_battle.ogg`); остальные тейки — в GAS для
выбора владельцем. При установке GPU-моделей в studio-audio киты можно перегенерить
(ai-качество) без изменения имён.

### 16.5 Интеграция

- Пик класса в лобби — `classes/*.png` (карточки 3-колоночный выбор §8).
- HUD-кнопки умений 1-2-3 — `abilities/*.png` + cooldown-оверлей (§14).
- Игровое поле — `board/tetris_board_backdrop.png` фоном, тетрамино из нарезки
  `tetris_blockset_dnd.png`, мусор — `tetris_iron_block_tile.png`.
- VFX проигрываются поверх поля на события: line-clear / касты умений (§6.3).
- Звук: SFX на `AbilityCast`/`GarbageArrive`, тема меню ↔ тема боя по фазе комнаты.

## 17. Тренировочный PvE и расширенный каталог умений

Предложение владельца (прокачка и развитие против бота + расширенное PvP-разнообразие).
Чертёж документа: код и PR не затрагиваются, пока владелец не проверит раздел.

### 17.1 Режим PvE-тренировки

- Одиночный матч: 1 игрок против ИИ-бота (комната без второго человека); поле 10×20, правила
  line-clear / garbage / гард-линии — без изменений (§3).
- Бот — три уровня сложности: **Новичок / Ветеран / Мастер** (базовый тик гравитации, точность
  раскладки = частота ошибок, частота использования умений). Бот не читает: те же примитивы,
  те же CD и таблицы §17.2-17.4.
- Награды: class XP и очки умений за победу и прогресс (CAP §7.3); на MP-рейтинг и ледерборды
  не влияют. Реплей PvE не уходит на MP-сервер; опционален локальный лог для разбора ошибок.
- Умения бота — пул с ролью `pve`; умения игрока с ролью `pve` в матче доступны, в PvP-лобби
  заблокированы (§17.5).

### 17.2 Rogue — +10 умений

| Умение | Роль | CD | Charges | Мишень | Параметры (нач.) | Эффект | Тир |
|---|---|---|---|---|---|---|---|
| **Шуфл очереди** (`shuffle-queue`) | pve | 15 000 | — | bot | — | Перемешать очередь бота; в конец его очереди добавить 1 линию мусора | T1 |
| **Взлом** (`picklock`) | pve | 16 000 | — | bot | `revealRows` 3, `durationMs` 10000 | Показать следующие 3 ряда поля бота на 10 с | T1 |
| **Подрезка** (`backstab`) | pvp | 25 000 | — | opponent | `windowMs` 20000, `maxLines` 1 | Если соперник сбросит ≤1 линию за 20 с после каста — 1 линия мусора ему | T2 |
| **Метка тени** (`shadow-mark`) | both | 18 000 | — | opponent | `pieces` 2, `durationMs` 12000 | Следующие 2 фигуры очереди соперника видны вам | T1 |
| **Обрезка углов** (`cut-corners`) | pve | 14 000 | 2 | self | `cells` 4 | Снять до 4 garbage-ячеек с нижних рядов своего поля | T1 |
| **Фантомный сброс** (`phantom-drop`) | pvp | 20 000 | — | opponent | `pieces` 1, `gravityMultiplier` 0.75 | Следующая фигура соперника падает на 25% медленнее | T1 |
| **Карманная дрянь** (`pocket-junk`) | pvp | 16 000 | — | opponent | `position` 2 | Вставить 1 линию мусора в очередь соперника на позицию 2 | T1 |
| **Алейвей** (`alleyway`) | pve | 15 000 | — | bot | `gravityMultiplier` 1.2, `durationMs` 8000 | Заставить бота спешить: его гравитация +20% на 8 с | T1 |
| **Метка вора** (`mark-of-thief`) | both | 22 000 | 1 | self | `lines` 1, `durationMs` 15000 | Следующая полученная атака мусора уменьшена на 1 линию (мин. 0) | T2 |
| **Монетка** (`coin-flip`) | pve | 18 000 | — | self | `cells` 6, `failChance` 0.3 | Снять до 6 garbage-ячеек; при неудаче (30%) сверху добавляется 1 пустой ряд | T2 |

### 17.3 Warrior — +10 умений

| Умение | Роль | CD | Charges | Мишень | Параметры (нач.) | Эффект | Тир |
|---|---|---|---|---|---|---|---|
| **Сверхпрорыв** (`overbreak`) | pvp | 30 000 | — | self | `rows` 5 | Как `breach`, но 5 рядов в самый плотный ряд (сильный подъём стека) | T2 |
| **Толчок ряда** (`row-shove`) | pve | 12 000 | — | self | `deltaCol` 2 | Сдвинуть нижний ряд своего поля на 1 клетку в сторону (без мусора) | T1 |
| **Железная стража** (`iron-guard`) | both | 20 000 | 1 | self | `lines` 1, `durationMs` 12000 | Поглотить 1 линию следующей полученной атаки мусора | T1 |
| **Топот** (`quake-stomp`) | pve | 14 000 | — | self | `cells` 3 | Раздавить до 3 garbage-ячеек в нижнем ряду своего поля | T1 |
| **Булварк-пуш** (`bulwark-push`) | pve | 24 000 | — | self | `rows` 2 | Схлопнуть свои 2 нижних ряда **без** отправки мусора оппоненту | T2 |
| **Боевой клич** (`war-cry`) | pvp | 18 000 | 2 | self | `pieces` 2, `gravityMultiplier` 1.2 | Следующие 2 свои фигуры падают на 20% быстрее (риск ради темпа) | T1 |
| **Снос** (`demolish`) | pve | 26 000 | — | self | `cells` 8 | Раздавить до 8 garbage-ячеек в нижних двух рядах своего поля | T2 |
| **Обратный огонь** (`return-fire`) | pvp | 24 000 | 1 | self | `lines` 2, `durationMs` 10000 | В течение 10 с полученная атака мусора (до 2 линий) возвращается атакующему | T2 |
| **Титанов захват** (`titan-grip`) | pvp | 26 000 | — | opponent | `durationMs` 6000 | Очередь соперника не продвигается 6 с (его следующая фигура задержана) | T2 |
| **Осадная машина** (`siege-engine`) | pve | 12 000 | — | self | `rows` 2 | Быстрый мини-прорыв: 2 ряда в самый плотный ряд (короткий CD) | T1 |

### 17.4 Mage — +10 умений

| Умение | Роль | CD | Charges | Мишень | Параметры (нач.) | Эффект | Тир |
|---|---|---|---|---|---|---|---|
| **Угольный след** (`ember-trail`) | pvp | 14 000 | — | opponent | `pieces` 1, `gravityMultiplier` 0.85 | Следующая фигура соперника падает на 15% медленнее | T1 |
| **Вспышка** (`flare-burst`) | pve | 13 000 | — | self | `cells` 4 | Сжечь до 4 cells в нижнем ряду своего поля (без семантики line-clear) | T1 |
| **Тепловая волна** (`heat-wave`) | both | 24 000 | — | self+opponent | `rows` 2 | Сжечь свои 2 нижних ряда и отправить оппоненту 1 линию мусора | T2 |
| **Ледяной оковы** (`frost-bind`) | pvp | 26 000 | — | opponent | `gravityMultiplier` 0.4, `durationMs` 6000 | Сильное замедление: гравитация соперника −60% на 6 с | T2 |
| **Сжигание маны** (`mana-burn`) | pve | 20 000 | 1 | bot | — | Бот пропускает использование следующего умения | T1 |
| **Цепь пламени** (`chain-flame`) | both | 26 000 | — | self | `rows` 5 | Сжечь 5 своих нижних рядов без семантики line-clear | T2 |
| **Искры-веер** (`spark-volley`) | pve | 15 000 | — | bot | `lines` 1, `revealRows` 2 | 1 линия мусора боту + показать его следующие 2 ряда на 8 с | T1 |
| **Медленное поле** (`slow-field`) | pvp | 28 000 | — | both | `gravityMultiplier` 0.8, `durationMs` 8000 | Гравитация обоих игроков −20% на 8 с (тактический темп-контроль) | T2 |
| **Метка пирa** (`pyre-mark`) | pvp | 25 000 | — | self | `rows` 3, `garbagePerCells` 3, `maxLines` 2 | Сжечь свои 3 нижних ряда; за каждые 3 сожжённые garbage-ячейки — 1 линия мусора оппоненту (макс. 2) | T2 |
| **Временной разлом** (`time-warp`) | pve | 22 000 | — | self | `gravityMultiplier` 0.6, `durationMs` 12000 | Своя гравитация −40% на 12 с: тренировка спокойного расклада | T2 |

### 17.5 Интеграция, роли и иконки

- Роли кладутся в существующее поле `abilityBook[{id, role, cost}]` (§5); стоимость разблокировки
  как в §7.2: T1 = 2 очка, T2 = 3 очка.
- Иконки 30 новых умений — будущий job GAS (`nt_ability_icons_v2`, 256×256, прозрачный фон,
  провенанс как в §16). До генерации HUD-кнопка показывает плейсхолдер: цвет класса + аббревиатура.
- Конфиг бота: `mpConfig.pveBot` (`level`, `tickMs`, `errorRate`, `abilityPool`) — только конфиг,
  новый протокол не вводится; PvE-матч не создаёт `ReplaySubmit`, гейты MP (§14) не меняются.
- Баланс: числа в таблицах — начальные предложения владельца-черновика; правка в
  `mpBalance.ts` / `02_GAME_CONFIG.json` (§10), не в коде.

---
*Ссылки-якоря исходников: TetrisDnD — `packages/data/classes/*.json`,
`packages/core/src/character/ability.ts`, `packages/core/src/abilities/{rogue,warrior,mage}.ts`,
`packages/data/progression/default-xp-curve.json`, `packages/data/garbage/default-garbage.json`,
`docs/product-context.md`. Neon Tetris — `shared/src/net/protocol.ts`,
`shared/src/domain/{player-profile,rating}.ts`, `backend/src/servers/roomServer.ts`,
`backend/src/services/{profileService,matchState}.ts`, `backend/src/config/{mpConfig,mpBalance}.ts`,
`design.game/02_GAME_CONFIG.json`, `frontend/src/{stores/multiplayerStore.ts,components/MultiplayerGameView.vue}`.*
