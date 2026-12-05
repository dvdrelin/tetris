// Block E E2E: the lobby screen — league tabs, the polled room list, the create-room modal
// (name/targeting/password), and the password gate for a locked room across two browsers.
import { test, expect, type Page } from '@playwright/test'

const BASE = 'http://localhost:3001'

async function openLobby(page: Page, name: string): Promise<void> {
  await page.goto(BASE)
  await page.fill('#player-name', name)
  await page.getByTestId('menu-multiplayer').click()
  await expect(page.getByTestId('lobby-leagues')).toBeVisible()
}

test('the lobby lists rooms, and a locked room admits only the right password', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()

  try {
    // --- Alice creates a locked room from the create modal ---
    await openLobby(pageA, 'Alice')
    await pageA.getByTestId('mp-create').click()
    await expect(pageA.getByTestId('mp-create-modal')).toBeVisible()
    await pageA.getByTestId('mp-create-name').fill('Вечерняя битва')
    await pageA.getByTestId('mp-create-password').fill('4321')
    await pageA.getByTestId('mp-create-confirm').click()
    await expect(pageA.getByTestId('mp-room-code')).toBeVisible()
    await expect(pageA.getByTestId('mp-room-name')).toHaveText('Вечерняя битва')
    const code = (await pageA.getByTestId('mp-room-code').textContent())!.trim()

    // --- Bob's lobby picks the room up through the polled list (3 s cadence) ---
    await openLobby(pageB, 'Bob')
    const card = pageB.getByTestId(`lobby-room-${code}`)
    await expect(card).toBeVisible({ timeout: 10000 })
    await expect(card.getByTestId('lobby-room-name')).toHaveText('Вечерняя битва')
    await expect(card).toContainText('🔒')
    await expect(card.getByTestId('lobby-room-players')).toHaveText('1/2')

    // --- a wrong password is refused with the room_locked error ---
    await card.getByTestId('lobby-room-join').click()
    await pageB.getByTestId('lobby-card-password').fill('9999')
    await pageB.getByTestId('lobby-card-join-password').click()
    await expect(pageB.getByTestId('mp-error')).toContainText('паролем', { timeout: 5000 })

    // --- the right password opens the room ---
    await pageB.getByTestId('lobby-card-password').fill('4321')
    await pageB.getByTestId('lobby-card-join-password').click()
    await expect(pageB.getByTestId('mp-room-code')).toBeVisible({ timeout: 5000 })
    await expect(pageB.getByTestId('mp-room-code')).toHaveText(code)
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('league tabs filter the list and the create modal offers targeting for 4-player leagues', async ({ browser }) => {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  try {
    await openLobby(page, 'Alice')

    // Heads-up is the default tab: its create modal has no targeting row (one opponent — top only).
    await page.getByTestId('mp-create').click()
    await expect(page.getByTestId('mp-create-modal')).toBeVisible()
    await expect(page.getByTestId('mp-create-confirm')).toBeVisible()
    await expect(page.getByTestId('mp-target-top')).toHaveCount(0)
    await page.getByTestId('mp-create-cancel').click()

    // The shortlist tab brings the targeting row (GDD §3.2: top / all / random).
    await page.getByTestId('lobby-tab-shortlist').click()
    await expect(page.getByTestId('lobby-tab-shortlist')).toHaveClass(/active/)
    await page.getByTestId('mp-create').click()
    await expect(page.getByTestId('mp-target-top')).toBeVisible()
    await expect(page.getByTestId('mp-target-all')).toBeVisible()
    await expect(page.getByTestId('mp-target-random')).toBeVisible()
    await page.getByTestId('mp-target-all').click()
    await expect(page.getByTestId('mp-target-all')).toHaveClass(/active/)

    // A non-4-digit password is caught client-side before the wire.
    await page.getByTestId('mp-create-password').fill('12')
    await page.getByTestId('mp-create-confirm').click()
    await expect(page.getByTestId('mp-create-error')).toBeVisible()
    await page.getByTestId('mp-create-cancel').click()

    // An empty list states it plainly (no rooms of this league exist yet).
    await expect(page.getByTestId('lobby-empty')).toBeVisible({ timeout: 10000 })
  } finally {
    await ctx.close()
  }
})