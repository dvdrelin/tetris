import { Cell } from './types';

/**
 * Gem Match (design.game/09_DND_ART_AND_GEM_RULES.md §4) — POC реализация правила.
 *
 * Клетка поля хранит цвет фигуры (PIECE_COLOR_INDEX, 1..7); gem-цвет выводится из него
 * детерминированно: 4 цвета на 7 тетрамино (док 09 §1). Схема поля (Cell) не меняется —
 * правило работает поверх существующего снапшота, поэтому реплей и сервер не затрагиваются.
 *
 * Числа (§4.5 дока) — предложение, не баланс: финальные значения уедут в 02_GAME_CONFIG.json.
 */

export type GemColor = 'blue' | 'green' | 'red' | 'purple';

// Минимальная длина дорожки. Док 09 §4.1 говорит «три и более», но владелец POC поднял порог
// до 4 и добавил cross-piece требование (см. findGemMatches); число живёт здесь, баланс уедет
// в 02_GAME_CONFIG.json.
export const GEM_MATCH_MIN_RUN = 4;

// Ключ клетки для множеств координат.
export function cellKey(x: number, y: number): string {
  return `${x},${y}`;
}

// Индекс цвета клетки -> gem-цвет. Таблица дока 09 §1: I/J — синий сапфир, O/S — зелёный
// изумруд, Z/L — красный рубин, T — фиолетовый аметист.
export const GEM_OF_COLOR_INDEX: Record<number, GemColor> = {
  1: 'blue',   // I
  2: 'green',  // O
  3: 'purple', // T
  4: 'green',  // S
  5: 'red',    // Z
  6: 'blue',   // J
  7: 'red',    // L
};

// Одна непрерывная дорожка из 3+ клеток одного gem-цвета (док 09 §4.1). `row` — ряд средней
// gem-клетки дорожки: взрывается весь этот ряд (§4.3). Для чётных дорожек середина берётся как
// floor((len-1)/2) — нижняя из двух средних клеток (правило зафиксировано здесь, чтобы тесты и
// будущий баланс опирались на один текст).
export interface GemMatch {
  color: GemColor;
  row: number;
  cells: { x: number; y: number }[];
}

// Четыре направления дока 09 §4.1: горизонталь, вертикаль и обе диагонали («крест на крест»).
const DIRECTIONS: { dx: number; dy: number }[] = [
  { dx: 1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: 1, dy: -1 },
  { dx: 1, dy: 1 },
];

function gemAt(cells: Cell[][], x: number, y: number): GemColor | null {
  if (y < 0 || y >= cells.length) return null;
  const row = cells[y];
  if (x < 0 || x >= row.length) return null;
  const value = row[x].value;
  // В подсчёте участвуют только зафиксированные клетки с цветом (док 09 §4.1): падающая фигура
  // на поле не лежит, пустая клетка (value 0) цвета не имеет.
  if (value <= 0) return null;
  return GEM_OF_COLOR_INDEX[value] ?? null;
}

/**
 * Скан зафиксированного поля на максимальные дорожки 3+ одинаковых gem во всех четырёх
 * направлениях. Дорожка считается только со своей стартовой клетки (предыдущая клетка в
 * направлении дорожки имеет другой цвет), поэтому дорожка из 4 клеток даёт одно совпадение, а
 * не два по три. Пересечения разных дорожек допустимы: каждое считается отдельно (§4.3 —
 * взрываются все затронутые ряды).
 *
 * `minRun` — порог длины дорожки (по умолчанию GEM_MATCH_MIN_RUN). `excludeSelf` — набор ключей
 * клеток только что поставленной фигуры: совпадение, целиком состоящее из этих клеток, НЕ
 * засчитывается (cross-piece требование владельца). Это убирает само-взрывы, когда геометрия
 * одной фигуры (I=4, T/J/L=3) сама по себе даёт дорожку; бонус остаётся за выравниванием
 * между разными фигурами.
 */
export function findGemMatches(
  cells: Cell[][],
  minRun: number = GEM_MATCH_MIN_RUN,
  excludeSelf?: Set<string>,
): GemMatch[] {
  const matches: GemMatch[] = [];
  const height = cells.length;
  if (height === 0) return matches;
  const width = cells[0].length;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = gemAt(cells, x, y);
      if (color === null) continue;
      for (const { dx, dy } of DIRECTIONS) {
        // Не стартовая клетка дорожки — предыдущая в направлении того же цвета: пропуск.
        if (gemAt(cells, x - dx, y - dy) === color) continue;
        // Идём вперёд, пока цвет тот же.
        const run: { x: number; y: number }[] = [{ x, y }];
        let cx = x + dx;
        let cy = y + dy;
        while (gemAt(cells, cx, cy) === color) {
          run.push({ x: cx, y: cy });
          cx += dx;
          cy += dy;
        }
        if (run.length < minRun) continue;
        // Cross-piece: совпадение из одних клеток поставленной фигуры не считается.
        if (excludeSelf && run.every((c) => excludeSelf.has(cellKey(c.x, c.y)))) continue;
        const middle = run[Math.floor((run.length - 1) / 2)];
        matches.push({ color, row: middle.y, cells: run });
      }
    }
  }
  return matches;
}

/**
 * Одна волна каскада: все совпадения на текущем поле и дедуплицированный отсортированный
 * список рядов на взрыв (§4.3 — «если совпадений несколько одновременно — взрываются все
 * затронутые ряды»; ряд с несколькими совпадениями взрывается один раз).
 */
export interface GemWave {
  matches: GemMatch[];
  rows: number[];
}

/** null — совпадений нет (каскад окончен). */
export function planGemWave(
  cells: Cell[][],
  minRun: number = GEM_MATCH_MIN_RUN,
  excludeSelf?: Set<string>,
): GemWave | null {
  const matches = findGemMatches(cells, minRun, excludeSelf);
  if (matches.length === 0) return null;
  const rows = [...new Set(matches.map((m) => m.row))].sort((a, b) => a - b);
  return { matches, rows };
}

// Числа — предложение дока 09 §4.5 (не сбалансированы): +50 счёта за совпадение, умножается на
// номер волны каскада (первая волна ×1, вторая ×2 и т.д.). Финальные значения — в
// 02_GAME_CONFIG.json (раздел gem_match появится там при внещении правила в движок).
export const GEM_MATCH_SCORE_PER_MATCH = 50;

export function gemWaveScore(wave: GemWave, waveIndex: number): number {
  const safeWave = Number.isFinite(waveIndex) && waveIndex >= 1 ? Math.floor(waveIndex) : 1;
  return GEM_MATCH_SCORE_PER_MATCH * wave.matches.length * safeWave;
}
