<script setup lang="ts">
import { defaultTerminalDisplay, terminalColorKeys, validDisplayNumber, type TerminalAppearance } from "@/lib/remote/terminalThemes";

defineProps<{ appearance: TerminalAppearance }>();
</script>

<template>
  <div class="min-w-0 space-y-2 rounded-md border p-3 leading-snug" aria-label="配色预览" :style="{
    backgroundColor: appearance.theme.background, color: appearance.theme.foreground,
    fontFamily: appearance.display.fontFamily,
    fontSize: (validDisplayNumber('fontSize', appearance.display.fontSize) ? appearance.display.fontSize : defaultTerminalDisplay.fontSize) + 'px',
  }">
    <div class="break-all">$ <span :style="{ color: appearance.theme.green }">echo</span> <span :style="{ backgroundColor: appearance.theme.selectionBackground }">MilierX</span><span
      aria-hidden="true" class="ml-1 inline-block h-[1em] w-[0.55em] align-middle" :class="{ 'preview-blink': appearance.display.cursorBlink }"
      :style="{ backgroundColor: appearance.theme.cursor }" /></div>
    <div class="grid grid-cols-8 gap-1" aria-hidden="true">
      <span v-for="key in terminalColorKeys.slice(4)" :key="key" class="h-2 rounded-sm" :style="{ backgroundColor: appearance.theme[key] }" />
    </div>
  </div>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .preview-blink { animation: terminal-cursor 1.2s step-end infinite; }
}
@keyframes terminal-cursor {
  50% { opacity: 0; }
}
</style>
