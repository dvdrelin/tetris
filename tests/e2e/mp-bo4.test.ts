// MP block E3 E2E: the bo4 round series end to end against the live backend — create a BO4 room
// from its lobby tab, run a 2-seat series (the league's minimum), watch round 1 open with the round
// counter and the 90 s clock, then have one seat concede: the round ends, the automatic break counts
// down («Next round in...»), and the next round starts on a fresh seed with no re-Ready (GDD §3.1).
import { test, expect, type Page } from '@playwright/test'

const BASE = 'http://localhost:3001'

async function openMenuMp(page: Page, name: string): Promise<void> {
  await page.goto(BASE)
  await page.fill('#player-name', name)
  await page.getByTestId('menu-multiplayer').click()
  await expect(page.getByTestId('mp-code-input')).toBeVisible()
}

/** Open the create modal on the BO4 tab and confirm (default targeting is fine for the series). */
async function createBo4Room(page: Page): Promise<void> {
  await page.getByTestId('lobby-tab-bo4').click()
  await page.getByTestId('mp-create').click()
  await expect(page.getByTestId('mp-create-modal')).toBeVisible()
  await page.getByTestId('mp-create-confirm').click()
}

test('bo4 series: a conceded round ends, the break counts down, the next round starts', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()

  try {
    // --- create a bo4 room and join a second seat ---
    await openMenuMp(pageA, 'Alice')
    await createBo4Room(pageA)
    await expect(pageA.getByTestId('mp-room-code')).toBeVisible()
    const code = (await pageA.getByTestId('mp-room-code').textContent())!.trim()
    expect(code).toMatch(/^[A-Z0-9]{4}$/)

    await openMenuMp(pageB, 'Bob')
    await pageB.getByTestId('mp-code-input').fill(code)
    await pageB.getByTestId('mp-join').click()
    await expect(pageA.getByTestId('mp-players')).toContainText('Bob')

    // --- both ready: the series opens round 1 ---
    await pageA.getByTestId('mp-ready').click()
    await pageB.getByTestId('mp-ready').click()
    await expect(pageA.getByTestId('mp-game')).toBeVisible({ timeout: 8000 })
    await expect(pageB.getByTestId('mp-game')).toBeVisible({ timeout: 8000 })

    // --- round 1: the counter, the round clock and the series scoreboard are on screen ---
    await expect(pageA.getByTestId('mp-round')).toHaveText('Раунд 1 из 5')
    await expect(pageA.getByTestId('mp-timer')).toBeVisible()
    await expect(pageA.getByTestId('mp-timer')).toHaveText(/^\d{1,2}:\d{2}$/)
    await expect(pageA.getByTestId('mp-series')).toContainText('до 3 побед')

    // --- Alice concedes round 1: Bob takes the round and the break counts down on both seats ---
    pageA.on('dialog', (d) => d.accept())
    await pageA.getByTestId('mp-surrender').click()
    await expect(pageA.getByTestId('mp-break')).toBeVisible({ timeout: 5000 })
    await expect(pageB.getByTestId('mp-break')).toBeVisible({ timeout: 5000 })
    await expect(pageA.getByTestId('mp-break-countdown')).toBeVisible()
    // The round winner is announced from each seat's side.
    await expect(pageA.getByTestId('mp-break-result')).toContainText('Bob')

    // --- the break is automatic: round 2 opens on a fresh seed, no re-Ready ---
    await expect(pageA.getByTestId('mp-round')).toHaveText('Раунд 2 из 5', { timeout: 20000 })
    await expect(pageB.getByTestId('mp-round')).toHaveText('Раунд 2 из 5', { timeout: 20000 })
    await expect(pageA.getByTestId('mp-break')).toHaveCount(0)
    await expect(pageB.getByTestId('mp-break')).toHaveCount(0)
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})