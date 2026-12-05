# План блока P9a — JSON Schema для 02_GAME_CONFIG.json

Статус: **на ревью у владельца** (2026-12-05). Ветка: `dev/block-p9a` от develop @ 5113367.
Регламент: план-док → «утверждаю» → код; этапы — отдельные коммиты + гейты; мердж PR — только владельцем.

## Контекст

- Владелец 2026-12-05: «делай» — порядок из чата: релиз (✅ сделано: main ← develop, деплой
  2.26.12.5113367) → P9a. P9b (colorblind) **убран из объёма** решением владельца.
- `design.game/06_DEEP_DIVE_AND_FIX_PROMPTS.md`, секция P9a: «`"$schema": "Neon Tetris Server
  Configuration v1.0"` — это просто строка, не ссылка на реальную схему». Фикс: создать
  `game-config.schema.json` (draft-07) и сослаться на неё из конфига.
- `design.game/README.md`: P9a — единственная оставшаяся задача промпта H (P9c реализован,
  P9b снят владельцем).

## Рекон (факты на 2026-12-05)

- `design.game/02_GAME_CONFIG.json` — 105 строк, **дизайн-источник**; в рантайме НЕ загружается
  (боевые числа — зеркало `backend/src/config/mpBalance.ts` + `mpConfig.ts`).
- Фактическая структура: top-level `$schema`/`description`/`version` + 7 блоков: `attack`,
  `perfect_clear`, `match`, `randomizer`, `chat`, `anticheat`, `garbage_visual`.
- Скач из 06-дока **неполон**: нет top-level `perfect_clear`, ключей `combo_multiplier`
  («1»/«2»/«3»/«4+»), `targeting_modes`, `garbage_counteract_stack`. Схема пишется по фактическому
  конфигу, скач 06 — ориентир по стилю (типы/границы/enum), не источник полей.
- `ajv` в зависимостях нет — добавить devDependency (draft-07 — нативный диалект ajv 8).
- Теста-зеркала `mpBalance.ts` ↔ JSON **нет**: README утверждает «числа совпадают», ничем не
  подтверждено; описание конфига обещает «править оба файла и гонять тесты» — тестов на дрейф нет.
- Промпт 06 [1] называет путь «game-design/game-config.schema.json» — устаревшее имя каталога;
  фактически схема живёт рядом с конфигом: `design.game/game-config.schema.json`.

## Решения (зафиксировать до кода)

1. **Расположение**: `design.game/game-config.schema.json` (рядом с конфигом); `$schema` в
   `02_GAME_CONFIG.json` → `"./game-config.schema.json"` (относительная ссылка, как требует 06).
2. **Валидация — на тест-этапе (jest + ajv), не в рантайме**: конфиг в рантайме не читается,
   рантайм-валидировать нечего; `$schema`-ссылка даёт IDE-валидацию при правке дизайна.
3. **`additionalProperties: false`** на закрытых объектах (top-level и все вложенные с фиксированным
   набором полей): опечатка в балансном числе должна падать на тесте, а не молча игнорироваться.
   Расширение конфига = явная правка схемы (дизайн-док — источник истины).
4. **Enum'ы** (по факту + смысл): `rounding` [ceil, floor, ceil_floor, none]; `win_condition`
   [survival_or_points, last_man_standing]; `algorithm` ["7-bag"]; `shuffle_algorithm`
   ["fisher_yates"]; `seed_format` ["uint32"]; `targeting_modes` items [top, all, random];
   `pieces` items [I, O, T, S, Z, J, L]; `color_pool` items — 7 фактических имён.
5. **Границы** (integer/number с minimum/maximum): `per_player_garbage_cap` [5, 100] (скач 06;
   факт 20 проходит); `max_players` [2, 4]; `wins_needed` [1, 5]; `max_rounds` [1, 10];
   `garbage_counteract_ratio` [0, 2]; задержки/длины ≥ 0; `combo_multiplier` значения ≥ 1.
   Все текущие значения конфига обязаны проходить схему (проверка — тест P1).
6. **Тест-зеркало**: ключевые числа `mpBalance.ts` ↔ `02_GAME_CONFIG.json` (страж дрейфа).
   Состав сверяется при написании; расхождения (число в TS не из JSON или наоборот) — фиксировать
   в этом плане, не чинить молча.
7. **ajv — devDependency**: рантайм/сборка не затрагиваются.

## Этапы

### P1 — схема + валидация + зеркало — ~180 строк + ~5 тестов
- `design.game/game-config.schema.json` (draft-07; по фактической структуре конфига; решения 3–5).
- `design.game/02_GAME_CONFIG.json`: `$schema` → `"./game-config.schema.json"` (решение 1).
- `npm.cmd install --save-dev ajv` (решение 7).
- `backend/tests/unit/gameConfigSchema.test.ts`:
  (а) текущий конфиг валиден — 0 ошибок;
  (б) негативные кейсы: сломанное поле (тип/граница/enum/лишнее поле) → ошибка схемы;
  (в) зеркало: числа `mpBalance.ts` совпадают с JSON (решение 6).
- Гейты: backend jest (полный) + tsc.

### P2 — доки + полный прогон + PR
- `design.game/README.md`: строка 02 (+схема), статус промпта H (P9a реализован; P9b снят
  владельцем — пометить, чтобы не висел «не сделан» молча).
- `design.game/06_DEEP_DIVE_AND_FIX_PROMPTS.md`: минимальная статус-заметка у P9a (док промптов —
  историю не переписываем).
- Этот план-док: статусы этапов.
- Полный прогон гейтов: backend jest, frontend jest, tsc, vue-tsc, build, playwright (67).
- PR `dev/block-p9a` → develop (мердж — только владельцем).

## Риски

- **ajv-версия**: draft-07 — нативный диалект ajv 8 (актуальная мажорная); конфликт мегов маловероятен.
- **additionalProperties: false** сломает будущие расширения конфига — осознанно (решение 3).
- **Зеркало-тест**: в `mpBalance.ts` могут быть числа, отсутствующие в JSON (например, производные),
  или vice versa — при сверке (решение 6) состав зафиксировать в этом доке; спорные cases — на ревью.
- **Схема vs скач 06**: скач неполон (perfect_clear и пр.) — пишем по факту; в PR отразить расхождение.

## Верификация

- jest: позитив + негативы + зеркало зелёные; полный прогон гейтов (P2).
- Ручная проверка (опционально, для владельца): редактор с поддержкой JSON Schema подсветит
  `02_GAME_CONFIG.json` по новой `$schema`-ссылке.