// MP block E4 E2E: spectator mode end to end against the live backend — a third client watches a
// running match through the lobby's «👁 Наблюдать» button: every seat's board, the leaderboard and
// the read-only chat, no way to influence the game, and the final verdict when it lands
// (design.game/04_SPECTATOR_MODE.md).
import { test, expect, type Page } from '@playwright/test'

const BASE = 'http://localhost:3001'

async function openMenuMp(page: Page, name: string): Promise<void> {
  await page.goto(BASE)
  await page.fill('#player-name', name)
  await page.getByTestId('menu-multiplayer').click()
  await expect(page.getByTestId('mp-code-input')).toBeVisible()
}

test('a spectator watches a running match read-only and sees the verdict', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const ctxC = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()
  const pageC = await ctxC.newPage()

  try {
    // --- Alice creates a heads-up room, Bob joins, both ready ---
    await openMenuMp(pageA, 'Alice')
    await pageA.getByTestId('mp-create').click()
    await expect(pageA.getByTestId('mp-create-modal')).toBeVisible()
    await pageA.getByTestId('mp-create-confirm').click()
    await expect(pageA.getByTestId('mp-room-code')).toBeVisible()
    const code = (await pageA.getByTestId('mp-room-code').textContent())!.trim()
    expect(code).toMatch(/^[A-Z0-9]{4}$/)

    await openMenuMp(pageB, 'Bob')
    await pageB.getByTestId('mp-code-input').fill(code)
    await pageB.getByTestId('mp-join').click()
    await expect(pageA.getByTestId('mp-players')).toContainText('Bob')

    await pageA.getByTestId('mp-ready').click()
    await pageB.getByTestId('mp-ready').click()
    await expect(pageA.getByTestId('mp-game')).toBeVisible({ timeout: 8000 })

    // --- Carol watches through the lobby card's «👁 Наблюдать» button ---
    await openMenuMp(pageC, 'Carol')
    const card = pageC.getByTestId(`lobby-room-${code}`)
    await expect(card).toBeVisible({ timeout: 10000 })
    await card.getByTestId('lobby-room-spectate').click()

    // The spectator screen shows every seat and the running clock — but no gameplay controls.
    await expect(pageC.getByTestId('spectate-view')).toBeVisible({ timeout: 8000 })
    await expect(pageC.getByTestId('spec-standings')).toContainText('Alice')
    await expect(pageC.getByTestId('spec-standings')).toContainText('Bob')
    await expect(pageC.getByTestId('spec-timer')).toBeVisible()
    await expect(pageC.getByTestId('spec-chat')).toBeVisible()
    // A spectator is not a player: no versus screen and no surrender button anywhere.
    await expect(pageC.getByTestId('mp-game')).toHaveCount(0)
    await expect(pageC.getByTestId('mp-surrender')).toHaveCount(0)

    // --- Bob concedes: the spectator sees the verdict too ---
    pageB.on('dialog', (d) => d.accept())
    await pageB.getByTestId('mp-surrender').click()
    await expect(pageC.getByTestId('spec-over')).toBeVisible({ timeout: 8000 })
    await expect(pageC.getByTestId('spec-over-reason')).toContainText('сдался')

    // --- and the spectator can leave back to the lobby ---
    await pageC.getByTestId('spec-over-leave').click()
    await expect(pageC.getByTestId('mp-code-input')).toBeVisible({ timeout: 8000 })
  } finally {
    await ctxA.close()
    await ctxB.close()
    await ctxC.close()
  }
})