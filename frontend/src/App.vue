<script lang="ts">
import { defineComponent, ref, watch, onMounted, onUnmounted } from 'vue'
import { useGameStore } from './stores/gameStore'
import { useMultiplayerStore } from './stores/multiplayerStore'
import MenuView from './components/MenuView.vue'
import GameView from './components/GameView.vue'
import LeaderboardView from './components/LeaderboardView.vue'
import LobbyView from './components/LobbyView.vue'
import RoomView from './components/RoomView.vue'
import MultiplayerGameView from './components/MultiplayerGameView.vue'
import SpectatorView from './components/SpectatorView.vue'

type ViewName = 'menu' | 'game' | 'leaderboard' | 'lobby' | 'room' | 'mp-game' | 'spectate'

interface BgParticle {
  x: number
  y: number
  vx: number
  vy: number
  size: number
  phase: number
  speed: number
  alphaMin: number
  alphaMax: number
  hue: number
}

export default defineComponent({
  name: 'App',
  setup() {
    const gameStore = useGameStore()
    const mpStore = useMultiplayerStore()
    const currentView = ref<ViewName>('menu')

    // MP navigation: game_start switches the room screen to the versus board automatically;
    // leaving a finished match (overlay button / Escape) returns to the room screen.
    watch(
      () => mpStore.inMatch,
      (playing) => {
        // Block E4: a spectator watches through SpectatorView, never the player versus screen.
        if (playing && !mpStore.spectatorMode) currentView.value = 'mp-game'
      },
    )

    // Block E4: the lobby's «👁 Наблюдать» button flips the store into spectator mode; the welcome
    // lands in `room`, so route straight to the spectator screen (and back to the lobby on leave).
    watch(
      () => mpStore.spectatorMode,
      (spec) => {
        if (spec) currentView.value = 'spectate'
        else if (currentView.value === 'spectate') currentView.value = 'lobby'
      },
    )

    // Block E: the lobby hands over to the room screen the moment a join/create lands, and a
    // player who left the room returns to the lobby list (not to a dead room screen).
    watch(
      () => !!mpStore.room,
      (hasRoom, wasInRoom) => {
        if (mpStore.spectatorMode) return // spectators have their own view (see above)
        if (hasRoom && !wasInRoom && (currentView.value === 'lobby' || currentView.value === 'menu')) {
          currentView.value = 'room'
        } else if (!hasRoom && wasInRoom && currentView.value === 'room') {
          currentView.value = 'lobby'
        }
      },
    )

    function showRoom() {
      currentView.value = 'room'
    }

    function showLobby() {
      currentView.value = 'lobby'
    }

    function backToRoom() {
      currentView.value = 'room'
    }

    function showMainMenu() {
      currentView.value = 'menu'
    }

    let bgCanvas: HTMLCanvasElement | null = null
    let bgAnimId: number | null = null
    let bgCtx: CanvasRenderingContext2D | null = null
    let bgParticles: BgParticle[] = []
    let lastBgTime = 0
    let bgStartTime = 0

    function showGame() {
      currentView.value = 'game'
    }

    function goToLeaderboard() {
      currentView.value = 'leaderboard'
    }

    // Cosmic breathing — gentle, dark, peaceful
    const COSMIC_CYCLE = 12000 // 12s full cycle (slow breathing)
    const PARTICLE_COUNT = 360

    function initBgCanvas() {
      const canvas = document.createElement('canvas')
      canvas.id = 'bg-canvas'
      canvas.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:0;pointer-events:none;'
      document.body.prepend(canvas)
      bgCanvas = canvas
      bgCtx = canvas.getContext('2d')

      const w = window.innerWidth
      const h = window.innerHeight

      // Relic theme (DnD POC): warm forge embers rising instead of the cold cosmic drift.
      const ember = gameStore.dndArt

      bgParticles = []
      for (let i = 0; i < PARTICLE_COUNT; i++) {
        bgParticles.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: (Math.random() - 0.5) * (ember ? 0.4 : 0.25),
          vy: ember ? -(0.3 + Math.random() * 0.7) : (Math.random() - 0.5) * 0.25,
          size: 0.8 + Math.random() * 2,
          phase: Math.random() * Math.PI * 2, // smooth opacity phase per particle
          speed: ember ? 0.6 + Math.random() * 0.8 : 0.3 + Math.random() * 0.5, // flicker vs breathe
          alphaMin: 0.08 + Math.random() * 0.12,
          alphaMax: 0.3 + Math.random() * 0.2,
          hue: ember ? Math.random() * 35 + 18 : Math.random() * 60 + 220, // embers vs blues/purples
        })
      }

      bgStartTime = performance.now()

      function animateBg(timestamp: number) {
        if (!lastBgTime) lastBgTime = timestamp
        const dt = (timestamp - lastBgTime) / 1000
        lastBgTime = timestamp

        const cw = bgCanvas!.width
        const ch = bgCanvas!.height
        bgCtx!.clearRect(0, 0, cw, ch)

        const elapsed = timestamp - bgStartTime

        for (let i = 0; i < bgParticles.length; i++) {
          const p = bgParticles[i]

          // Move particle
          p.x += p.vx * dt * 60
          p.y += p.vy * dt * 60

          // Seamless wrap
          if (p.x < 0) p.x = cw
          if (p.x > cw) p.x = 0
          if (p.y < 0) p.y = ch
          if (p.y > ch) p.y = 0

          // Gentle breathing opacity — smooth sine wave per particle
          const breathT = elapsed * 0.001 * p.speed + p.phase
          const breath = 0.5 + 0.5 * Math.sin(breathT)
          const alpha = p.alphaMin + (p.alphaMax - p.alphaMin) * breath

          bgCtx!.fillStyle = `hsla(${p.hue}, 50%, 55%, ${alpha})`
          bgCtx!.beginPath()
          bgCtx!.arc(p.x, p.y, p.size, 0, Math.PI * 2)
          bgCtx!.fill()
        }

        bgAnimId = requestAnimationFrame(animateBg)
      }

      function resize() {
        if (bgCanvas) {
          bgCanvas.width = window.innerWidth
          bgCanvas.height = window.innerHeight
        }
      }

      resize()
      window.addEventListener('resize', resize)
      lastBgTime = 0
      animateBg(performance.now())
    }

    function stopBgCanvas() {
      if (bgAnimId) cancelAnimationFrame(bgAnimId)
      if (bgCanvas) {
        bgCanvas.remove()
        bgCanvas = null
      }
      bgCtx = null
      bgParticles = []
    }

    onMounted(() => {
      gameStore.init()
      initBgCanvas()
      document.documentElement.classList.toggle('dnd-theme', gameStore.dndArt)
    })

    onUnmounted(() => {
      stopBgCanvas()
    })

    // The style toggle re-themes the page: relic chrome class + ambient particles rebuilt.
    watch(() => gameStore.dndArt, (on) => {
      document.documentElement.classList.toggle('dnd-theme', on)
      stopBgCanvas()
      initBgCanvas()
    })

    return {
      currentView,
      showGame,
      showMainMenu,
      showRoom,
      showLobby,
      backToRoom,
      goToLeaderboard,
    }
  },
  components: {
    MenuView,
    GameView,
    LeaderboardView,
    LobbyView,
    RoomView,
    MultiplayerGameView,
    SpectatorView,
  },
})
</script>

<template>
  <div id="app-root">
    <MenuView v-if="currentView === 'menu'" @start="showGame" @leaderboard="goToLeaderboard" @multiplayer="showLobby" />
    <GameView v-else-if="currentView === 'game'" @menu="showMainMenu" />
    <LobbyView v-else-if="currentView === 'lobby'" @menu="showMainMenu" />
    <RoomView v-else-if="currentView === 'room'" @menu="showMainMenu" />
    <MultiplayerGameView v-else-if="currentView === 'mp-game'" @room="backToRoom" />
    <SpectatorView v-else-if="currentView === 'spectate'" @leave="showLobby" />
    <LeaderboardView v-else @menu="showMainMenu" />
  </div>
</template>

<style>
#app-root {
  width: 100vw;
  height: 100vh;
  display: flex;
  justify-content: center;
  align-items: center;
  background: rgba(10, 10, 26, 0.7);
  position: relative;
  z-index: 1;
}

body {
  background: #0a0a1a;
  overflow: hidden;
}

/* Relic theme (DnD POC) under html.dnd-theme: iron panels + gold trim over the neon chrome.
   !important because the per-component styles are scoped and would otherwise win. */
html.dnd-theme body { background: #0d0a10; }
html.dnd-theme #app-root { background: rgba(13, 10, 16, 0.82); }
html.dnd-theme .hud { background: rgba(22, 17, 27, 0.85) !important; border-color: rgba(255, 215, 0, 0.25) !important; }
html.dnd-theme .hud-section { background: rgba(13, 10, 16, 0.7) !important; border-color: rgba(255, 215, 0, 0.12) !important; }
html.dnd-theme .hud-title { color: #b8963e !important; }
html.dnd-theme .hud-value { color: #ffd700 !important; text-shadow: 0 0 12px rgba(255, 215, 0, 0.4) !important; }
html.dnd-theme .menu-btn,
html.dnd-theme .dnd-btn,
html.dnd-theme .pause-btn,
html.dnd-theme .start-btn,
html.dnd-theme .mode-card { border-color: #ffd700 !important; color: #ffd700 !important; }
html.dnd-theme .key { border-color: rgba(255, 215, 0, 0.4) !important; color: #ffd700 !important; background: rgba(255, 215, 0, 0.08) !important; }
html.dnd-theme .board-canvas { border-color: #b8963e !important; box-shadow: 0 0 22px rgba(255, 215, 0, 0.15) !important; }
html.dnd-theme .preview-canvas { background: #16111b !important; }
html.dnd-theme .title-word { background: linear-gradient(135deg, #ffd700 0%, #ff8c00 50%, #ffd700 100%) !important; -webkit-background-clip: text !important; background-clip: text !important; color: transparent !important; }
html.dnd-theme .title-line { background: linear-gradient(90deg, transparent, #ffd700, #ff8c00, #ffd700, transparent) !important; }
html.dnd-theme .start-btn { background: linear-gradient(135deg, #b8963e, #ffd700) !important; color: #1a1206 !important; }
html.dnd-theme .multiplayer-btn { border-color: #ffd700 !important; color: #ffd700 !important; }
html.dnd-theme .name-input { border-color: rgba(255, 215, 0, 0.3) !important; color: #ffd700 !important; }
html.dnd-theme .mode-name { color: #ffd700 !important; }
</style>
