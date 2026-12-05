<script lang="ts">
// MP block E4 — the spectator screen (design.game/04_SPECTATOR_MODE.md): a read-only view of a live
// room. Every player's board is rendered from the relayed lock stream (seeded from the server's
// board state on join), next to a leaderboard, the bo4 series score, the match clock and a
// read-only chat. The spectator holds no seat and sends nothing back but «Выйти».
import { defineComponent, ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useMultiplayerStore } from '../stores/multiplayerStore'
import { GAME_CONFIG } from '@neon-tetris/shared/config/game-config'

const BOARD_W = GAME_CONFIG.boardWidth
const SPEC_CELL = 12

export default defineComponent({
  name: 'SpectatorView',
  emits: ['leave'],
  setup(_, { emit }) {
    const mp = useMultiplayerStore()

    // A slowly refreshed wall clock so the match/break countdowns actually count down.
    const nowTick = ref(Date.now())
    let tickTimer: ReturnType<typeof setInterval> | null = null
    onMounted(() => {
      tickTimer = setInterval(() => { nowTick.value = Date.now() }, 500)
    })
    onUnmounted(() => {
      if (tickTimer) clearInterval(tickTimer)
    })

    /** Every seat in the room with its shadow board (the spectator watches all of them). */
    const players = computed(() =>
      (mp.room?.players ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        connected: p.connected,
        eliminated: p.eliminated === true,
        shadow: mp.shadows[p.id] ?? null,
      })),
    )

    /** Survival ranking: most certified lines on top, eliminated seats sunk to the bottom. */
    const standings = computed(() => {
      const rows = players.value.map((p) => ({
        id: p.id,
        name: p.name,
        lines: p.shadow?.linesCleared ?? 0,
        eliminated: p.eliminated,
      }))
      rows.sort((a, b) => {
        if (a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1
        return b.lines - a.lines
      })
      return rows
    })

    /** Countdown to the league's time limit, mm:ss; null once the match is over. */
    const matchTimerText = computed<string | null>(() => {
      const m = mp.match
      if (!m || !m.timeLimitSec || mp.matchOverInfo) return null
      const remain = Math.max(0, Math.ceil((m.startTime + m.timeLimitSec * 1000 - nowTick.value) / 1000))
      return `${Math.floor(remain / 60)}:${String(remain % 60).padStart(2, '0')}`
    })

    // ----- bo4 series: round counter, break countdown, round flash, scoreboard -----
    const roundText = computed<string | null>(() => {
      const s = mp.seriesState
      if (!s || !s.maxRounds) return null
      return `Раунд ${Math.min(s.round, s.maxRounds)} из ${s.maxRounds}`
    })
    const breakCountdown = computed<number | null>(() => {
      const b = mp.breakInfo
      if (!b) return null
      return Math.max(0, Math.ceil((b.nextRoundAt - nowTick.value) / 1000))
    })
    const roundOverText = computed<string | null>(() => {
      const r = mp.roundOverInfo
      if (!r) return null
      if (r.winnerId === null) return `Раунд ${r.round} — ничья`
      const name = mp.room?.players.find((p) => p.id === r.winnerId)?.name ?? 'игрок'
      return `Раунд ${r.round} выиграл ${name}`
    })
    const seriesRows = computed(() => {
      const s = mp.seriesState
      if (!s) return []
      const rows = (mp.room?.players ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        wins: s.wins[p.id] ?? 0,
        lines: s.lines[p.id] ?? 0,
      }))
      rows.sort((a, b) => (b.wins !== a.wins ? b.wins - a.wins : b.lines - a.lines))
      return rows
    })

    /** One neutral line explaining why the match ended (the spectator has no side of its own). */
    const overReasonText = computed(() => {
      const info = mp.matchOverInfo
      if (!info) return ''
      switch (info.reason) {
        case 'surrender': return 'Игрок сдался'
        case 'forfeit': return 'Техническая победа — игрок выбыл из матча'
        case 'survival': return 'Время вышло — победа по набранным линиям'
        case 'last_standing': return 'Победа последнего выжившего'
        case 'topout': return 'Стакан игрока дошёл до верха'
        case 'points': {
          if (info.winnerId === null) return 'Ничья в серии — равны и победы, и линии'
          const champ = info.results.find((r) => r.playerId === info.winnerId)
          return `Победил ${champ?.name ?? 'игрок'}`
        }
        default: return 'Матч окончен'
      }
    })

    /** Read-only chat: the room's message history (chat is lobby-only, so this is pre-match talk). */
    const chatMessages = computed(() => mp.room?.chat ?? [])

    // Fast phrases are ephemeral toasts (GDD room.fast_phrase) — show the latest for a few seconds.
    const phraseToast = ref<{ name: string; text: string } | null>(null)
    let toastTimer: ReturnType<typeof setTimeout> | null = null
    watch(() => mp.lastPhrase, (p) => {
      if (!p) return
      phraseToast.value = { name: p.name, text: p.text }
      if (toastTimer) clearTimeout(toastTimer)
      toastTimer = setTimeout(() => { phraseToast.value = null }, 5000)
    })
    onUnmounted(() => {
      if (toastTimer) clearTimeout(toastTimer)
    })

    function leave() {
      mp.leaveRoom()
      emit('leave')
    }

    return {
      mp, BOARD_W, SPEC_CELL, players, standings, matchTimerText,
      roundText, breakCountdown, roundOverText, seriesRows,
      overReasonText, chatMessages, phraseToast, leave,
    }
  },
})
</script>

<template>
  <div class="spectate" data-testid="spectate-view">
    <header class="spec-head">
      <span class="spec-title">🎥 РЕЖИМ НАБЛЮДАТЕЛЯ</span>
      <span class="spec-room">{{ mp.room?.name ?? '—' }} · {{ mp.room?.code ?? '' }}</span>
      <span class="spec-viewers" data-testid="spec-viewers">👁 {{ mp.room?.spectators ?? 0 }}</span>
      <button class="mp-btn spec-leave" data-testid="spec-leave" @click="leave">Выйти</button>
    </header>

    <div class="spec-status">
      <span v-if="matchTimerText" class="spec-timer" data-testid="spec-timer">⌛ {{ matchTimerText }} до конца</span>
      <span v-if="roundText" class="spec-round" data-testid="spec-round">{{ roundText }}</span>
      <span v-if="breakCountdown !== null" class="spec-break" data-testid="spec-break">
        Перерыв · следующий раунд через {{ breakCountdown }} с
      </span>
      <span v-else-if="roundOverText" class="spec-roundover" data-testid="spec-roundover">{{ roundOverText }}</span>
    </div>

    <div class="spec-main">
      <div class="spec-boards" data-testid="spec-boards">
        <div
          v-for="p in players"
          :key="p.id"
          class="spec-panel"
          :class="{ 'spec-out': p.eliminated }"
          :data-testid="'spec-player-' + p.id.slice(0, 8)"
        >
          <div class="spec-name">
            {{ p.name }}
            <span v-if="p.eliminated" class="spec-out-mark" data-testid="spec-out-mark">выбыл</span>
            <span v-else-if="!p.connected" class="spec-off">нет связи</span>
          </div>
          <div
            v-if="p.shadow"
            class="spec-grid"
            :style="{ gridTemplateColumns: `repeat(${BOARD_W}, ${SPEC_CELL}px)` }"
          >
            <template v-for="(row, y) in p.shadow.board" :key="y">
              <div
                v-for="(v, x) in row"
                :key="x"
                class="spec-cell"
                :style="{ width: SPEC_CELL + 'px', height: SPEC_CELL + 'px', background: v ? mp.cellColor(v).backgroundColor : 'rgba(26,26,46,0.9)' }"
              />
            </template>
          </div>
          <div v-else class="spec-empty">стакан пуст</div>
          <div class="spec-meta" v-if="p.shadow">линии: {{ p.shadow.linesCleared }}</div>
        </div>
      </div>

      <aside class="spec-side">
        <div class="spec-block" data-testid="spec-standings">
          <div class="spec-side-title">Лидерборд</div>
          <div v-for="(r, i) in standings" :key="r.id" class="spec-row" :class="{ 'spec-row-out': r.eliminated }">
            <span class="spec-place">{{ i + 1 }}</span>
            <span class="spec-rname">{{ r.name }}</span>
            <span class="spec-rval">{{ r.lines }} лин.</span>
          </div>
        </div>

        <div v-if="seriesRows.length" class="spec-block" data-testid="spec-series">
          <div class="spec-side-title">Счёт серии</div>
          <div v-for="r in seriesRows" :key="r.id" class="spec-row">
            <span class="spec-rname">{{ r.name }}</span>
            <span class="spec-rval">{{ r.wins }} поб. · {{ r.lines }} лин.</span>
          </div>
        </div>

        <div class="spec-block spec-chat-block" data-testid="spec-chat">
          <div class="spec-side-title">Чат · только чтение</div>
          <div class="spec-chat-list">
            <div v-for="(m, i) in chatMessages" :key="i" class="spec-chat-msg">
              <span class="spec-chat-name">{{ m.name }}:</span> {{ m.text }}
            </div>
            <div v-if="!chatMessages.length" class="spec-chat-empty">сообщений пока нет</div>
          </div>
        </div>
      </aside>
    </div>

    <div v-if="phraseToast" class="spec-phrase" data-testid="spec-phrase">
      {{ phraseToast.name }}: {{ phraseToast.text }}
    </div>

    <div v-if="mp.matchOverInfo" class="spec-over" data-testid="spec-over">
      <div class="spec-over-card">
        <div class="spec-over-title">Матч окончен</div>
        <div class="spec-over-reason" data-testid="spec-over-reason">{{ overReasonText }}</div>
        <div v-for="r in mp.matchOverInfo.results" :key="r.playerId" class="spec-over-row">
          <span class="spec-place">{{ r.placement }}</span>
          <span class="spec-rname">{{ r.name }}</span>
          <span class="spec-rval">{{ r.lines }} лин.<template v-if="r.wins !== undefined"> · {{ r.wins }} поб.</template></span>
        </div>
        <button class="mp-btn" data-testid="spec-over-leave" @click="leave">Выйти</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.spectate {
  position: relative;
  z-index: 1;
  max-width: 1100px;
  margin: 0 auto;
  padding: 16px;
  color: #e8e8f0;
  font-family: 'Segoe UI', system-ui, sans-serif;
}
.spec-head {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border: 1px solid rgba(120, 90, 255, 0.35);
  border-radius: 10px;
  background: rgba(20, 18, 40, 0.7);
}
.spec-title {
  font-weight: 700;
  letter-spacing: 1px;
  color: #b9a6ff;
}
.spec-room { color: #9aa; font-size: 14px; }
.spec-viewers { margin-left: auto; color: #8fd6ff; font-size: 14px; }
.spec-leave { margin-left: 8px; }

.spec-status {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  align-items: center;
  margin: 12px 2px;
  font-size: 15px;
}
.spec-timer { color: #ffd479; font-weight: 600; }
.spec-round { color: #b9a6ff; font-weight: 600; }
.spec-break { color: #8fd6ff; }
.spec-roundover { color: #9dffb0; }

.spec-main {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  flex-wrap: wrap;
}
.spec-boards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
  flex: 1 1 480px;
}
.spec-panel {
  border: 1px solid rgba(120, 90, 255, 0.3);
  border-radius: 10px;
  padding: 8px;
  background: rgba(16, 14, 34, 0.7);
}
.spec-panel.spec-out { opacity: 0.55; border-color: rgba(255, 80, 80, 0.4); }
.spec-name {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 6px;
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.spec-out-mark { color: #ff8888; font-size: 11px; font-weight: 400; }
.spec-off { color: #fc8; font-size: 11px; font-weight: 400; }
.spec-grid {
  display: grid;
  gap: 1px;
  justify-content: center;
  border: 1px solid rgba(120, 90, 255, 0.25);
  border-radius: 4px;
  overflow: hidden;
}
.spec-cell { image-rendering: pixelated; }
.spec-empty { color: #667; font-size: 12px; padding: 20px 0; text-align: center; }
.spec-meta { font-size: 12px; color: #9ab; margin-top: 6px; }

.spec-side {
  flex: 0 1 280px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.spec-block {
  border: 1px solid rgba(120, 90, 255, 0.3);
  border-radius: 10px;
  padding: 10px 12px;
  background: rgba(16, 14, 34, 0.7);
}
.spec-side-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.5px;
  color: #b9a6ff;
  margin-bottom: 8px;
}
.spec-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  padding: 3px 0;
}
.spec-row-out { opacity: 0.55; }
.spec-place { width: 18px; color: #8fd6ff; font-weight: 600; }
.spec-rname { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spec-rval { color: #ffd479; font-variant-numeric: tabular-nums; }

.spec-chat-block { display: flex; flex-direction: column; min-height: 120px; }
.spec-chat-list { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto; }
.spec-chat-msg { font-size: 13px; line-height: 1.35; }
.spec-chat-name { color: #8fd6ff; font-weight: 600; }
.spec-chat-empty { color: #667; font-size: 13px; }

.spec-phrase {
  position: fixed;
  right: 18px;
  bottom: 18px;
  padding: 8px 14px;
  border-radius: 8px;
  background: rgba(40, 34, 80, 0.95);
  border: 1px solid rgba(120, 90, 255, 0.5);
  color: #dcd6ff;
  font-size: 14px;
  z-index: 5;
}

.spec-over {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(8, 6, 20, 0.8);
  z-index: 10;
}
.spec-over-card {
  border: 1px solid rgba(120, 90, 255, 0.5);
  border-radius: 12px;
  padding: 22px 28px;
  background: rgba(20, 18, 40, 0.97);
  text-align: center;
  min-width: 300px;
}
.spec-over-title { font-size: 20px; font-weight: 700; color: #b9a6ff; margin-bottom: 6px; }
.spec-over-reason { color: #cdd; margin-bottom: 14px; font-size: 15px; }
.spec-over-row {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
  padding: 4px 0;
  text-align: left;
}
</style>