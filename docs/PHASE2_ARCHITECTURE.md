# Фаза 2: Архитектурное ревью + Тесты

**Версия:** v1.4
**Статус:** ✅ Завершено (на момент фазы — 74 теста; на момент аудита: 109 frontend + 21 backend unit, 16 E2E — см. `docs/AUDIT_REPORT.md` §11)
**Дата:** 2025-09-08

---

## To-Do List

| # | Задача | Статус |
|---|--------|--------|
| 2.1 | SRP рефакторинг: вынести renderer.ts | ✅ |
| 2.2 | SRP рефакторинг: вынести piecePreview.ts | ✅ |
| 2.3 | Unit-тесты frontend (jest) | ✅ |
| 2.4 | Unit-тесты backend (jest) | ✅ (9 тестов) |
| 2.5 | E2E тесты (playwright) | ✅ (14 тестов) |
| 2.6 | Исправлен isValidPosition (y<0) | ✅ |
| 2.7 | Build проходит | ✅ |
| 2.8 | Исправлен render loop (бесконечная рекурсия) | ✅ |
| 2.9 | Unit-тесты renderer | ✅ (8 тестов) |
| 2.10 | Console error interception | ✅ |
| 2.11 | E2E keyboard controls | ✅ |

---

## SRP Рефакторинг

### 2.1. GameBoard.vue → renderer.ts

**`frontend/src/engine/renderer.ts`** — чистая функция `render(ctx, state, width, height)`
**`frontend/src/engine/piecePreview.ts`** — функция `renderPiecePreview(canvas, pieceType)`

### 2.2. gameStore.ts — исправлен

- `onGameOver` отправляет score на сервер
- `playerName` ref для сохранения имени
- Guard после Game Over предотвращает начисление очков

---

## Тесты

### Unit (jest + ts-jest)

**Frontend — 51 тест, все проходят:**
- `tests/unit/engine.test.ts` — 15 тестов (engine, move, pause, game over)
- `tests/unit/board.test.ts` — 14 тестов (board manager)
- `tests/unit/pieces.test.ts` — 14 тестов (factory, shapes, buildPiece)
- `tests/unit/renderer.test.ts` — 8 тестов (render, ghost, pause, game over, no recursion)

**Backend — 9 тестов, все проходят:**
- `tests/unit/scoreService.test.ts` — 9 тестов (saveScore, getTopScores, getLeaderboard, getPlayerStats, getPlayerScores)
- Исправление: вынесен DB_PATH в конструктор `ScoreService({ dbPath })` — тесты изолируют БД

### E2E (playwright)

- `tests/e2e/game.test.ts` — 10 тестов (menu, start, board render, console error detection, HUD, game over, menu btn, pause/resume, keyboard movement, rotation)
- `tests/e2e/leaderboard.test.ts` — 4 теста (navigate, table, tabs, back)
- Итого: **14 тестов, все прошли** за 20.8 сек
- Конфиг: `tests/playwright.config.ts` — testDir: './e2e'
- **Console error interception:** `main.ts` перехватывает `console.error` и `window.onerror` → `window.__consoleErrors` → E2E-тесты проверяют `toHaveLength(0)`

---

## Исправления багов

### 2.6. isValidPosition не блокировал y<0

**Файл:** `frontend/src/shared/domain/board.ts`
**Проблема:** И-тетромино могло спавниться над доской
**Исправление:** добавлен `boardY < 0` в проверку границ

### 2.8. Render loop — бесконечная рекурсия

**Файл:** `frontend/src/components/GameBoard.vue`
**Проблема:** локальная `function render()` перекрывала импорт `render` из `renderer.ts` → бесконечная рекурсия → `RangeError: Maximum call stack size exceeded`
**Исправление:** переименован в `renderCanvas()`
**Тесты:** `renderer.test.ts` — 8 тестов (render safe, no recursion, 100 calls)

### 2.10. Console error interception

**Файл:** `frontend/src/main.ts`, `tests/e2e/game.test.ts`
**Проблема:** E2E тесты не ловили JS exceptions — RangeError проходил мимо
**Исправление:** `window.onerror` + `console.error` перехватываются → `window.__consoleErrors`
**Тесты:** все E2E-тесты проверяют `toHaveLength(0)`

---

## Build

- `npm run build` — проходит (backend: tsc, frontend: vite build)
- TypeScript компиляция — 0 ошибок
- Vite build — 52 modules transformed

---

## Reference: Rotation System Fix

**См. также:** `docs/PHASE1_FIXES.md` — раздел 1.5. Актуальный справочник —
`docs/ROTATION_SYSTEM_REFERENCE.md`.

Вращение фигур (боевой код — с MP блока A живёт в пакете `shared/`, корень репозитория):
- `PIECE_SHAPES` (`shared/src/domain/pieces.ts`) — матрицы 3×3 (T,S,Z,J,L), 4×4 (I), 2×2 (O), по 4 клетки в каждой ориентации
- `GameEngine.rotatePiece` (`shared/src/engine/game-engine.ts`) — канонические SRS wall kicks
- `isValidPosition(piece, pos)` — проверка только заполненных клеток и границ поля
- ghost-фигура считается **в движке** (`GameEngine.getGhostY()`/`landingRow()` — единственный
  источник; с блока 5 сингла A7; сторе остаётся только прочитать значение)
- kick-таблицы: 12 направленных пар поворотов — 8 пар 90° (`0>1`, `1>0`, `1>2`, `2>1`, `2>3`,
  `3>2`, `3>0`, `0>3`) + 4 пары 180° (`0>2`, `2>0`, `1>3`, `3>1`, блок 3 сингла A5),
  отдельные для I и JLSTZ, по 5 смещений; ось Y движка направлена вниз → знаки `y` инвертированы.
  Формулировка «11 позиций (включая диагональные)» относилась к legacy `app.js` и боевому коду не соответствует.
- Проверка: `frontend/tests/unit/rotation-geometry.test.ts`, `frontend/tests/unit/rotation-kicks.test.ts`

---

## Changes Log

| Версия | Дата | Изменения |
|--------|------|-----------|
| v1.0 | 2025 | Начальная версия плана |
| v1.1 | 2025 | Все тесты проходят, баг isValidPosition исправлен |
| v1.2 | 2025 | Backend: ScoreService testable через dbPath опцию. E2E: 9 тестов, все прошли за 2.2s |
| v1.3 | 2025 | render loop: переименован в renderCanvas, бесконечная рекурсия исправлена. +8 renderer тестов |
| v1.4 | 2025 | Console error interception (window.onerror + console.error), 14 E2E тестов |
