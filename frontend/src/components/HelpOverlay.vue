<script lang="ts">
import { defineComponent, ref } from 'vue'
import { CONTROL_HINTS } from '@neon-tetris/shared/config/control-hints'

// Shared controls help (C3): one source (CONTROL_HINTS) shown in a relic-styled popup so the
// screens stay uncluttered. The trigger is a small "?" pinned bottom-right; the overlay is a
// modal that closes on backdrop click or the close button.
export default defineComponent({
  name: 'HelpOverlay',
  setup() {
    const open = ref(false)
    return {
      open,
      CONTROL_HINTS,
      toggle: () => { open.value = !open.value },
      close: () => { open.value = false },
    }
  },
})
</script>

<template>
  <div class="help-wrap">
    <button class="help-btn" data-testid="help-btn" title="Управление" @click="toggle">?</button>
    <div v-if="open" class="help-overlay" data-testid="help-overlay" @click.self="close">
      <div class="help-panel">
        <div class="help-title">УПРАВЛЕНИЕ</div>
        <div class="help-row" v-for="(hint, i) in CONTROL_HINTS" :key="i">
          <span class="key">{{ hint.key }}</span>
          <span class="label">{{ hint.label }}</span>
        </div>
        <button class="help-close" @click="close">Закрыть</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.help-wrap { position: fixed; right: 12px; bottom: 12px; z-index: 200; }
.help-btn {
  width: 40px; height: 40px; border-radius: 50%;
  background: rgba(22, 17, 27, 0.9); border: 2px solid #ffd700; color: #ffd700;
  font-size: 18px; font-weight: 900; cursor: pointer;
}
.help-overlay {
  position: fixed; inset: 0; background: rgba(5, 4, 8, 0.75);
  display: flex; align-items: center; justify-content: center; z-index: 300;
}
.help-panel {
  background: #16111b; border: 2px solid #ffd700; border-radius: 12px;
  padding: 20px 24px; max-width: 420px; box-shadow: 0 0 30px rgba(255, 215, 0, 0.2);
}
.help-title { color: #ffd700; font-weight: 900; letter-spacing: 2px; margin-bottom: 14px; }
.help-row { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; color: #cbb26a; font-size: 13px; }
.key {
  background: rgba(255, 215, 0, 0.1); border: 1px solid rgba(255, 215, 0, 0.4);
  border-radius: 4px; padding: 3px 8px; color: #ffd700; font-weight: 700;
  min-width: 56px; text-align: center; font-size: 12px;
}
.help-close {
  margin-top: 14px; width: 100%; padding: 8px; cursor: pointer;
  background: rgba(255, 215, 0, 0.1); border: 1px solid #ffd700; border-radius: 8px; color: #ffd700;
}
</style>