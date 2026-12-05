// MP block C E2E: two real browsers (two contexts) play the room flow against the live
// backend: create → join by code → chat both ways → both ready → the versus view starts
// aligned → surrender → results in both clients → back to the lobby with the results panel.
import { test, expect, type Page } from '@playwright/test'

const BASE = 'http://localhost:3001'

async function openMenuMp(page: Page, name: string): Promise<void> {
  await page.goto(BASE)
  await page.fill('#player-name', name)
  await page.getByTestId('menu-multiplayer').click()
  // Block E: the multiplayer button lands on the lobby screen (room list + create + join by code).
  await expect(page.getByTestId('mp-code-input')).toBeVisible()
}

/** The create-room modal (block E): open it and confirm with the default (empty) options. */
async function createRoomViaModal(page: Page): Promise<void> {
  await page.getByTestId('mp-create').click()
  await expect(page.getByTestId('mp-create-modal')).toBeVisible()
  await page.getByTestId('mp-create-confirm').click()
}

test('room lifecycle across two browsers', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()

  try {
    // --- create and join ---
    await openMenuMp(pageA, 'Alice')
    await createRoomViaModal(pageA)
    await expect(pageA.getByTestId('mp-room-code')).toBeVisible()
    const code = (await pageA.getByTestId('mp-room-code').textContent())!.trim()
    expect(code).toMatch(/^[A-Z0-9]{4}$/)

    await openMenuMp(pageB, 'Bob')
    await pageB.getByTestId('mp-code-input').fill(code.toLowerCase())
    await pageB.getByTestId('mp-join').click()

    await expect(pageA.getByTestId('mp-players')).toContainText('Bob')
    await expect(pageB.getByTestId('mp-players')).toContainText('Alice')
    await expect(pageB.getByTestId('mp-room-code')).toHaveText(code)

    // --- chat both ways (the E2E backend runs with MP_CHAT_COOLDOWN_MS=200) ---
    await pageA.getByTestId('mp-chat-input').fill('привет, бойся')
    await pageA.getByTestId('mp-chat-input').press('Enter')
    await expect(pageB.getByTestId('mp-chat')).toContainText('привет, бойся')
    await pageB.waitForTimeout(300)
    await pageB.getByTestId('mp-chat-input').fill('сам бойся')
    await pageB.getByTestId('mp-chat-input').press('Enter')
    await expect(pageA.getByTestId('mp-chat')).toContainText('сам бойся')

    // --- ready up: the match starts for both when everyone is ready ---
    await pageA.getByTestId('mp-ready').click()
    await pageB.getByTestId('mp-ready').click()

    await expect(pageA.getByTestId('mp-game')).toBeVisible({ timeout: 5000 })
    await expect(pageB.getByTestId('mp-game')).toBeVisible({ timeout: 5000 })
    // Both start on the same aligned countdown (E2E backend: MP_START_DELAY_MS = 6 s).
    await expect(pageA.getByTestId('mp-countdown')).toBeVisible({ timeout: 2000 })
    // When the countdown disappears, the seeded engines are running on both clients.
    await expect(pageA.getByTestId('mp-countdown')).toBeHidden({ timeout: 8000 })

    // --- whose glass is whose: two boards side by side must say it out loud (an idle pair with a
    //     shared bag produces two identical stacks, which reads as "my moves are being mirrored") ---
    await expect(pageA.getByTestId('mp-own-label')).toContainText('Alice')
    await expect(pageA.locator('.op-name')).toContainText('Соперник · Bob')

    // --- fast phrase: one tap lands as a toast on the opponent (never on the sender) ---
    await pageA.getByTestId('mp-quick').getByRole('button', { name: 'GG' }).click()
    await expect(pageB.getByTestId('mp-phrase-toast')).toContainText('GG', { timeout: 4000 })
    await expect(pageA.getByTestId('mp-phrase-toast')).toBeHidden()

    // --- Alice surrenders; both screens get the verdict ---
    pageA.on('dialog', (d) => d.accept())
    await pageA.getByTestId('mp-surrender').click()
    await expect(pageA.getByTestId('mp-over')).toBeVisible({ timeout: 4000 })
    await expect(pageB.getByTestId('mp-over')).toBeVisible({ timeout: 4000 })
    await expect(pageA.getByTestId('mp-over')).toContainText('Bob')
    // The same event, told in two voices: whoever pressed the button hears "you surrendered",
    // the other seat hears exactly what happened (not a vague "сдался или вне игры").
    await expect(pageA.getByTestId('mp-over-reason')).toHaveText('Вы сдались')
    await expect(pageB.getByTestId('mp-over-reason')).toHaveText('Соперник нажал «Сдаться»')

    // --- block E5: both rated seats see their own delta on the verdict. Fresh browser contexts get
    //     fresh anonymous profiles, so both start at MMR 1000: heads-up K=48 pays ±24 exactly. ---
    await expect(pageB.getByTestId('mp-over-rating')).toBeVisible()
    await expect(pageB.getByTestId('mp-over-mmr')).toContainText('+24')
    await expect(pageA.getByTestId('mp-over-rating')).toBeVisible()
    await expect(pageA.getByTestId('mp-over-mmr')).toContainText('-24')
    await expect(pageB.getByTestId('mp-over-exp')).toContainText('100 EXP')
    await expect(pageA.getByTestId('mp-over-exp')).toContainText('60 EXP')

    // --- back to the room: the lobby shows the finished-match results ---
    await pageA.getByTestId('mp-to-room').click()
    await expect(pageA.getByTestId('mp-results')).toBeVisible()
    await expect(pageA.getByTestId('mp-results')).toContainText('Bob')
    await pageB.getByTestId('mp-to-room').click()
    await expect(pageB.getByTestId('mp-results')).toBeVisible()
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('the room link test reports frames delivered, losses and round trips', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const pageA = await ctxA.newPage()
  try {
    await openMenuMp(pageA, 'Alice')
    await createRoomViaModal(pageA)
    await expect(pageA.getByTestId('mp-room-code')).toBeVisible()

    await pageA.getByTestId('mp-conn-test').click()
    const stats = pageA.getByTestId('mp-conn-stats')
    await expect(stats).toBeVisible({ timeout: 10000 })
    // 12 probes on loopback: all of them must come back, and the panel must show the server side
    // too — that line only appears if the real `ws` socket carried its transport counters.
    await expect(stats).toContainText('отправлено 12, получено 12')
    await expect(stats).toContainText('min')
    await expect(stats).toContainText('Сервер')
    await expect(stats).toContainText('принял ')
    await expect(stats).toContainText('Транспорт WS')
    await expect(pageA.getByTestId('mp-conn-test')).toBeEnabled()
  } finally {
    await ctxA.close()
  }
})

test('a third browser into the same room is refused (room_full)', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const ctxC = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()
  const pageC = await ctxC.newPage()
  try {
    await openMenuMp(pageA, 'Alice')
    await createRoomViaModal(pageA)
    const code = (await pageA.getByTestId('mp-room-code').textContent())!.trim()
    await openMenuMp(pageB, 'Bob')
    await pageB.getByTestId('mp-code-input').fill(code)
    await pageB.getByTestId('mp-join').click()
    await expect(pageA.getByTestId('mp-players')).toContainText('Bob')

    await openMenuMp(pageC, 'Mallory')
    await pageC.getByTestId('mp-code-input').fill(code)
    await pageC.getByTestId('mp-join').click()
    await expect(pageC.getByTestId('mp-error')).toHaveText('Room is full')
  } finally {
    await ctxA.close()
    await ctxB.close()
    await ctxC.close()
  }
})
