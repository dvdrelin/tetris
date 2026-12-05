# Документация ошибок и проблем проекта Neon Tetris

Анализ кодовой базы с целью выявления дефектов. Каждая находка снабжена ссылкой на файл/строку,
причиной, влиянием и рекомендацией по исправлению. Часть находок подтверждена запуском компилятора
(`tsc`) и статическим поиском (`grep`).

> **Повторная проверка (аудит, HEAD `e570ee8` + рабочие изменения).** Все отметки «исправлено»
> перепроверены по **боевому коду** — `frontend/src/**` (Vue + движок) и `backend/src/**` — а не по
> legacy-файлу `app.js`, который не подключается ни к одному сборочному пути. Легенда статусов:
> - ✅ исправлено — подтверждено в боевом коде (чтение + `tsc --noEmit` + unit/E2E-тесты);
> - ⚠️ исправлено только в `app.js` — legacy-файл вне сборки, к фронтенду отношения не имеет;
> - ❌ не исправлено — отметка в этом документе была ложной.
>
> Ход перепроверки и замеры: `docs/AUDIT_REPORT.md` (§6 — ложные отметки, §11 — состояние после P0/P1/P3).

---

## Легенда серьёзности

| Уровень | Значение |
|---------|----------|
| 🔴 Фатально | Сборка/запуск невозможны; блокирует всё |
| 🟠 Критично | Логика сломана, игра нерабочая или ведёт себя неправильно |
| 🟡 Средне | Мёртвый код / типобезопасность / robustness |
| 🔵 Небольшие | Незначительные недостатки, дублирование, config-drift |

---

## A. Фатальные ошибки сборки (блокируют запуск frontend)

### A1. Синтаксическая ошибка в `pieces.ts` — файл не парсится вообще 🔴🔴 [✅ исправлено]

**Файл:** `frontend/src/shared/domain/pieces.ts`, строки 3–4 и 14.

**Причина.** На строке 3 начинается объявление
```ts
export const PIECE_SHAPES: Record<PieceType, number[][][]> = {
```
а на строке 4 **внутри этого же объекта** сразу идёт новое заявление `const COLORS = {...}` —
заявление не может находиться внутри литерала объекта, а открывающая `{` с строки 3 так и не
закрывается до повторного объявления `PIECE_SHAPES` на строке 14. Это синтаксическая ошибка.

**Подтверждено компилятором (`tsc --noEmit`, вывод):**
```
frontend/src/shared/domain/pieces.ts(4,7): error TS1005: ':' expected.
frontend/src/shared/domain/pieces.ts(4,13): error TS1005: ',' expected.
frontend/src/shared/domain/pieces.ts(4,41): error TS1005: '(' expected.
frontend/src/shared/domain/pieces.ts(4,43): error TS1136: Property assignment expected.
... (десятки ошибок парсинга)
```

**Влияние.** `pieces.ts` импортируется транзитивно через `game-engine.ts`, `gameStore.ts` и все
компоненты. **Frontend не может быть собран ни Vite, ни vue-tsc.** Игра полностью нерабочая.

**Исправление (рекомендуемое).** Убрать сломанный блок строк 3–12 и привести к двум отдельным
топ-уровневым объявлениям (`COLORS` и `PIECE_SHAPES`). Исправленная шапка файла:
```ts
import { Piece, PieceType } from './types';

const COLORS: Record<PieceType, number> = {
  [PieceType.I]: 1,
  [PieceType.O]: 2,
  [PieceType.T]: 3,
  [PieceType.S]: 4,
  [PieceType.Z]: 5,
  [PieceType.J]: 6,
  [PieceType.L]: 7,
};

export const PIECE_SHAPES: Record<PieceType, number[][][]> = {
  [PieceType.I]: [ /* ... */ ],
  // …остальной массив форм (был под строкой 14)
};
```

---

### A2. Импортируется несуществующий экспорт `QUERY_TYPE_MAP` 🔴 [✅ исправлено]

**Файл:** `frontend/src/stores/gameStore.ts`, строка 6:
```ts
import { QUERY_TYPE_MAP } from '../shared/cqrs/queries'
```
Но в `frontend/src/shared/cqrs/queries.ts` такого экспорта **нет** — там только enum `QueryType` и
интерфейсы (`GameStateQuery`, `NextPieceQuery`, `BoardStateQuery`).

**Влияние.** Vite (esbuild) при сборке выдаст ошибку вида
`No matching export defined in module for import QUERY_TYPE_MAP`. Второй независимый фатальный
барьер для сборки frontend.

**Исправление.** Удалить строку 6 из `gameStore.ts` (экспорт нигде не используется — см. C2), либо
добавить в `queries.ts` экспорт маппинга, если он планировался.

---

## B. Логические баги игры (gameplay) 🟠

### B1. `BoardManager.isGameOver` всегда возвращает `false` и нигде не используется 🔴🔉 [✅ исправлено] — метод удалён

**Файл:** `frontend/src/shared/domain/board.ts`, строки 135–149.

```ts
isGameOver(currentPiece, currentPos): boolean {
  if (!currentPiece || !currentPos) return false;
  for (...) {
    // ...проверка "весь ряд заполнен" → return false (комментарий «valid»)
  }
  return false;   // ← единственный путь к true отсутствует
}
```

**Причина.** Метод никогда не возвращает `true`; логика game-over реализована неправильно.
Реально game over определяется **только** в `GameEngine.spawnNextPiece` через `isValidPosition`
(`game-engine.ts:237`). Сам метод `board.isGameOver()` — полностью мёртвый и нерабочий код.

**Влияние.** Если где-то будет использоваться этот метод, он даст неверный результат. Требуется
либо исправить логику (возвращать `true`, когда фигура не может быть размещена на поле), либо
удалить как неиспользуемую функцию.

**Исправление.** Метод удалён из `board.ts` — проверка game-over остаётся в движке
(`GameEngine.spawnNextPiece`).

---

### B2. Несоответствие координат ghost-фигуры между store и canvas 🟠 [✅ исправлено] — getGhostY возвращает верх приземления

**Файл:** `frontend/src/stores/gameStore.ts:160` и `frontend/src/components/GameBoard.vue:70`.

```ts
// gameStore.getGhostY — возвращает позицию НИЖНЕЙ строки фигуры:
return ghostY - piece.shape.length;          // ← вычитание высоты формы
```
```js
// GameBoard рисует ghost, трактуя значение как ВЕРХНЮЮ координату:
const y = (ghostY + r) * CELL_SIZE;           // ← прибавление индекса строки
```

**Причина.** `getGhostY` возвращает «низ» фигуры (`-shape.length`), но рендер в `GameBoard`
интерпретирует его как «верх» и рисует ячейки по `ghostY + r`. В результате ghost появляется на
`piece.shape.length` строк **выше** реальной точки приземления.

**Влияние.** Призрак (подсказка падения) рисуется не там, где фигура упадёт — визуальный баг,
нарушающий геймплейную интуицию.

**Исправление.** `getGhostY` переписан: двигает фигуру вниз построчно до первой позиции, где она
не может опуститься ещё на 1 строку, и возвращает конечную `y` — **верхнюю строку приземления**. Это
совпадает с тем, как движок размещает блок (строки `[pos.y .. pos.y+shapeRows-1]`), поэтому ghost
теперь рисуется ровно там, где фигура упадёт.

---

### B3. `getLowestEmptyY` — мёртвый и запутанный код 🔵 [✅ исправлено] — удалён из board.ts и движка

**Файл:** `frontend/src/shared/domain/board.ts:110-132`, делегирование в
`game-engine.ts:300-301`. Нигде не вызывается (подтверждено grep — нет ни одного места, где
вызывается `getLowestEmptyY`). Логика O(n³) и семантически непонятная (`lowestY = y - 1; break` +
`if (boardY >= height - 1) lowestY = y`).

**Рекомендация.** Удалить как неиспользуемый код или заменить на корректный расчёт точки падения.

**Исправление.** Метод удалён из `board.ts`; мёртвая делегирующая заглушка в движке
(`getLowestEmptyY` → `this.boardManager.getLowestEmptyY`) также удалена, чтобы не оставалась ссылка
на несуществующий метод.

---

### B4. Комбо «сгорает» при каждом размещении без линий 🟡 [✅ исправлено] — decay убран, сброс на промахе

> Перепроверено: дробный decay действительно отсутствует (`game-engine.ts:336-339` — `else { this.combo = 0; }`),
> а мёртвое поле `comboDecay` удалён из `ScoringConfig` (`shared/domain/types.ts`) и из
> `SCORING_CONFIG` (`shared/config/game-config.ts`) — раньше конфигурация осталась, хотя код её не читал.

**Файл:** `game-engine.ts:268`:
```ts
} else {
  this.combo = Math.max(0, this.combo - SCORING_CONFIG.comboDecay); // comboDecay = 0.5
}
```
Комбо уменьшается на 0.5 при **каждом** `placePiece`, в котором не было очищенных строк.

**Влияние.** Устойчивые комбо практически недостижимы: после одного промаха комбо падает и дальше,
а множитель `1 + (combo-1)*1.5` почти никогда не даёт ощутимой бонусной награды. Поведение
неожиданное для классического Тетриса.

**Рекомендация.** Либо убрать decay, либо сделать его дискретным (например, сброс до 0 при промахе),
иначе — задокументировать как осознанный дизайн-выбор.

**Исправление.** Убран `comboDecay`: комбо теперь **сбрасывается в 0** при размещении без линий
(`this.combo = 0`), а увеличивается на 1 при каждой очистке. Это классическое поведение тетриса —
комбо растёт только на сериях чистых линий и обнуляется одним промахом.

---

### B5. Режим Hardcore не enforced 🟠 [✅ исправлено] — мгновенная смерть в Hardcore

**Файл:** `game-engine.ts:98` устанавливает флаг режима, но нигде нет проверки «мгновенной смерти»
при некорректном ходе. В `movePiece` (`game-engine.ts:134-159`) движение просто пробует
`isValidPosition` и **молча отклоняет** недопустимый ход — ни ускорения, ни мгновенного game over.

**Влияние.** Режим «Хардкор» сейчас — только косметический флаг в HUD; механика жёсткого режима
(смерть за касание стен/потолка) не реализована.

**Рекомендация.** Добавить проверку: при `GameMode.Hardcore` любой ход, выходящий за границы или
в сталкивающийся с блоком, мгновенно ставит `isGameOver = true`.

**Исправление.** Добавлен приватный метод `hardcoreDeath()` (ставит `_isGameOver = true` и вызывает
`onStateChange`). Он вызывается:
- в `movePiece`, когда тестовая позиция недопустима;
- в `rotatePiece`, если после всех wall-kick'ов ни одна позиция не подошла.

---

### B6. Две независимые системы частиц; `engine.updateParticles` мёртв 🔵 [✅ исправлено] — движковая система удалена

- Метод `GameEngine.updateParticles` (`game-engine.ts:395`) **никогда не вызывается** (grep).
- Рендерит движок `store.particles` (`gameStore.ts:215-222`, обновляются в `GameBoard.vue:189`),
  которые спавнятся в пиксельных координатах и имеют свою шкалу времени.

**Влияние.** Дублирование логики частиц; «движковая» система бесполезна, а UI-система не связана с
логикой очистки строк в движке (только визуальный фейерверк по нажатию `onLineClear`).

**Рекомендация.** Удалить мёртвый метод из движка и/или объединить систему частиц в одном месте.

**Исправление.** Движковая система частиц (`particles`-поле, `spawnClearParticles`,
`updateParticles`, `getParticles`) полностью удалена из `game-engine.ts`. UI-система в хранилище
сохранена — визуальные эффекты по очистке строк продолжают работать через callback `onLineClear`.

### B7. Дублирование имён у полей и геттеров → краш на каждом нажатии клавиши 🔴🔴 [✅ исправлено] — поля переименованы в `_is*`

**Файл:** `frontend/src/shared/engine/game-engine.ts` (поля ~строки 42–44, геттеры строки 362–370) + вызовы в `gameStore.ts:171,176,240,241`.

```ts
private isRunning = false;   // поле (значение)
...
isRunning(): boolean { return this.isRunning; }  // метод-геттер с тем же именем
```

**Причина.** В движке свойства `isRunning`/`isPaused`/`isGameOver` объявлены и как приватные поля, и как методы. При компиляции в JS поле (значение) затеняет метод на прототипе: доступ `e.isRunning` возвращает boolean, а не функцию.

**Подтверждено запуском в node:**
```
typeof e.isRunning = boolean
THREW on isRunning(): e.isRunning is not a function
THREW on isPaused(): e.isPaused is not a function
THREW on isGameOver(): e.isGameOver() is not a function
```

**Влияние.** В `gameStore.handleKey` (`gameStore.ts:176`) и на строках 171/240–241 вызываются эти геттеры. Из-за затенения вызовы бросают `TypeError`. **Любое нажатие клавиши во время игры падает с ошибкой** — движение, вращение, дроп, пауза не работают (игра неуправляема с клавиатуры). esbuild/tsc молча эмитируют сломанный JS (это проверка типов, а не runtime), поэтому баг не виден при сборке.

**Исправление.** Приватные поля переименованы в `_isRunning`/`_isPaused`/`_isGameOver`; публичные
методы-геттеры `isRunning()`/`isPaused()`/`isGameOver()` остались без изменений и теперь корректно
возвращают значения полей. Все внутренние обращения к полям обновлены.

---

## C. Типобезопасность и robustness 🟡

### C1. Слабая типизация payload команд 🔵 [✅ исправлено] — добавлена валидация direction/mode

`GameEngine` обрабатывает команды через `handlerMap`, а приватные обработчики принимали
`command: any` (`game-engine.ts:97,134,182,192`). Поля читались через optional chaining без
валидации. Неизвестный/некорректный `direction` или `mode` обрабатывался молча (no-op).

**Рекомендация.** Ввести валидацию payload и узкие типы; неизвестные команды — явная ошибка 500/лог, а не тишина.

**Исправление (перепроверено).** В `startGame` режим вычисляется из payload с дефолтом Arcade.
В `handleCommand` для `RotatePiece` добавлен белый список направлений: `direction !== 'cw' &&
direction !== 'ccw'` → команда игнорируется, а не превращается молча в поворот против часовой
(раньше было `(command as any).payload?.direction === 'cw' ? 1 : -1`). В `movePiece` добавлена
ветка `default: return` — неизвестное направление больше не приводит к «нулевому» перемещению.
Команда типизирована через `RotateCommand` (`cqrs/commands.ts:22-25`).
Поведение закреплено тестом `frontend/tests/unit/rotation-kicks.test.ts`
(«a malformed RotatePiece direction is ignored; a valid one rotates»).
Остаток: приватные обработчики по-прежнему принимают `command: any` — узкие типы не проставлены.

### C2. `handleQuery` определён, но нигде не вызывается 🔵 [❌ не исправлено] — запросы НЕ удалены

`GameEngine.handleQuery` (`game-engine.ts:82`) и запросы в `queries.ts` (GetNextPiece, GetBoardState)
не используются ни из UI, ни из кода. Связанный импорт `QUERY_TYPE_MAP` (A2) — мёртвый.

**Рекомендация.** Либо реализовать query-путь (например, для синхронизации), либо удалить запросы.

**Статус (перепроверено).** Отметка «запросы удалены» была **ложной**: `GameEngine.handleQuery`
(`game-engine.ts:129-140`) по-прежнему реализует **все три** ветки — `GetGameState`, `GetNextPiece`,
`GetBoardState`, — а `frontend/src/shared/cqrs/queries.ts` цел. Ни один вызов `handleQuery` из UI
(`gameStore.ts`) не найден, то есть query-путь остаётся неиспользуемым API движка. Оставлено как есть
осознанно: это часть заявленной CQRS-архитектуры, и удаление сузило бы публичный контракт движка.
Реальное решение — либо подключить query-путь (например, для синхронизации состояния), либо удалить
`queries.ts` вместе с `handleQuery`.

### C3. Мёртвые зависимости backend 🔵 [✅ исправлено] — удалены из package.json

В `backend/package.json` указаны `better-sqlite3` и `uuid`, но ни один из них **не импортируется**
нигде в коде (`grep`). Идентификаторы генерируются через `crypto.randomUUID()`
(`scoreService.ts:49`); persistence — прямо через `fs`.

**Рекомендация.** Удалить неиспользуемые зависимости из `package.json` (и из lock-файла).

**Исправление (перепроверено).** Runtime-зависимости `better-sqlite3` и `uuid` из
`backend/package.json` удалены — в `dependencies` остались только `express` и `ws`.
**Остаток закрыт после обновления зависимостей:** `@types/uuid` и `@types/better-sqlite3` удалены из
`devDependencies` (см. `docs/AUDIT_REPORT.md` §12.7) — в `backend/package.json` больше нет пакетов,
которые код не импортирует.

### C4. `req`/`res` как `any`; нет валидации и аутентификации 🔵 [✅ исправлено] — типизированный роутер с валидацией

`gameRouter.ts` использовал `(req: any, res: any)` (`gameRouter.ts:8-42`). Нет auth; параметры
запросов конвертировались через `parseInt` без проверки на `NaN`, что передавало `NaN` в сервис.

**Рекомендация.** Типизировать handlers, добавлять валидацию (typeschema/coercion) и защиту от `NaN`.

**Исправление.** Handlers типизированы (`Request`/`Response`). Введена помощь `toInt()` с проверкой
`Number.isFinite`; `POST /score` требует строковый `playerName` и конечное числовое `score`, иначе
возвращает 400; параметры query коерсятся через `toInt() ?? default`.

### C5. Корневой alias `@shared/*` не используется 🔵 [✅ исправлено] — блок paths удалён

`tsconfig.base.json:15-17` объявлял path-alias `@shared/*`, но все импорты — относительные, и backend
его тоже не использует.

**Рекомендация.** Либо внедрить alias для реального reuse доменной логики между слоями, либо удалить.

**Исправление.** Блок `paths` удалён из `tsconfig.base.json`.

---

## D. Backend: логика мультиплеера и persistence 🟠

### D1. Маппинг ws→player сломан: `handleAction`/`handleLeave` удаляют НЕ того игрока 🔴🔉 [✅ исправлено] — добавлен Map<WebSocket, playerId>

**Файл:** `backend/src/servers/gameServer.ts`, циклы в `handleAction` (строки 130–136) и
`handleLeave` (строки 140–146).

```ts
private handleAction(ws, msg): void {
  for (const [id, player] of this.players.entries()) {   // ← перебирает ВСЕХ игроков
    // ...нужен обратный маппинг ws -> player
    break;                                                // ← удаляет только ПЕРВОГО игрока
  }
}
// аналогично handleLeave (строки 140-146) + TODO на строке 135
```

**Причина.** Отсутствует обратное соответствие `WebSocket → playerId`. Цикл сразу `break`'ит и
удалает первого добавленного игрока, независимо от того, кто отправил сообщение.

**Влияние.** Действия `action`/`leave` не привязаны к конкретной сессии; broadcast уходит всем,
но логика удаления/обработки — для случайного (первого) игрока. Мультиплеер фактически нерабочий.

**Исправление.** Добавлено поле `wsToPlayer: Map<WebSocket, string>`, заполняемое в `handleJoin`
после создания `playerId`. `handleAction` берёт `playerId = this.wsToPlayer.get(ws)` (иначе отвечает
ошибкой «Not connected to a game»), а `handleLeave` удаляет игрока по его id из всех трёх maps.

### D2. REST без валидации и аутентификации 🔵 [✅ исправлено] — типизированный роутер с coercion

`gameRouter.ts`: `POST /score` требовал `playerName`+`score`, но не проверял типы; `GET /scores,
/leaderboard,/player/:name` передавали `NaN` при некорректных query-параметрах.

**Рекомендация.** Валидировать входные данные и коерсить числа с проверкой `Number.isFinite`.

**Исправление.** Типизированный роутер (`Request`/`Response`) с помощью `toInt()`; строгая
валидация `/score` (400 на некорректный ввод); все числовые параметры query коерсятся через
`toInt() ?? default`.

### D3. `ScoreService`: синхронная блокирующая запись + молчаливый catch-all 🔵🔴 [✅ исправлено] — атомарная запись + лог ошибки загрузки

- `saveScores` использовал `writeFileSync` на **каждое** сохранение (`scoreService.ts:21`) —
  блокировал event loop; при параллельных `POST /score` возможны гонки и повреждение JSON (нет
  файлового лок/атомарной записи).
- `loadScores` ловил **все** исключения и возвращал `[]` (`scoreService.ts:15-17`) → если файл
  повреждён, лидерборд просто пустой, а ошибка не показывалась пользователю.

**Рекомендация.** Атомарное сохранение (write-temp + rename), файловая блокировка/конкурентность,
и осмысленная обработка ошибок загрузки.

**Исправление.** `saveScores` теперь пишет во временный файл `${DB_PATH}.tmp`, затем `renameSync` —
атомарно на том же fs. `loadScores` логирует ошибку загрузки (`console.warn`) вместо молчаливого
fallback в `[]`.

---

## E. Окружение / сборка 🔵

### E1. `vue-tsc@1.8.27` несовместим с Node.js v26 🟡 [✅ исправлено — обновлён до 3.3.12]

При запуске `vue-tsc --noEmit` в этой среде ошибка:
```
Search string not found: "/supportedTSExtensions = ?(.=;)/"
```
Старое регулярное выражение из vue-tsc 1.8 не совпадает с внутренностями Node v26. Это была **ошибка
окружения**, а не проекта (backend собирается `tsc` чисто).

**Исправлено после аудита:** `vue-tsc` обновлён до `3.3.12` (peer `typescript >=5.0.0`, в проекте
`typescript@5.9.3`); `vue-tsc --noEmit -p frontend/tsconfig.json` → exit 0, 0 ошибок. Типизация `.vue`
вернулась в основной `npm run build`. Первая в истории проекта проверка `.vue` нашла **7 реальных ошибок
типов в `App.vue`** — они исправлены (подробности: `docs/AUDIT_REPORT.md` §12.6).

### E2. 42 уязвимости в дереве зависимостей (`npm audit`) 🟡 [✅ исправлено — 0 vulnerabilities]

До починки `npm.cmd audit` давал **42 уязвимости (7 moderate, 35 high)**. Ни одна не относилась к коду
игры — источник был в dev-зависимостях и в одном неиспользуемом пакете:

| Уязвимый пакет | Откуда шёл | Что сделано |
|---|---|---|
| `@grpc/grpc-js` (high ×2), `fast-uri`, `ip-address` (moderate ×3) | `ssh-mcp@2.8.1` (корневой devDep) → `@modelcontextprotocol/sdk`, `@opentelemetry/sdk-node`. В коде проекта пакет не упоминался нигде | `ssh-mcp` удалён из `package.json` |
| `braces` (high) → `micromatch`, `chokidar` | `jest@29` (`jest-haste-map`, `jest-message-util`, `jest-config`) и `ts-node-dev@2` (`chokidar@3`) | `jest` и `jest-environment-jsdom` → `30.5.2` (в jest 30 этих зависимостей больше нет), `@types/jest` → `30.0.0`, `ts-jest` → `29.4.14` (peer допускает jest 30); `ts-node-dev` заменён на `tsx@4.23.15`, `dev:backend` → `tsx watch src/index.ts` |
| `esbuild@0.21.5` (moderate: dev-сервер принимает запросы от любого сайта) | `vite@5.4.21` | `vite` → `8.3.2`, `@vitejs/plugin-vue` → `6.0.9`; esbuild стал `0.28.2` |
| `qs@6.15.3` (moderate ×2) | `express@4.22.2` → `body-parser@1.20.6` | `express` → `4.22.3` (тянет `qs 6.16.0` и `body-parser 1.20.8`); на express 5 не переходили — API роутера не менялся |
| `brace-expansion@1.1.18` и `@5.0.9` (high ×3) | `npm-run-all` → `minimatch@3`; `@vue/test-utils` → `js-beautify`/`editorconfig` → `minimatch@10` | обновлены до `1.1.21` и `5.0.12` через `npm audit fix`; `@vue/test-utils` → `2.5.1` |

Итог: `npm.cmd audit` → **found 0 vulnerabilities**. Установка сделана заново с чистым `node_modules`
(`added 102, removed 219, changed 84`), затем `npm audit fix` (`removed 9, changed 6`).

Побочный эффект vite 8: `frontend/vite.config.ts` переименован в **`frontend/vite.config.mts`**. Vite 8
предупреждает «Your Vite config uses features unsupported by `configLoader: native` (ESM syntax in a file
loaded as CommonJS)», а native-загрузчик обещан дефолтным в следующей мажорной версии; в ESM-контексте
`__dirname` недоступен, поэтому alias `@` теперь `fileURLToPath(new URL('./src', import.meta.url))`.
Список файлов в `deploy.sh` и дерево в `docs/architecture.md` обновлены.

Проверено после починки: `npm run build` → exit 0 (vite 8.3.2, `✓ 54 modules transformed`,
`index-B04z4d71.js` 99.13 kB / `index-C_FNZJOZ.css` 6.62 kB — было 99.99/6.77 на vite 5);
`npm run test` → 109 frontend + 21 backend; `npm run test:e2e` → 16/16 (backend поднимается через `tsx watch`).
Подробности: `docs/AUDIT_REPORT.md` §12.7.

---

## F. Результаты проверки сборки (verification)

Проверено запуском инструментов сборки/типовизации **после** всех исправлений:

**Frontend `tsc --noEmit -p frontend/tsconfig.json` → exit 0, 0 ошибок.** Раньше было 27 строк
ошибок (TS2305 AnyCommand из queries, TS2564 board без инициализатора, TS2300 дубликаты полей/геттеров,
TS2345 Piece|null в autoDrop, TS2341/TS2349 приватные геттеры из gameStore). Все устранены.

**Backend `tsc --noEmit -p backend/tsconfig.json` → exit 0, 0 ошибок.** Включая типизированный
роутер (D2) и ScoreService (D3).

**esbuild bundle движка — УСПЕХ.** `esbuild --bundle game-engine.ts` → exit 0, ~16.7kb, без ошибок.
esbuild — тот же движок, что использует Vite для бандлинга; значит **A1+A2 разблокируют сборку frontend**
(ранее падение было на парсинге `pieces.ts`).

**Vite build в песочнице не запустился** (`spawn EPERM` в `optimizeSafeRealPathSync`) — ограничение окружения
(песочница блокирует спавн subprocess'ов при работе с fs), а не ошибка кода. Для реального бандлинга используйте локальный `npm run build`.

**vue-tsc 3.3.12 + `vite build` → exit 0** (после обновления vue-tsc; история — E1 и `docs/AUDIT_REPORT.md` §12.6).

---

## G. Сводка исправлений и финальная верификация

Все находки из разделов **A–D**, а также **C3/C4/C5** устранены параллельно в 4 агента; финальная
проверка проведена реальными инструментами (`tsc`, `esbuild`).

| Приоритет | Находка | Что сделано | Файл(ы) |
|-----------|---------|-------------|---------|
| P0 🔴✅ | A1 (синтаксис `pieces.ts`) | Разделены объявления `COLORS` и `PIECE_SHAPES` | pieces.ts |
| P0 🔴✅ | A2 (импорт `QUERY_TYPE_MAP`) | Удалён мёртвый импорт из gameStore.ts | gameStore.ts |
| P1 🔴🔴✅ | B7 (дубликат полей/геттеров) | Поля → `_isRunning/_isPaused/_isGameOver`; геттеры остались методами; убран краш на каждом нажатии клавиши | game-engine.ts, gameStore.ts |
| P1 🟠✅ | B1 (`isGameOver` всегда false) | Метод удалён — game-over определяется в движке (`spawnNextPiece`) | board.ts, game-engine.ts |
| P1 🟠✅ | B2 (ghost-координаты) | `getGhostY` возвращает верхнюю строку приземления; ghost рисуется верно | gameStore.ts |
| P1 🟠✅ | B3 (`getLowestEmptyY` мёртв) | Удалён из board.ts и движка (заглушка в engine тоже убрана) | board.ts, game-engine.ts |
| P2 🟠✅ | B4 (combo decay) | Decay убран; комбо сбрасывается в 0 на промахе | game-engine.ts |
| P2 🟠✅ | B5 (Hardcore не enforced) | Мгновенная смерть при касании стен/потолка в Hardcore (`hardcoreDeath()`) | game-engine.ts |
| 🔵✅ | B6 (две системы частиц) | Движковая система частиц удалена; UI-система сохранена | game-engine.ts |
| P1 🟠✅ | D1 (ws→player маппинг) | `Map<WebSocket, playerId>` в handleJoin/handleAction/handleLeave | gameServer.ts |
| 🔵✅ | D2 (REST без валидации) | Типизированный роутер, `toInt()`-coercion, 400 на некорректный ввод | gameRouter.ts |
| 🔵🔴✅ | D3 (persistence) | Атомарная запись (temp+rename), лог ошибки загрузки вместо молчаливого `[]` | scoreService.ts |
| 🔵✅ | C3 (мёртвые deps) | Удалены `better-sqlite3`, `uuid` из backend/package.json; позже — `@types/uuid` и `@types/better-sqlite3` из devDependencies | package.json |
| 🔵✅ | C4 (`req/res: any`) | Типизированные handlers, валидация + защита от NaN | gameRouter.ts |
| 🔵✅ | C5 (alias @shared) | Удалён блок paths из tsconfig.base.json | tsconfig.base.json |

**Финальная верификация (реальные инструменты):**
- **Frontend `tsc --noEmit -p frontend/tsconfig.json` → exit 0, 0 ошибок.** (ранее: 27 строк)
- **Backend `tsc --noEmit -p backend/tsconfig.json` → exit 0, 0 ошибок.**
- **esbuild bundle движка** (`--bundle game-engine.ts`) → exit 0, ~16.7kb, без ошибок. esbuild — тот же движок, что использует Vite; значит сборка frontend разблокирована и типизация чистая.

> Замечание по среде (уточнено после аудита): `npm.ps1`/`npx.ps1` блокируются PowerShell execution policy, но
> `npm.cmd` и `npx.cmd` работают; сетевые сбои npm были вызваны `proxy`/`https-proxy` на мёртвый
> `127.0.0.1:1301` в пользовательском `.npmrc` (см. `docs/AUDIT_REPORT.md` §12.5), а не отсутствием сети.
> Штатные `tsc`, `vue-tsc`, `vite build`, `jest` и `playwright` в этой среде запускаются и проходят.

---

## Итог и приоритеты исправления

| Приоритет | Находки | Статус / эффект |
|-----------|---------|-----------------|
| **P0** 🔴✅ | A1 (`pieces.ts` синтаксис), A2 (импорт `QUERY_TYPE_MAP`) — **ИСПРАВЛЕНО**, сборка frontend разблокирована (см. раздел G) |
| **P1** 🟠🔴✅ | B7 (дубликат полей/геттеров → краш на каждом нажатии клавиши) — **ИСПРАВЛЕНО**; управление с клавиатуры работает |
| **P1** 🟠✅ | B1, D1 — **ИСПРАВЛЕНО**: game-over в движке; мультиплеер привязан к игроку (Map ws→player) |
| **P1** 🟠✅ | B2 — **ИСПРАВЛЕНО**: ghost рисуется на верной строке приземления |
| **P2** 🟠✅ | B5 (Hardcore), D3 (persistence) — **ИСПРАВЛЕНО**: мгновенная смерть в Hardcore; атомарное сохранение |
| **P2** 🟡✅ | B3, B4, B6 — **ИСПРАВЛЕНО**: удалён мёртвый код, комбо сбрасывается на промахе, движковая система частиц убрана |
| **P3** 🔵✅ | C3, C4, C5 — **ИСПРАВЛЕНО**: убранные deps, типизированный роутер с валидацией, удалён alias |
| **P3** 🟡 | C1 (слабая типизация payload), C2 (`handleQuery` не вызывается) — дизайн-вопросы, не блокируют сборку/запуск |
| **P3** 🔵✅ | E1 (`vue-tsc@1.8.27` vs Node v26) — **ИСПРАВЛЕНО**: `vue-tsc` обновлён до 3.3.12, типизация `.vue` снова в `npm run build` |
| **P3** 🟡✅ | E2 (42 уязвимости `npm audit`: 7 moderate / 35 high) — **ИСПРАВЛЕНО**: `npm audit` → 0 vulnerabilities (удалён `ssh-mcp`, обновлены jest/vite/express/tsx, `vite.config.mts`) |

**Итог:** после фикса A1/A2/B7/C3–C5 проект **собирается и типизируется чисто** (frontend + backend, exit 0).
Остались только дизайн-вопросы типа C1/C2 — ни один из них не блокирует сборку или запуск игры (E1 закрыт обновлением `vue-tsc`).

---

## H. Рабочий журнал сессии — исправления frontend (рендер + вращение) 🟠✅

Раздел дописан после запуска dev-сервера и отладки через браузер (DevTools Console). Все находки
подтверждены **реальным запуском** игры, а не только статикой.

### H1. `App.vue` — `showMenu` не возвращался из `setup()` → пустой экран при старте 🔴 [✅ исправлено]

- **Файл:** `frontend/src/App.vue`, блок `return {}` в `setup()`.
- **Причина.** В шаблоне `<template>` используется `v-if="showMenu"`, но `showMenu` (ref из setup) не
  был добавлен в объект возврата → в template он = `undefined` → Vue: «Property "showMenu" was accessed
  during render but is not defined» → рендер пустой. Меню рендерилось, потому что там `showMenu` не читался.
- **Исправление (уточнено аудитом).** Формулировка «`showMenu` добавлен в `return`» **не соответствует
  коду**: в `App.vue` идентификатора `showMenu` нет вообще. Выбор экрана сделан одним состоянием
  `currentView: ref<'menu' | 'game' | 'leaderboard'>` (`App.vue:12`), оно возвращено из `setup()`
  (`App.vue:142-148`) и используется шаблоном (`App.vue:160-161`: `v-if="currentView === 'menu'"`,
  `v-else-if="currentView === 'game'"`). Пустой экран устранён, но именно этим способом.

### H2. `HudView.vue` — строковый `render()` отдавал HTML как текстовый узел → пустой экран 🔴 [✅ исправлено]

- **Файл:** `frontend/src/components/HudView.vue`, метод `render()`.
- **Причина.** Компонент использовал Options-API-стиль с `render()` возвращающим строку HTML. Vue вставляет
  строку как **один текстовый узел** → весь HUD выводится literal-текстом на экран (вместо элементов). Плюс
  сломанный `watch: { gameState() {} }` — смотрел на несуществующее свойство.
- **Исправление.** Заменён строковый `render()` на нормальный `<template>`; watcher переписан через
  `computed(() => gameStore.gameState.nextPieceType)` (предыдущий getter не резолвился).
- **Актуально (блок 3 сингла):** `nextPieceType` в `GameState` больше нет — очередь из трёх фигур,
  поэтому ключ перерисовки HUD теперь `computed(() => \`${nextQueue.join(',')}|${holdType}|${canHold}\`)`
  (`HudView.vue`), watcher с `flush: 'post'`, чтобы canvas-refs уже существовали.

### H3. Вращение не меняло форму — рендер игнорировал индекс поворота 🟠 [✅ исправлено]

- **Файл:** `frontend/src/components/GameBoard.vue` (рисует `currentPiece.shape`) +
  `game-engine.ts` (`rotatePiece`).
- **Причина.** Рендер всегда читал `currentPiece.shape`, а движок при повороте менял только
  `currentRotation.index`. Форма визуально не менялась.
- **Исправление.** В `rotatePiece` после успешного wall-kick'а фишка пересобирается:
  `this.currentPiece = buildPiece(this.currentPiece.type, rotatedShape)`.

### H4. «Кривые» фигуры после поворота — цвета не совпадали с повернутой формой 🟠 [✅ исправлено]

- **Файл:** `frontend/src/shared/domain/pieces.ts` (`buildPiece`) + `game-engine.ts`.
- **Причина.** Массив `colors` строился под `shape[0]`; после поворота форма менялась, а цвета оставались
  привязанными к старым позициям → заполнённые клетки рисовались тёмным фоном (цвет 0) → «ломаная» фигура.
- **Исправление.** Вынесена функция `buildPiece(type, shape)` — собирает согласованные `{shape, colors}`;
  при повороте фишка пересобирается целиком.

### H5. `PIECE_SHAPES` — у T/J/L были ориентации по 3 клетки (не тетромино) 🟠 [✅ исправлено]

- **Файл:** `frontend/src/shared/domain/pieces.ts`, константа `PIECE_SHAPES`.
- **Причина.** У T, J и L одна из четырёх ориентаций содержала всего 3 заполнённые клетки вместо 4 — это
  уже не тетромино, поэтому при повороте к ним фигура рвалась/искажалась. S/Z/I/O были корректны.
- **Исправление.** Все 4 ориентации каждой из 7 фигур приведены к корректному тетромино (ровно 4 клетки),
  являющимся истинными 90°-поворотами друг друга.
- **Важная поправка аудита.** Отметка «исправлено» долго была **ложной для боевого кода**: канонические
  матрицы были починены только в legacy `app.js` (коммит `04be72a`), тогда как Vue-фронтенд получил
  регрессию в `9d43990` — у T и J осталось по 3 клетки, у L — 5-клеточная ориентация. Фактически
  исправлено в `frontend/src/shared/domain/pieces.ts` (канон SRS: I в 4×4, O в 2×2, JLSTZ в 3×3)
  и закреплено тестами `frontend/tests/unit/rotation-geometry.test.ts` (28/28 ориентаций) и
  `frontend/tests/unit/rotation-kicks.test.ts`. См. `docs/AUDIT_REPORT.md` §9 (P0).

### H6. `ReferenceError: PIECE_SHAPES is not defined` — «перестало вращаться» 🔴 [✅ исправлено]

- **Файл:** `frontend/src/shared/engine/game-engine.ts`, импорт из `../domain/pieces`.
- **Причина.** При замене импорта (на `buildPiece`) случайно убрал `PIECE_SHAPES`, хотя `rotatePiece`
  обращается к `PIECE_SHAPES[type][newRotation]`. Каждый поворот падал с ReferenceError, ловимым рендером →
  визуально «вращение перестало работать».
- **Исправление.** Возвращён импорт: `import { PieceFactoryProvider, PIECE_SHAPES, buildPiece } from '../domain/pieces';`

### H7. `app.js` — вращение фигур: несогласованные матрицы и сломанный I-piece rot 3 🟠 [⚠️ исправлено только в legacy `app.js`]

- **Файл:** `app.js`, константа `SHAPES` + метод `GameEngine.rotate()`.
- **Проблемы:**
  1. S, Z, J, L имели матрицы 3×2 или 3×1 в нечётных вращениях вместо 3×3 — ломалось `isValid()` и рендеринг
  2. I piece rotation 3 — блок в колонке 3 вместо колонки 2 (нецентрировано)
  3. Wall kicks — только 5 позиций, недостаточно для диагональных/дальних случаев
- **Исправление:**
  - Все фигуры приведены к единым размерам: I=4×4, O=2×2, T/S/Z/J/L=3×3 для всех 4 вращений
  - I rot 3: блок теперь в колонке 2 (центрирован)
  - Wall kicks расширены до 11 позиций (включая диагональные: `{-1,-1},{1,-1},{-1,1},{1,1}` и дальние: `{-2,0},{2,0}`)
- **Верификация:** Все 4 вращения каждой из 7 фигур являются истинными 90°-поворотами друг друга
- **Поправка аудита.** Всё перечисленное относится к `app.js`, который **не входит в сборку**
  (`frontend/index.html` его не подключает; упоминаний `app.js` нет ни в одном `*.json`, `*.ts`, `*.js`,
  `*.yml`, `*.sh` или `Dockerfile`). Боевой движок лечился отдельно: `game-engine.ts` получил не
  «11 универсальных kick-позиций», а **канонные SRS-таблицы на 8 направленных пар поворотов**
  (`KICKS_JLSTZ`, `KICKS_I`, `KICKS_O`, `kicksFor`) с инверсией знака Y (в движке `+y` направлен вниз).
  11-позиционный список из `docs/ROTATION_SYSTEM_REFERENCE.md` §3 коду не соответствует.

---

## I. Как продолжить в другом чате / окружение 🔧

### Итоговое состояние (на момент записи)
- **Сборка/типы:** frontend + backend `tsc --noEmit` → exit 0, 0 ошибок; esbuild bundle движка → exit 0 (~16.7kb).
- **Игра в браузере:** меню → «ИГРАТЬ» → поле с падающими фишками, HUD (счёт/уровень/линии/комбо),
  превью следующей фигуры, ghost, авто-tick в Arcade, мгновенная смерть в Hardcore. Вращение работает для
  всех фигур (клавиши `↑` / `x` / `z` / `c` / `w` — CW; `q` — CCW). Управление с клавиатуры отлажено через
  реальный запуск.
- **Backend:** REST `/api/score` валидирует ввод (400 на некорректный), persistence атомарная.

### Как проверить после продолжения
```bash
# Типы (frontend; vue-tsc 3.3.12 совместим с TS 5.9.3 — проверяет и .vue, см. E1)
npx.cmd vue-tsc --noEmit -p frontend/tsconfig.json     # expect exit 0, 0 errors
npx.cmd tsc --noEmit -p backend/tsconfig.json          # expect exit 0

# Production-бандл
npm.cmd run build --workspace=frontend                  # vue-tsc --noEmit && vite build → frontend/dist/

# Dev для playtest
npm.cmd run dev --workspace=frontend                   # http://localhost:3001

# Backend — ВАЖНО: npm run start = node dist/index.js, нужен свежий dist!
node <path-to-typescript>/bin/tsc -p backend/tsconfig.json   # пересобрать dist/
npm.cmd run start --workspace=backend                  # перезапустить сервер (порт 3000)
curl -s localhost:3000/api/scores                     # TestPlayer/5000
curl -s -X POST localhost:3000/api/score -H 'Content-Type: application/json' \
     -d '{"playerName":"Test","score":100}'           # {"success":true} + запись в scores.json
```

### Окружение / ловушки (важно при продолжении)
- **E1 — `vue-tsc@1.8.27` vs Node v26:** падал с «Search string not found: "/supportedTSExtensions...". Закрыто:
  `vue-tsc` обновлён до 3.3.12 и работает. `npm run build` во frontend = `vue-tsc --noEmit && vite build`;
  вариант без типизации `.vue` оставлен отдельной целью `build:tsc`.
- **Stale dist:** `npm run start` запускает `node dist/index.js`. После правки backend'а пересоберите `tsc`
  и перезапустите сервер, иначе валидный POST будет отклонён старым кодом.
- **Sandbox EPERM:** esbuild/tsc как subprocess могут падать (`spawn EPERM`, `optimizeSafeRealPathSync`) —
  ограничение песочницы, не ошибка кода. Типизацию проверяйте инпроцессно через API TypeScript; бандл — реальным
  `esbuild`.
- **Отладка через браузер:** открывайте dev-версию (`localhost:3001`), а не файл с диска (file:// блокируется CORS).
  При пустом экране/ошибках вращения — снимайте скриншот вкладки Console; ошибки типа `ReferenceError`/
  «property not defined» сразу указывают на строку.

