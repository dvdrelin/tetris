// MP block E2 E2E: the 4-player FFA league end to end against the live backend — create a
// shortlist room from its lobby tab, run a 2-seat match (the league's minimum), watch the survival
// clock and ranking appear, and finish it with a surrender that ends as `last_standing`. Plus the
// host's «Старт в любом случае» once the ready-check window lapses (GDD §3.2/§3.3).
import { test, expect, type Page } from '@playwright/test'

const BASE = 'http://localhost:3001'

async function openMenuMp(page: Page, name: string): Promise<void> {
  await page.goto(BASE)
  await page.fill('#player-name', name)
  await page.getByTestId('menu-multiplayer').click()
  await expect(page.getByTestId('mp-code-input')).toBeVisible()
}

/** Open the create modal, pick the «все по всем» targeting (4-player leagues), confirm. */
async function createShortlistRoom(page: Page): Promise<void> {
  await page.getByTestId('lobby-tab-shortlist').click()
  await page.getByTestId('mp-create').click()
  await expect(page.getByTestId('mp-create-modal')).toBeVisible()
  await page.getByTestId('mp-target-all').click()
  await page.getByTestId('mp-create-confirm').click()
}

test('shortlist match runs with a survival clock and a ranking, and ends last-standing', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()

  try {
    // --- create a shortlist room and join a second seat ---
    await openMenuMp(pageA, 'Alice')
    await createShortlistRoom(pageA)
    await expect(pageA.getByTestId('mp-room-code')).toBeVisible()
    const code = (await pageA.getByTestId('mp-room-code').textContent())!.trim()
    expect(code).toMatch(/^[A-Z0-9]{4}$/)

    await openMenuMp(pageB, 'Bob')
    await pageB.getByTestId('mp-code-input').fill(code)
    await pageB.getByTestId('mp-join').click()
    await expect(pageA.getByTestId('mp-players')).toContainText('Bob')

    // --- both ready: the FFA starts at the league's minimum of two ---
    await pageA.getByTestId('mp-ready').click()
    await pageB.getByTestId('mp-ready').click()
    await expect(pageA.getByTestId('mp-game')).toBeVisible({ timeout: 6000 })
    await expect(pageB.getByTestId('mp-game')).toBeVisible({ timeout: 6000 })

    // --- the survival clock (shortlist = 300 s) and the always-visible ranking ---
    const timer = pageA.getByTestId('mp-timer')
    await expect(timer).toBeVisible()
    await expect(timer).toHaveText(/^\d{1,2}:\d{2}$/)
    const standings = pageA.getByTestId('mp-standings')
    await expect(standings).toBeVisible()
    await expect(standings).toContainText('Alice')
    await expect(standings).toContainText('Bob')

    // --- Alice concedes: in an FFA that takes her seat out, and with two seats it ends the match ---
    pageA.on('dialog', (d) => d.accept())
    await pageA.getByTestId('mp-surrender').click()
    await expect(pageA.getByTestId('mp-over')).toBeVisible({ timeout: 5000 })
    await expect(pageB.getByTestId('mp-over')).toBeVisible({ timeout: 5000 })
    // The verdict is told from each seat's side: the out seat lost the last-standing race, the
    // remaining seat won it.
    await expect(pageA.getByTestId('mp-over-reason')).toHaveText('Матч окончен: вы выбыли, победил последний выживший')
    await expect(pageB.getByTestId('mp-over-reason')).toHaveText('Вы последний выживший — победа!')
    // Bob is the winner in both result panels.
    await expect(pageA.getByTestId('mp-over')).toContainText('Bob')
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('a full lobby that will not ready up unlocks the host\'s force start', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()

  try {
    // --- create a heads-up room and fill it; nobody readies up ---
    await openMenuMp(pageA, 'Alice')
    await pageA.getByTestId('mp-create').click()
    await expect(pageA.getByTestId('mp-create-modal')).toBeVisible()
    await pageA.getByTestId('mp-create-confirm').click()
    await expect(pageA.getByTestId('mp-room-code')).toBeVisible()
    const code = (await pageA.getByTestId('mp-room-code').textContent())!.trim()

    await openMenuMp(pageB, 'Bob')
    await pageB.getByTestId('mp-code-input').fill(code)
    await pageB.getByTestId('mp-join').click()
    await expect(pageA.getByTestId('mp-players')).toContainText('Bob')

    // --- the room is full and stuck: after the (shortened) window the host may start anyway ---
    const forceA = pageA.getByTestId('mp-force-start')
    await expect(forceA).toBeVisible({ timeout: 6000 })
    // The guest never gets the button — only the host can force the start.
    await expect(pageB.getByTestId('mp-force-start')).toHaveCount(0)

    // --- the host clicks it: the match begins even though nobody pressed «Готов» ---
    await forceA.click()
    await expect(pageA.getByTestId('mp-game')).toBeVisible({ timeout: 6000 })
    await expect(pageB.getByTestId('mp-game')).toBeVisible({ timeout: 6000 })
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})