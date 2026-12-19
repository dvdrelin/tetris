import { GEM_OF_COLOR_INDEX, GemColor } from '@neon-tetris/shared/domain/gem-match'

/**
 * DnD art pack (design.game/09 §1, POC): tile images from `frontend/public/assets/board/dnd/`
 * served by Vite at `/assets/board/dnd/`. The renderer calls `drawDndTile` per cell instead of
 * `fillRect`; until an image is decoded the caller falls back to the classic neon style, so a
 * slow asset load never blanks the board.
 *
 * Color index -> gem color is the SAME table the gem-match rule uses (shared gem-match.ts),
 * so art and rules can never disagree about which piece paints which gem.
 */

const TILE_FILES: Record<GemColor, string> = {
  blue: '/assets/board/dnd/tile_blue_24.png',
  green: '/assets/board/dnd/tile_green_24.png',
  red: '/assets/board/dnd/tile_red_24.png',
  purple: '/assets/board/dnd/tile_purple_24.png',
}

// Lazy singleton: images are created once per page load; `ready` flips when ALL four decode.
// A failed load (onerror) simply never completes the count — the classic style stays.
const images: Partial<Record<GemColor, HTMLImageElement>> = {}
let ready = false
let requested = false
let decodedCount = 0

export function ensureDndTilesLoaded(): void {
  if (requested || typeof Image === 'undefined') return
  requested = true
  const colors = Object.keys(TILE_FILES) as GemColor[]
  for (const color of colors) {
    const img = new Image()
    img.onload = () => {
      decodedCount++
      if (decodedCount === colors.length) ready = true
    }
    img.src = TILE_FILES[color]
    images[color] = img
  }
}

/** true only when every tile image exists and has decoded; the renderer may rely on drawImage. */
export function isDndTilesReady(): boolean {
  return ready
}

/**
 * Draw one cell tile. Returns false when the pack is not ready yet (or the color index has no
 * gem mapping) so the caller keeps the classic fillRect style for that frame.
 */
export function drawDndTile(
  ctx: CanvasRenderingContext2D,
  colorIndex: number,
  x: number,
  y: number,
  size: number,
): boolean {
  if (!ready) return false
  const gem = GEM_OF_COLOR_INDEX[colorIndex]
  if (!gem) return false
  const img = images[gem]
  if (!img || !img.complete || img.naturalWidth === 0) return false
  ctx.drawImage(img, x, y, size, size)
  return true
}

// Full tetromino sprites (rot 0, cropped to outline, doc 09 §1) for HUD previews and ghost.
const PIECE_FILES: Record<string, string> = {
  I: '/assets/board/dnd/piece_I.png',
  O: '/assets/board/dnd/piece_O.png',
  T: '/assets/board/dnd/piece_T.png',
  S: '/assets/board/dnd/piece_S.png',
  Z: '/assets/board/dnd/piece_Z.png',
  J: '/assets/board/dnd/piece_J.png',
  L: '/assets/board/dnd/piece_L.png',
}

const pieceImages: Record<string, HTMLImageElement> = {}

function ensurePieceSprite(type: string): HTMLImageElement | null {
  if (typeof Image === 'undefined') return null
  const file = PIECE_FILES[type]
  if (!file) return null
  let img = pieceImages[type]
  if (!img) {
    img = new Image()
    img.src = file
    pieceImages[type] = img
  }
  if (!img.complete || img.naturalWidth === 0) return null
  return img
}

/**
 * Draw a whole tetromino sprite scaled to fit the box (aspect preserved, centered). Returns
 * false while the sprite is not decoded so the caller keeps the classic preview.
 */
export function drawPieceSprite(
  ctx: CanvasRenderingContext2D,
  type: string,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  const img = ensurePieceSprite(type)
  if (!img) return false
  const scale = Math.min(w / img.naturalWidth, h / img.naturalHeight)
  const dw = img.naturalWidth * scale
  const dh = img.naturalHeight * scale
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh)
  return true
}