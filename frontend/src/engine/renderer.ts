import { ensureDndTilesLoaded, isDndTilesReady, drawDndTile } from './dnd-tiles'
import { GameStateDTO, CELL_COLORS } from '../stores/gameStore'
import { GameOverReason } from '@neon-tetris/shared/domain/types'

const CELL_SIZE = 24

export interface RenderState {
  board: number[][]
  currentPiece: { type: string; shape: number[][]; colors: number[][] } | null
  currentPos: { x: number; y: number } | null
  ghostY: number
  isPaused: boolean
  isGameOver: boolean
  score: number
  // Cause of the game over, transported from the engine. Without it a Hardcore death looks like an
  // Arcade one: the player sees "GAME OVER" on a nearly empty board and no way to learn why.
  overReason: GameOverReason | null
  // DnD art POC (design.game/09 §1): draw cells from the tile pack (drawImage) instead of the
  // classic neon fillRect. false = classic style; the toggle lives in the game store.
  dndTiles: boolean
}

// Russian, two short lines each. HARD limit: the board canvas is boardWidth × 24 = 240 px, and
// 11px monospace is ~6.6 px per char → lines stay under ~34 chars (a 41-char line visibly
// overflowed the canvas in the prod screenshot check). Every cause also states the Arcade rule.
export const GAME_OVER_TEXT: Record<GameOverReason, { title: string; lines: string[] }> = {
  [GameOverReason.BlockOut]: {
    title: 'НЕТ МЕСТА ДЛЯ ФИГУРЫ',
    lines: ['Стопка дошла до строки спавна.', 'В обоих режимах — обычная смерть.'],
  },
  [GameOverReason.HardcoreWallCrash]: {
    title: 'СТОЛКНОВЕНИЕ СО СТОПКОЙ',
    lines: ['Хардкор: ход в фигуру убивает.', 'В стену — можно: как в аркаде.'],
  },
  [GameOverReason.HardcoreRotationStuck]: {
    title: 'ПОВОРОТ НЕКУДА ВЫПОЛНИТЬ',
    lines: ['Хардкор: поворот без места', 'убивает; в аркаде — лишь отмена.'],
  },
}

export function render(ctx: CanvasRenderingContext2D, state: RenderState, width: number, height: number): void {
  const board = state.board
  const currentPiece = state.currentPiece
  const currentPos = state.currentPos
  const ghostY = state.ghostY
  const useDndTiles = state.dndTiles && isDndTilesReady()
  if (state.dndTiles) ensureDndTilesLoaded()

  // Clear
  // DnD relic-iron backdrop vs classic deep space (same toggle as the tiles).
  if (useDndTiles) {
    const grad = ctx.createLinearGradient(0, 0, 0, height)
    grad.addColorStop(0, '#16111b')
    grad.addColorStop(1, '#0d0a10')
    ctx.fillStyle = grad
  } else {
    ctx.fillStyle = '#0a0a1a'
  }
  ctx.fillRect(0, 0, width, height)

  // Grid
  ctx.strokeStyle = useDndTiles ? 'rgba(255, 215, 0, 0.08)' : 'rgba(255, 255, 255, 0.05)'
  ctx.lineWidth = 1
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 10; x++) {
      ctx.strokeRect(x * CELL_SIZE, y * CELL_SIZE, CELL_SIZE - 1, CELL_SIZE - 1)
    }
  }

  // Placed cells
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 10; x++) {
      const val = board[y]?.[x]
      if (val) {
        if (useDndTiles && drawDndTile(ctx, val, x * CELL_SIZE, y * CELL_SIZE, CELL_SIZE)) {
          continue
        }
        const style = getCellStyle(val)
        ctx.fillStyle = style.backgroundColor
        ctx.shadowColor = style.boxShadow
        ctx.shadowBlur = 5
        ctx.fillRect(x * CELL_SIZE + 1, y * CELL_SIZE + 1, CELL_SIZE - 2, CELL_SIZE - 2)
        ctx.shadowBlur = 0
        ctx.fillStyle = 'rgba(255, 255, 255, 0.2)'
        ctx.fillRect(x * CELL_SIZE + 2, y * CELL_SIZE + 2, CELL_SIZE - 4, (CELL_SIZE - 4) / 2)
      }
    }
  }

  // Ghost piece
  if (currentPiece && ghostY >= 0) {
    ctx.globalAlpha = 0.3
    for (let r = 0; r < currentPiece.shape.length; r++) {
      for (let c = 0; c < currentPiece.shape[r].length; c++) {
        if (currentPiece.shape[r][c]) {
          const x = (currentPos!.x + c) * CELL_SIZE
          const y = (ghostY + r) * CELL_SIZE
          // DnD: ghost cells are tiles at low alpha (respects rotation); classic: neon outline.
          if (useDndTiles && drawDndTile(ctx, currentPiece.colors[r][c], x, y, CELL_SIZE)) continue
          const color = getCellStyle(currentPiece.colors[r][c])
          ctx.strokeStyle = color.backgroundColor
          ctx.lineWidth = 2
          ctx.strokeRect(x + 1, y + 1, CELL_SIZE - 2, CELL_SIZE - 2)
        }
      }
    }
    ctx.globalAlpha = 1
  }

  // Current piece
  if (currentPiece) {
    for (let r = 0; r < currentPiece.shape.length; r++) {
      for (let c = 0; c < currentPiece.shape[r].length; c++) {
        if (currentPiece.shape[r][c]) {
          const x = (currentPos!.x + c) * CELL_SIZE
          const y = (currentPos!.y + r) * CELL_SIZE
          const cellColor = currentPiece.colors[r][c]
          const cellStyle = getCellStyle(cellColor)

          if (useDndTiles && drawDndTile(ctx, cellColor, x, y, CELL_SIZE)) {
            continue
          }

          ctx.fillStyle = cellStyle.backgroundColor
          ctx.shadowColor = cellStyle.boxShadow
          ctx.shadowBlur = 8
          ctx.fillRect(x + 1, y + 1, CELL_SIZE - 2, CELL_SIZE - 2)
          ctx.shadowBlur = 0

          ctx.fillStyle = 'rgba(255, 255, 255, 0.3)'
          ctx.fillRect(x + 2, y + 2, CELL_SIZE - 4, (CELL_SIZE - 4) / 2)

          ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)'
          ctx.lineWidth = 1
          ctx.strokeRect(x + 1, y + 1, CELL_SIZE - 2, CELL_SIZE - 2)
        }
      }
    }
  }

  // Pause overlay
  if (state.isPaused) {
    ctx.fillStyle = 'rgba(10, 10, 26, 0.8)'
    ctx.fillRect(0, 0, width, height)
    ctx.fillStyle = '#00f5ff'
    ctx.font = 'bold 36px monospace'
    ctx.textAlign = 'center'
    ctx.fillText('ПАУЗА', width / 2, height / 2)
    ctx.font = '16px monospace'
    ctx.fillStyle = '#888'
    ctx.fillText('Нажмите P для продолжения', width / 2, height / 2 + 40)
  }

  // Game over overlay
  if (state.isGameOver) {
    ctx.fillStyle = 'rgba(10, 10, 26, 0.9)'
    ctx.fillRect(0, 0, width, height)
    ctx.textAlign = 'center'

    const text = state.overReason ? GAME_OVER_TEXT[state.overReason] : undefined
    // With a known cause the block grows upward: title, score, cause, explanation, restart hint.
    const cy = height / 2 + (text ? 28 : 0)

    ctx.fillStyle = '#ff00ff'
    ctx.font = 'bold 32px monospace'
    ctx.fillText('GAME OVER', width / 2, cy - 20)
    ctx.fillStyle = '#00f5ff'
    ctx.font = '20px monospace'
    ctx.fillText(`Счёт: ${state.score}`, width / 2, cy + 20)

    if (text) {
      ctx.fillStyle = '#ff6b85'
      ctx.font = 'bold 13px monospace'
      ctx.fillText(text.title, width / 2, cy + 48)
      ctx.fillStyle = '#9a9ab0'
      ctx.font = '11px monospace'
      text.lines.forEach((line, i) => ctx.fillText(line, width / 2, cy + 66 + i * 15))
    }

    ctx.fillStyle = '#888'
    ctx.font = '16px monospace'
    ctx.fillText('Нажмите ENTER для рестарта', width / 2, cy + (text ? 66 + text.lines.length * 15 + 10 : 50))
  }
}

function getCellStyle(value: number): { backgroundColor: string; boxShadow: string; borderColor: string; color: string } {
  return CELL_COLORS[value] || CELL_COLORS[0]
}
