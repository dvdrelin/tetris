<script lang="ts">
// Block E — the multiplayer lobby screen: league tabs, the public room list (polled from
// GET /api/mp/rooms), join by code (with an optional password for locked rooms) and the
// create-room modal (name, targeting, optional 4-digit password). Navigation into a room is
// App-level: it watches the store's `room` and switches to RoomView once the join lands.
import { defineComponent, ref, computed, onMounted, onUnmounted } from 'vue'
import { useMultiplayerStore } from '../stores/multiplayerStore'
import { useGameStore } from '../stores/gameStore'
import { tierForMmr, START_MMR } from '@neon-tetris/shared'
import type { LeagueType, TargetingMode } from '@neon-tetris/shared'

const LEAGUE_TABS: { id: LeagueType; label: string }[] = [
  { id: 'heads_up', label: '⚔️ Heads-up 1×1' },
  { id: 'shortlist', label: '🏆 Shortlist · 4' },
  { id: 'bo4', label: '🔥 BO4 · до 3 побед' },
]

const TARGETING_LABELS: Record<TargetingMode, string> = {
  top: 'Против топа',
  all: 'Против всех',
  random: 'Рандом',
}

const PHASE_LABELS: Record<string, string> = {
  lobby: 'в лобби',
  playing: 'матч идёт',
  over: 'матч окончен',
}

export default defineComponent({
  name: 'LobbyView',
  emits: ['menu'],
  setup(_, { emit }) {
    const mp = useMultiplayerStore()
    const gameStore = useGameStore()

    const activeLeague = ref<LeagueType>('heads_up')
    const codeDraft = ref('')
    const codePassword = ref('')
    // Per-card password prompt: a locked room asks for its code inline, not in a modal.
    const passwordPromptFor = ref<string | null>(null)
    const cardPasswords = ref<Record<string, string>>({})
    // Block E4: a locked room can also be *watched*; the inline prompt is shared, but the action
    // (join vs spectate) is tracked separately so the same password field serves both.
    const spectatePasswordFor = ref<string | null>(null)

    const showCreate = ref(false)
    const createName = ref('')
    const createTargeting = ref<TargetingMode>('top')
    const createPassword = ref('')
    const createError = ref<string | null>(null)

    onMounted(() => {
      mp.ensureConnected()
      mp.startLobbyPolling(activeLeague.value)
      // Block E5: own tier/level badge — refreshed every time the lobby is shown.
      void mp.fetchProfile()
    })
    onUnmounted(() => mp.stopLobbyPolling())

    // Block E5: the display tier follows the MMR (tierForMmr), never the stored snapshot, so the
    // badge can't contradict the rating. Before the first fetch (or unrated) the starting values show.
    const profileMmr = computed(() => mp.myProfile?.mmr ?? START_MMR)
    const profileTier = computed(() => tierForMmr(profileMmr.value))
    const profileLevel = computed(() => mp.myProfile?.level ?? 1)
    const profileGames = computed(() => mp.myProfile?.gamesPlayed ?? 0)
    // Block H (I1): lifetime stats line — PC, attacks sent/nullified, best certified score.
    const profilePC = computed(() => mp.myProfile?.perfectClears ?? 0)
    const profileAttacksSent = computed(() => mp.myProfile?.totalAttacksSent ?? 0)
    const profileAttacksNullified = computed(() => mp.myProfile?.totalAttacksNullified ?? 0)
    const profileBestScore = computed(() => mp.myProfile?.bestScore ?? 0)

    // Block F: the quick-match button searches the queue of the active league (§4).
    const activeLeagueLabel = computed(
      () => LEAGUE_TABS.find((t) => t.id === activeLeague.value)?.label ?? activeLeague.value,
    )

    function quickMatch(): void {
      mp.joinQueue(gameStore.playerName, activeLeague.value)
    }

    function selectLeague(league: LeagueType): void {
      activeLeague.value = league
      mp.startLobbyPolling(league) // re-poll immediately for the newly selected tab
    }

    function joinByCode(): void {
      mp.joinRoom(codeDraft.value, gameStore.playerName, codePassword.value || undefined)
      codePassword.value = ''
    }

    function joinCard(code: string, locked: boolean): void {
      if (locked) {
        passwordPromptFor.value = passwordPromptFor.value === code ? null : code
        return
      }
      mp.joinRoom(code, gameStore.playerName)
    }

    function joinCardWithPassword(code: string): void {
      // The prompt stays open on a wrong password (the server error renders next to it); a right
      // one switches the whole view to the room, unmounting this screen anyway.
      mp.joinRoom(code, gameStore.playerName, cardPasswords.value[code] || undefined)
    }

    // Block E4 (04_SPECTATOR_MODE.md): watch a room without a seat. Available even mid-match (the
    // «Войти» button is disabled then, but a spectator may join at any point). A locked room asks
    // for its password inline, same as joining.
    function spectateCard(code: string, locked: boolean): void {
      if (locked) {
        spectatePasswordFor.value = spectatePasswordFor.value === code ? null : code
        return
      }
      mp.spectateRoom(code, gameStore.playerName)
    }

    function spectateCardWithPassword(code: string): void {
      mp.spectateRoom(code, gameStore.playerName, cardPasswords.value[code] || undefined)
    }

    function openCreate(): void {
      createName.value = ''
      createTargeting.value = 'top'
      createPassword.value = ''
      createError.value = null
      showCreate.value = true
    }

    function submitCreate(): void {
      const password = createPassword.value.trim()
      if (password && !/^\d{4}$/.test(password)) {
        createError.value = 'Пароль — ровно 4 цифры (или оставьте пустым)'
        return
      }
      createError.value = null
      mp.createRoom(gameStore.playerName, {
        roomName: createName.value.trim() || undefined,
        league: activeLeague.value,
        targeting: activeLeague.value === 'heads_up' ? undefined : createTargeting.value,
        password: password || undefined,
      })
    }

    function goMenu(): void {
      mp.disconnect()
      emit('menu')
    }

    return {
      mp, activeLeague, leagueTabs: LEAGUE_TABS, targetingLabels: TARGETING_LABELS, phaseLabels: PHASE_LABELS,
      codeDraft, codePassword, passwordPromptFor, cardPasswords, spectatePasswordFor,
      showCreate, createName, createTargeting, createPassword, createError,
      profileMmr, profileTier, profileLevel, profileGames, profilePC, profileAttacksSent, profileAttacksNullified, profileBestScore, activeLeagueLabel,
      selectLeague, joinByCode, joinCard, joinCardWithPassword, spectateCard, spectateCardWithPassword, openCreate, submitCreate, goMenu,
      quickMatch,
    }
  },
})
</script>

<template>
  <div class="lobby-view">
    <button class="back-btn" data-testid="lobby-back" @click="goMenu">← Меню</button>
    <h2 class="mp-title">МУЛЬТИПЛЕЕР</h2>

    <!-- Block E5: own rating badge (tier / level / MMR). The tier follows the MMR, so it is always
         consistent with the rating; before the first fetch the starting values show. -->
    <div class="lobby-profile" data-testid="lobby-profile">
      <span class="profile-tier" data-testid="lobby-profile-tier">{{ profileTier.icon }} {{ profileTier.name }}</span>
      <span class="profile-level" data-testid="lobby-profile-level">Ур. {{ profileLevel }}</span>
      <span class="profile-mmr" data-testid="lobby-profile-mmr">MMR {{ profileMmr }}</span>
      <span v-if="profileGames" class="profile-games" data-testid="lobby-profile-games">Игр: {{ profileGames }}</span>
    </div>

    <!-- Block H (I1): lifetime stats (PC / attacks / record). Hidden before the first profile
         fetch and for seats without a profile (unrated) — owner decision 7 of docs/PLAN_BLOCK_H.md. -->
    <div v-if="mp.myProfile" class="lobby-profile-stats" data-testid="lobby-profile-stats">
      <span>PC {{ profilePC }}</span>
      <span>атаки {{ profileAttacksSent }}/{{ profileAttacksNullified }}</span>
      <span>рекорд {{ profileBestScore }}</span>
    </div>

    <div v-if="mp.lostRoomCode" class="mp-error mp-error-lost" data-testid="mp-lost-room">
      Мы потеряли место в комнате {{ mp.lostRoomCode }}: матч был закрыт, комната обновилась или
      место заняло другое окно. Введите код заново — попадёте в ту же комнату, если в ней ещё есть
      свободное место (состав и чат могут быть другими).
    </div>

    <div class="league-tabs" data-testid="lobby-leagues">
      <button
        v-for="tab in leagueTabs"
        :key="tab.id"
        class="league-tab"
        :class="{ active: activeLeague === tab.id }"
        :data-testid="`lobby-tab-${tab.id}`"
        @click="selectLeague(tab.id)"
      >
        {{ tab.label }}
      </button>
    </div>

    <!-- Block F (§4): quick match — the queue of the active league. While searching the button
         becomes the status strip with the cancel; the popup takes over when the match forms. -->
    <button
      v-if="!mp.queueState && !mp.matchFound"
      class="mp-btn mp-btn-big quick-match-btn"
      data-testid="lobby-quick-match"
      :disabled="!mp.connected"
      @click="quickMatch"
    >
      🎯 Найти матч · {{ activeLeagueLabel }}
    </button>

    <div v-else-if="mp.queueState?.state === 'queued' && !mp.matchFound" class="queue-status" data-testid="queue-status">
      <span class="queue-status-text">Ищем матч… {{ mp.queueWaitedSec }}s</span>
      <button class="mp-btn mp-btn-ghost" data-testid="queue-cancel" @click="mp.leaveQueue()">Отмена</button>
    </div>

    <div v-if="!mp.connected" class="mp-hint">Подключение…</div>

    <div class="room-list" data-testid="lobby-list">
      <div v-if="mp.roomList.length === 0" class="mp-hint" data-testid="lobby-empty">
        {{ mp.lobbyError ? 'Список комнат не загрузился — попробуйте позже.' : 'Пока нет комнат — создайте первую.' }}
      </div>
      <div
        v-for="r in mp.roomList"
        :key="r.code"
        class="room-card"
        :data-testid="`lobby-room-${r.code}`"
      >
        <div class="card-head">
          <span class="card-name" data-testid="lobby-room-name">{{ r.name }}</span>
          <span class="card-badges">
            <span v-if="r.locked" class="badge badge-lock" title="Комната защищена паролем">🔒</span>
            <span class="badge" :class="r.phase === 'playing' ? 'badge-live' : 'badge-idle'">
              {{ phaseLabels[r.phase] }}
            </span>
          </span>
        </div>
        <div class="card-meta">
          <span>хост: {{ r.hostName }}</span>
          <span data-testid="lobby-room-players">{{ r.players }}/{{ r.maxPlayers }}</span>
          <span v-if="r.league !== 'heads_up'" data-testid="lobby-room-targeting">{{ targetingLabels[r.targeting] }}</span>
          <span v-if="r.spectators" data-testid="lobby-room-spectators">👁 {{ r.spectators }}</span>
        </div>
        <div v-if="passwordPromptFor === r.code" class="card-password">
          <input
            class="code-input"
            data-testid="lobby-card-password"
            v-model="cardPasswords[r.code]"
            type="password"
            maxlength="4"
            placeholder="пароль"
            @keyup.enter="joinCardWithPassword(r.code)"
          />
          <button class="mp-btn" data-testid="lobby-card-join-password" @click="joinCardWithPassword(r.code)">Войти</button>
        </div>
        <div v-else-if="spectatePasswordFor === r.code" class="card-password">
          <input
            class="code-input"
            data-testid="lobby-card-spectate-password"
            v-model="cardPasswords[r.code]"
            type="password"
            maxlength="4"
            placeholder="пароль"
            @keyup.enter="spectateCardWithPassword(r.code)"
          />
          <button class="mp-btn" data-testid="lobby-card-spectate-confirm" @click="spectateCardWithPassword(r.code)">👁 Смотреть</button>
        </div>
        <div v-else class="card-actions">
          <button
            class="mp-btn card-join"
            data-testid="lobby-room-join"
            :disabled="!mp.connected || r.phase === 'playing' || r.players >= r.maxPlayers"
            @click="joinCard(r.code, r.locked)"
          >
            {{ r.phase === 'playing' ? 'Занята' : r.players >= r.maxPlayers ? 'Полная' : r.locked ? '🔒 Войти' : 'Войти' }}
          </button>
          <button
            class="mp-btn card-spectate"
            data-testid="lobby-room-spectate"
            :disabled="!mp.connected"
            @click="spectateCard(r.code, r.locked)"
          >
            👁 Наблюдать
          </button>
        </div>
      </div>
    </div>

    <div v-if="mp.lobbyError" class="mp-error" data-testid="lobby-error" @click="mp.clearNotice()">
      Список комнат: {{ mp.lobbyError }}
    </div>

    <div class="join-row">
      <input
        class="code-input"
        data-testid="mp-code-input"
        v-model="codeDraft"
        maxlength="8"
        placeholder="код комнаты"
        @keyup.enter="joinByCode"
      />
      <input
        class="code-input code-password"
        data-testid="mp-password-input"
        v-model="codePassword"
        type="password"
        maxlength="4"
        placeholder="пароль (если есть)"
        @keyup.enter="joinByCode"
      />
      <button class="mp-btn" data-testid="mp-join" :disabled="!mp.connected" @click="joinByCode">Войти</button>
    </div>

    <button class="mp-btn mp-btn-big" data-testid="mp-create" :disabled="!mp.connected" @click="openCreate">
      Создать комнату
    </button>

    <div v-if="mp.lastError" class="mp-error" data-testid="mp-error" @click="mp.clearNotice()">
      {{ mp.lastError.message }}
    </div>

    <!-- Create-room modal (GDD §3.2): name, targeting for 4-player leagues, optional password -->
    <div v-if="showCreate" class="modal-backdrop" data-testid="mp-create-modal" @click.self="showCreate = false">
      <div class="modal">
        <h3 class="modal-title">Новая комната · {{ leagueTabs.find((t) => t.id === activeLeague)?.label }}</h3>
        <label class="modal-label">
          Название
          <input
            class="code-input"
            data-testid="mp-create-name"
            v-model="createName"
            maxlength="32"
            placeholder="например: вечерняя битва"
          />
        </label>
        <div v-if="activeLeague !== 'heads_up'" class="modal-label">
          Режим атаки
          <div class="targeting-row">
            <button
              v-for="(label, mode) in targetingLabels"
              :key="mode"
              class="mp-btn targeting-btn"
              :class="{ active: createTargeting === mode }"
              :data-testid="`mp-target-${mode}`"
              @click="createTargeting = mode"
            >
              {{ label }}
            </button>
          </div>
        </div>
        <label class="modal-label">
          Пароль (опционально, 4 цифры)
          <input
            class="code-input"
            data-testid="mp-create-password"
            v-model="createPassword"
            type="password"
            maxlength="4"
            placeholder="••••"
          />
        </label>
        <div v-if="createError" class="mp-error" data-testid="mp-create-error">{{ createError }}</div>
        <div class="modal-actions">
          <button class="mp-btn mp-btn-big" data-testid="mp-create-confirm" @click="submitCreate">Создать</button>
          <button class="mp-btn mp-btn-ghost" data-testid="mp-create-cancel" @click="showCreate = false">Отмена</button>
        </div>
      </div>
    </div>

    <!-- Block F (§4.2): the pre-match popup — player cards with MMR, the confirm countdown and
         [Готов]/[Отменить]. Confirming seats everyone into a room (the App switches views on
         RoomCreated); declining (or the countdown lapsing) ends our search. -->
    <div v-if="mp.matchFound" class="modal-backdrop" data-testid="match-found">
      <div class="modal match-modal">
        <h3 class="modal-title">МАТЧ НАЙДЕН!</h3>
        <div class="match-players">
          <div
            v-for="(p, i) in mp.matchFound.players"
            :key="i"
            class="match-player"
            :data-testid="`match-player-${i}`"
          >
            <span class="match-player-name" data-testid="match-player-name">{{ p.name }}</span>
            <span class="match-player-mmr" data-testid="match-player-mmr">{{ p.mmr }} MMR</span>
          </div>
        </div>
        <div v-if="mp.matchConfirmed" class="mp-hint match-waiting" data-testid="match-waiting">
          Готов — ждём остальных…
        </div>
        <div v-else class="match-countdown" data-testid="match-countdown">
          ⏳ Подтверждение {{ mp.confirmLeft }} с
        </div>
        <div class="modal-actions">
          <button
            class="mp-btn mp-btn-big"
            data-testid="match-confirm"
            :disabled="mp.matchConfirmed || mp.confirmLeft <= 0"
            @click="mp.confirmMatch()"
          >
            Готов
          </button>
          <button class="mp-btn mp-btn-ghost" data-testid="match-decline" @click="mp.declineMatch()">Отменить</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lobby-view {
  width: min(640px, 94vw);
  max-height: 92vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 24px;
  border: 2px solid #00f5ff;
  border-radius: 12px;
  background: rgba(10, 10, 26, 0.85);
  box-shadow: 0 0 30px rgba(0, 245, 255, 0.25);
}
.back-btn {
  align-self: flex-start;
  background: none;
  border: none;
  color: #8aa;
  font-size: 14px;
  cursor: pointer;
}
.back-btn:hover { color: #00f5ff; }
.mp-title {
  margin: 0;
  text-align: center;
  letter-spacing: 6px;
  color: #00f5ff;
  text-shadow: 0 0 12px rgba(0, 245, 255, 0.6);
}
.lobby-profile {
  display: flex;
  gap: 14px;
  justify-content: center;
  align-items: center;
  flex-wrap: wrap;
  font-size: 14px;
  color: #cdd6e0;
}
.lobby-profile .profile-tier { color: #ffd479; font-weight: 600; }
.lobby-profile .profile-level { color: #8fd6ff; }
.lobby-profile .profile-mmr { color: #b9a6ff; font-variant-numeric: tabular-nums; }
.lobby-profile .profile-games { color: #8aa; }
.lobby-profile-stats {
  display: flex;
  gap: 14px;
  justify-content: center;
  align-items: center;
  flex-wrap: wrap;
  font-size: 12px;
  color: #8aa;
  margin-top: 4px;
}
.mp-hint { text-align: center; color: #8aa; }
.league-tabs { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; }
.league-tab {
  background: none;
  border: 1px solid #556;
  border-radius: 8px;
  color: #8aa;
  padding: 8px 14px;
  cursor: pointer;
  font-size: 14px;
}
.league-tab:hover { border-color: #00f5ff; color: #cfe8ff; }
.league-tab.active {
  border-color: #00f5ff;
  color: #00f5ff;
  box-shadow: 0 0 10px rgba(0, 245, 255, 0.3);
}
.room-list { display: flex; flex-direction: column; gap: 8px; }
.room-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid rgba(0, 245, 255, 0.25);
  border-radius: 8px;
  padding: 10px 12px;
}
.card-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
.card-name { color: #e8f8ff; font-weight: 700; }
.card-badges { display: flex; gap: 6px; align-items: center; }
.card-meta { display: flex; gap: 14px; color: #8aa; font-size: 13px; }
.card-actions { display: flex; gap: 8px; align-self: flex-end; }
.card-join { padding: 6px 16px; }
.card-spectate { padding: 6px 16px; border-color: #8fd6ff; color: #8fd6ff; background: rgba(80, 160, 255, 0.08); }
.card-password { display: flex; gap: 8px; }
.card-password .mp-btn { padding: 6px 16px; }
.badge { font-size: 11px; padding: 2px 8px; border-radius: 10px; border: 1px solid; }
.badge-lock { border-color: #ffe600; color: #ffe600; }
.badge-live { border-color: #ff8888; color: #ff8888; }
.badge-idle { border-color: #556; color: #8aa; }
.join-row { display: flex; gap: 10px; }
.code-input {
  flex: 1;
  min-width: 0;
  background: rgba(0, 245, 255, 0.06);
  border: 1px solid #00f5ff;
  border-radius: 8px;
  color: #e8f8ff;
  padding: 10px 12px;
  font-size: 16px;
  letter-spacing: 2px;
}
.code-password { max-width: 140px; flex: 0 0 140px; }
.mp-btn {
  background: rgba(0, 245, 255, 0.12);
  border: 2px solid #00f5ff;
  border-radius: 8px;
  color: #00f5ff;
  font-weight: 700;
  padding: 10px 16px;
  cursor: pointer;
}
.mp-btn:disabled { opacity: 0.4; cursor: default; }
.mp-btn:hover:not(:disabled) { box-shadow: 0 0 14px rgba(0, 245, 255, 0.4); }
.mp-btn-big { width: 100%; font-size: 17px; padding: 14px; }
.mp-btn-ghost { background: none; border-color: #556; color: #8aa; }
.mp-error {
  border: 1px solid #ff4444;
  color: #ff8888;
  border-radius: 8px;
  padding: 8px 12px;
  cursor: pointer;
}
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10;
}
.modal {
  width: min(420px, 92vw);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  border: 2px solid #00f5ff;
  border-radius: 12px;
  background: #0a0a1a;
}
.modal-title { margin: 0; color: #00f5ff; letter-spacing: 2px; }
.modal-label { display: flex; flex-direction: column; gap: 6px; color: #8aa; font-size: 14px; }
.targeting-row { display: flex; gap: 8px; flex-wrap: wrap; }
.targeting-btn { padding: 6px 12px; font-size: 13px; }
.targeting-btn.active { border-color: #ffe600; color: #ffe600; }
.modal-actions { display: flex; flex-direction: column; gap: 8px; }
/* Block F: quick match, the queue status strip and the pre-match popup (§4.2). */
.quick-match-btn { letter-spacing: 1px; }
.queue-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border: 1px solid #00f5ff;
  border-radius: 8px;
  background: rgba(0, 245, 255, 0.08);
}
.queue-status-text { color: #00f5ff; letter-spacing: 1px; }
.match-modal { border-color: #ffe600; }
.match-players { display: flex; flex-direction: column; gap: 8px; }
.match-player {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border: 1px solid #234;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
}
.match-player-name { color: #dfeeee; }
.match-player-mmr { color: #ffe600; font-variant-numeric: tabular-nums; }
.match-countdown { text-align: center; color: #ffe600; letter-spacing: 1px; }
.match-waiting { text-align: center; }
</style>