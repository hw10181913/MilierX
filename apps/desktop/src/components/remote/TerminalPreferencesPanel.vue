<script setup lang="ts">
import { computed, useId } from "vue";
import { RotateCcw, Server, SquareTerminal } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { hostColumns, useHostTableLayout } from "@/lib/remote/hostTable";
import { terminalFonts, terminalPresets, useTerminalAppearance } from "@/lib/remote/terminalThemes";
import TerminalAppearanceDialog from "./TerminalAppearanceDialog.vue";
import TerminalAppearancePreview from "./TerminalAppearancePreview.vue";

const appearance = useTerminalAppearance();
const { layout, resetLayout, storageError } = useHostTableLayout();
const font = computed(() => Object.entries(terminalFonts).find(([, family]) => family === appearance.value.display.fontFamily)?.[0]);
const id = useId();
</script>

<template>
  <div class="terminal-preferences grid min-w-0 gap-5 text-sm">
    <section data-settings-search-id="terminal-display" :aria-labelledby="id + '-display'" class="min-w-0 space-y-2 rounded-md">
      <header class="flex flex-wrap items-center justify-between gap-2">
        <h3 :id="id + '-display'" class="flex items-center gap-2 font-semibold">
          <SquareTerminal class="size-4 text-emerald-700 dark:text-emerald-400" />终端显示
        </h3>
        <div class="flex">
          <TerminalAppearanceDialog :appearance="appearance" trigger-label="调整配色与字体" @saved="appearance = $event" />
        </div>
      </header>
      <div class="appearance-grid grid min-w-0 items-center gap-3 rounded-md border bg-muted/20 p-3">
        <TerminalAppearancePreview :appearance="appearance" />
        <div class="space-y-1 text-xs leading-5 text-muted-foreground" aria-live="polite">
          <p class="text-sm font-medium text-foreground">{{ appearance.preset === 'custom' ? '自定义' : terminalPresets[appearance.preset].label }}</p>
          <p>{{ font }} · {{ appearance.display.fontSize }} px</p>
          <p>{{ appearance.display.cursorBlink ? '光标闪烁' : '光标常亮' }} · {{ appearance.display.scrollback ? '回滚 ' + appearance.display.scrollback + ' 行' : '不保留回滚记录' }}</p>
        </div>
      </div>
      <p class="text-xs leading-5 text-muted-foreground">保存后应用到本机的 SSH、Telnet 和本地终端，包括已打开的会话。</p>
    </section>

    <section data-settings-search-id="terminal-host-list" :aria-labelledby="id + '-list'" class="min-w-0 space-y-2 rounded-md">
      <header class="flex flex-wrap items-center justify-between gap-2">
        <h3 :id="id + '-list'" class="flex items-center gap-2 font-semibold">
          <Server class="size-4 text-blue-700 dark:text-blue-400" />主机列表
        </h3>
        <Button type="button" variant="ghost" size="sm" class="text-muted-foreground" @click="resetLayout">
          <RotateCcw class="size-3.5" />恢复列表默认值
        </Button>
      </header>
      <div class="divide-y rounded-md border bg-muted/20 px-3">
        <div role="group" aria-label="显示列" class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
          <span class="font-medium">显示列</span>
          <div class="column-options flex flex-wrap gap-x-4">
            <label v-for="(label, key) in hostColumns" :key="key" class="flex min-h-8 cursor-pointer items-center gap-1.5">
              <input v-model="layout[key]" type="checkbox" class="size-3.5 accent-primary" :aria-label="'显示' + label + '列'" />
              {{ label }}
            </label>
          </div>
        </div>
        <div class="flex items-center justify-between gap-3 py-3">
          <label :for="id + '-compact'" class="font-medium">紧凑行高</label>
          <Switch :id="id + '-compact'" v-model="layout.compact" />
        </div>
        <div class="flex items-center justify-between gap-3 py-3">
          <div class="space-y-1">
            <label :for="id + '-monitor'" class="font-medium">实时监控</label>
            <p :id="id + '-hint'" class="text-xs leading-5 text-muted-foreground">
              <template v-if="!layout.info">信息列已隐藏，监控暂停。重新显示该列后，按此开关设置运行。</template>
              <template v-else>仅在主机列表中刷新已连接 Linux SSH 主机的 CPU、内存、磁盘和网速。离开列表时暂停。</template>
            </p>
          </div>
          <Switch :id="id + '-monitor'" v-model="layout.monitoring" :disabled="!layout.info" :aria-describedby="id + '-hint'" />
        </div>
      </div>
      <p v-if="storageError" role="alert" class="text-xs text-destructive">无法保存列表设置，更改仅在当前窗口生效。请检查本机存储。</p>
      <p v-else class="text-xs leading-5 text-muted-foreground">列表设置更改后立即生效，仅保存在本机。</p>
    </section>
  </div>
</template>

<style scoped>
.terminal-preferences { container-type: inline-size; }
@container (min-width: 25rem) {
  .appearance-grid { grid-template-columns: minmax(0, 1fr) minmax(12rem, 1fr); }
}
@container (max-width: 17rem) {
  .column-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
