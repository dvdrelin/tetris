// Block F E2E: the full matchmaking loop across two real browsers — both queue for heads_up,
// the server's scan forms the pair (the pre-match popup with the player cards, §4.2), both
// confirm, and the server seats everyone into a fresh room (auto-ready) so the aligned match
// starts for both. The backend runs with the default MP_QUEUE_SCAN_MS (2 s) and matchConfirmSec
// (10 s); the room keeps its E2E 6 s start delay.
import { test, expect, type Page } from '@playwright/test'

const BASE = 'http://localhost:3001'

async function openLobby(page: Page, name: string): Promise<void> {
  await page.goto(BASE)
  await page.fill('#player-name', name)
  await page.getByTestId('menu-multiplayer').click()
  await expect(page.getByTestId('lobby-leagues')).toBeVisible()
}

test('heads_up matchmaking: queue → match_found → confirm → the match starts for both', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()

  try {
    await openLobby(pageA, 'Alice')
    await openLobby(pageB, 'Bob')

    // --- both press «Найти матч» on the heads-up tab (the default one) ---
    await pageA.getByTestId('lobby-quick-match').click()
    await expect(pageA.getByTestId('queue-status')).toBeVisible()
    await pageB.getByTestId('lobby-quick-match').click()
    await expect(pageB.getByTestId('queue-status')).toBeVisible()

    // --- the scan forms the pair: the popup on both, cards oldest-first (Alice queued first) ---
    await expect(pageA.getByTestId('match-found')).toBeVisible({ timeout: 10000 })
    await expect(pageB.getByTestId('match-found')).toBeVisible({ timeout: 10000 })
    await expect(pageA.getByTestId('match-player-0')).toContainText('Alice')
    await expect(pageA.getByTestId('match-player-1')).toContainText('Bob')
    await expect(pageB.getByTestId('match-player-0')).toContainText('Alice')
    await expect(pageB.getByTestId('match-player-1')).toContainText('Bob')
    // Fresh contexts are fresh profiles: both start at the approved MMR 1000 (§3.2).
    await expect(pageA.getByTestId('match-player-mmr').first()).toContainText('1000 MMR')

    // --- both confirm: the server seats everyone (auto-ready) and the match starts ---
    await pageA.getByTestId('match-confirm').click()
    await pageB.getByTestId('match-confirm').click()

    await expect(pageA.getByTestId('mp-game')).toBeVisible({ timeout: 10000 })
    await expect(pageB.getByTestId('mp-game')).toBeVisible({ timeout: 10000 })
    // The E2E backend aligns the start at +6 s (MP_START_DELAY_MS=6000).
    await expect(pageA.getByTestId('mp-countdown')).toBeVisible({ timeout: 3000 })
    // The first in the queue is the host — the versus screen names its own seat.
    await expect(pageA.getByTestId('mp-own-label')).toContainText('Alice')
    await expect(pageB.getByTestId('mp-own-label')).toContainText('Bob')
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('cancelling the search returns the lobby to the quick-match button', async ({ browser }) => {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  try {
    await openLobby(page, 'Alice')
    await page.getByTestId('lobby-quick-match').click()
    await expect(page.getByTestId('queue-status')).toBeVisible()
    await page.getByTestId('queue-cancel').click()
    // Out of the queue: the button is back, the status strip is gone.
    await expect(page.getByTestId('lobby-quick-match')).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('queue-status')).toBeHidden()
  } finally {
    await ctx.close()
  }
})