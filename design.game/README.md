# Neon Tetris — Design Documents

> Папка содержит полный комплект геймдизайнерской документации для real-time мультиплеерного Тетриса (Vue 3 + Express + WebSockets).

---

## Состав документов

| № | Файл | Содержание | Кому читать |
|---|------|-----------|-------------|
| 01 | [01_NEON_TETRIS_GDD.md](./01_NEON_TETRIS_GDD.md) | Основной GDD: PvP-атака, баланс, Seed-синхронизация, лобби, Ready Check, чаты. | Разработчики, UI-дизайнер, геймдизайнер |
| 02 | [02_GAME_CONFIG.json](./02_GAME_CONFIG.json) | Все балансные числа в JSON: атака, комбо, задержки, лиги, randomizer. | Бэкенд-разработчик (дизайн-источник; в рантайме — зеркало `backend/src/config/mpBalance.ts`) |
| 03 | [03_SEQUENCE_DIAGRAMS.md](./03_SEQUENCE_DIAGRAMS.md) | Mermaid-диаграммы: полный цикл матча, раздача фигур, Queue Delay + Counteract, Perfect Clear, Ready Check Timeout. | Разработчики (фронтенд + бэкенд) |
| 04 | [04_SPECTATOR_MODE.md](./04_SPECTATOR_MODE.md) | Режим зрителя: роли, UI (сетка стаканов 2×2, карусель на мобильных), WebSocket-поток, ограничения. | Фронтенд-разработчик, UI-дизайнер |
| 05 | [05_RATING_ELO_SYSTEM.md](./05_RATING_ELO_SYSTEM.md) | Система рейтинга: MMR/Glicko-2, EXP и уровни, подбор игроков (matchmaking), таблица рангов, хранение. | Бэкенд-разработчик, аналитик |
| 06 | [06_DEEP_DIVE_AND_FIX_PROMPTS.md](./06_DEEP_DIVE_AND_FIX_PROMPTS.md) | Deep-dive ревью дизайна (P1–P9): корневые причины балансных/архитектурных проблем и промпты для их исправления. | Геймдизайнер, разработчики (предложения, не спецификация) |
| 09 | [09_DND_ART_AND_GEM_RULES.md](./09_DND_ART_AND_GEM_RULES.md) | DnD-арт-пак: плитки/фигуры/glow-анимации, маппинг gem-цветов на 7 тетрамино, бонус-правило «Gem Match» (доп. сгорания линий) с примерами на доске. | Художники, фронтенд, геймдизайнер |

---

## Статус реализации (2026-12-05)

Мультиплеерный MVP выпущен 2026-11-02 (`2.26.11`). Что из дизайн-база реализовано, а что нет —
решения зафиксированы в `docs/MP_RECON.md` §6 (скоуп v1 принял пользователь):

| Дизайн-документ | Статус |
|---|---|
| 01 GDD: seed-система, `global_step`, верификация `piece_lock`, garbage-атаки с Queue Delay + Counteract, Perfect Clear + иммунитет, чат комнаты, fast phrase, Ready Check | ✅ реализовано в MVP (комнаты — по коду; список комнат/лобби-лист и глобальный чат — вне v1) |
| 01 GDD: лиги, лобби-список, 4 игрока/BO4/Shortlist | ✅ реализовано в блоке E (PR #2, на ревью) |
| 02_GAME_CONFIG.json | ✅ зеркало в `backend/src/config/mpBalance.ts` (числа совпадают, v1.0.0 — подтверждено тест-зеркалом блока P9a); JSON Schema — `design.game/game-config.schema.json` (блок P9a); предложения 06-дока по балансировке **не** применялись |
| 03 Sequence diagrams | ✅ соответствующие потоки реализованы (цикл матча, раздача, Queue Delay + Counteract, Perfect Clear); Ready Check Timeout — упрощён до ready-статусов без таймаута |
| 04 Spectator mode | ✅ реализовано в блоке E (PR #2, на ревью) |
| 05 Rating/Glicko-2 | ✅ упрощённая редакция — блок E5 (PR #2, на ревью); matchmaking (§4) — блок F (ветка `dev/block-f`); штраф за дисконнект / PC-бонус / поля профиля (§8) — блок G (ветка `dev/block-g`); Match Score (§1) + `best_score` — блок H (ветка `dev/block-h`) |
| 06 Deep-dive промпты | частично superseded: P3 (реконнект) реализован иначе — rejoin по токену + grace + мягкий ресинхрон шагов (`docs/MP_NETWORK.md`); P9c (anti-spam fast phrase) реализован; P1/P2/P4/P6/P7 (баланс) не применялись; P5/P8 (рейтинг) — блок E; P9a (JSON Schema) — реализован (блок P9a, ветка `dev/block-p9a`); P9b (colorblind) снят владельцем 2026-12-05 |
| 07 | [07_AFK_DETECTION.md](./07_AFK_DETECTION.md) | AFK-детект простоя в матче: сигналы, порог, реакция (предупреждение/выбытие), штраф в рейтинге. Реализован (блок AFK). | Дизайнер, бэкенд-разработчик |

> **Блок F — матчмейкинг (§4 документа 05), реализован 2026-12-05** (ветка `dev/block-f`):
> очереди по лигам, скан с расширяющимся допуском, pre-match popup с подтверждением, посадка
> в комнату с авто-ready. Статус-заметка — в начале §4 `05_RATING_ELO_SYSTEM.md`, план —
> `docs/PLAN_BLOCK_F.md`.

> **Блок G — штраф за дисконнект + PC-бонус + поля профиля (§8 документа 05), реализован
> 2026-12-05** (ветка `dev/block-g`): P5-штраф за потерю связи в рейтинге (только `disconnect`/
> `reload`), EXP-бонус +10 за Perfect Clear, накопление `perfect_clears`/`total_attacks_sent`/
> `total_attacks_nullified` в профиле. Статус — в §8 `05_RATING_ELO_SYSTEM.md`, план —
> `docs/PLAN_BLOCK_G.md`.

> **Блок H — Match Score (§1 документа 05) + `best_score`, реализован 2026-12-05**
> (ветка `dev/block-h`): сертифицированный скор матча едет в `MatchResult.score` (клиры/PC/
> нейтрализации/survival/win/elim-бонусы; bo4 — сумма раундов + 50 победителю серии),
> `best_score` копится в профиле; UI (блок I1): скор в оверлее результата и строка
> `PC / атаки / рекорд` в лобби-профиле. Статус — в §8 `05_RATING_ELO_SYSTEM.md`, план —
> `docs/PLAN_BLOCK_H.md`.

---

## Как использовать

1. **Начинать с [01_NEON_TETRIS_GDD.md](./01_NEON_TETRIS_GDD.md)** — общая картина; статус
   реализации по каждому документу — в таблице выше.
2. **[02_GAME_CONFIG.json](./02_GAME_CONFIG.json)** — дизайн-источник балансных чисел. **В рантайме
   не загружается:** бэкенд использует скомпилированное зеркало `backend/src/config/mpBalance.ts`
   («keep the two files in sync» — комментарий в файле). При ребалансировке править оба файла
   и гонять тесты `matchState`.
3. **[03_SEQUENCE_DIAGRAMS.md](./03_SEQUENCE_DIAGRAMS.md)** — открыть в VS Code (расширение Mermaid) или на [mermaid.live](https://mermaid.live) для визуализации потоков.
4. **[04_SPECTATOR_MODE.md](./04_SPECTATOR_MODE.md)** и **[05_RATING_ELO_SYSTEM.md](./05_RATING_ELO_SYSTEM.md)** — читать параллельно с основным GDD при реализации соответствующих модулей.

---

*Генерация: 2026-04*