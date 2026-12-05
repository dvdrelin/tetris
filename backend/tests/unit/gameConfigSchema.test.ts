// Block P9a (docs/PLAN_BLOCK_P9A.md): the design-source config (design.game/02_GAME_CONFIG.json)
// must validate against its JSON Schema (design.game/game-config.schema.json, draft-07), and the
// runtime mirror (backend/src/config/mpBalance.ts) must agree with it — the config description
// promises «править оба файла и гонять тесты»; before P9a no test enforced that.
import { readFileSync } from 'fs'
import { join } from 'path'
import Ajv from 'ajv'
import { MP_BALANCE } from '../../src/config/mpBalance'

const DESIGN_DIR = join(__dirname, '..', '..', '..', 'design.game')
const configPath = join(DESIGN_DIR, '02_GAME_CONFIG.json')
const schemaPath = join(DESIGN_DIR, 'game-config.schema.json')

function loadJson(p: string): any {
  return JSON.parse(readFileSync(p, 'utf-8'))
}

function compiler(): (data: unknown) => boolean {
  const ajv = new Ajv({ allErrors: true })
  return ajv.compile(loadJson(schemaPath))
}

describe('block P9a: game-config JSON Schema', () => {
  test('the design-source config validates against the schema (0 errors)', () => {
    const validate = compiler()
    const valid = validate(loadJson(configPath))
    expect(validate.errors ?? []).toEqual([])
    expect(valid).toBe(true)
  })

  test('broken values are rejected: range, enum, extra field, missing block, bad array item', () => {
    const validate = compiler()
    const config = loadJson(configPath)

    const rejected = (mutate: (c: any) => void): boolean => {
      const copy = JSON.parse(JSON.stringify(config))
      mutate(copy)
      return validate(copy) === false
    }

    expect(rejected((c) => { c.attack.per_player_garbage_cap = 200 })).toBe(true) // outside [5, 100]
    expect(rejected((c) => { c.attack.rounding = 'round' })).toBe(true) // not in the enum
    expect(rejected((c) => { c.bogusField = 1 })).toBe(true) // top-level additionalProperties
    expect(rejected((c) => { c.match.max_players = 5 })).toBe(true) // max 4
    expect(rejected((c) => { delete c.perfect_clear })).toBe(true) // required block
    expect(rejected((c) => { c.randomizer.pieces = ['I', 'X'] })).toBe(true) // unknown piece
    expect(rejected((c) => { c.attack.combo_multiplier['x'] = 3 })).toBe(true) // non-numeric combo key
    expect(rejected((c) => { c.version = 'one-point-oh' })).toBe(true) // not semver
  })
})

describe('block P9a: runtime mirror agrees with the design source', () => {
  test('mpBalance.ts numbers match 02_GAME_CONFIG.json', () => {
    const config = loadJson(configPath)
    // attack.base_lines ↔ MP_BALANCE.baseLines (clear type → lines before the combo multiplier).
    expect(MP_BALANCE.baseLines[1]).toBe(config.attack.base_lines.single)
    expect(MP_BALANCE.baseLines[2]).toBe(config.attack.base_lines.double)
    expect(MP_BALANCE.baseLines[3]).toBe(config.attack.base_lines.triple)
    expect(MP_BALANCE.baseLines[4]).toBe(config.attack.base_lines.tetris)
    // The perfect-clear bonus lives in two config spots and must equal both (mpBalance comment).
    expect(MP_BALANCE.perfectClearBonus).toBe(config.attack.base_lines.perfect_clear)
    expect(MP_BALANCE.perfectClearBonus).toBe(config.perfect_clear.reward_lines_sent)
    expect(MP_BALANCE.perfectClearImmunityMs).toBe(config.perfect_clear.immunity_duration_ms)
    // Combo multipliers: the function's branches ↔ the JSON table (combo 5 → the "4+" bucket).
    expect(MP_BALANCE.comboMultiplier(1)).toBe(config.attack.combo_multiplier['1'])
    expect(MP_BALANCE.comboMultiplier(2)).toBe(config.attack.combo_multiplier['2'])
    expect(MP_BALANCE.comboMultiplier(3)).toBe(config.attack.combo_multiplier['3'])
    expect(MP_BALANCE.comboMultiplier(5)).toBe(config.attack.combo_multiplier['4+'])
    // Queue delays: per clear type, plus the perfect-clear push.
    expect(MP_BALANCE.delayFor(1, false)).toBe(config.attack.queue_delay_ms.single)
    expect(MP_BALANCE.delayFor(2, false)).toBe(config.attack.queue_delay_ms.double)
    expect(MP_BALANCE.delayFor(3, false)).toBe(config.attack.queue_delay_ms.triple)
    expect(MP_BALANCE.delayFor(4, false)).toBe(config.attack.queue_delay_ms.tetris)
    expect(MP_BALANCE.delayFor(4, true)).toBe(config.attack.queue_delay_ms.perfect_clear)
    // Counteract ratio and the per-player garbage cap.
    expect(MP_BALANCE.counteractRatio).toBe(config.attack.garbage_counteract_ratio)
    expect(MP_BALANCE.perPlayerGarbageCap).toBe(config.attack.per_player_garbage_cap)
  })
})