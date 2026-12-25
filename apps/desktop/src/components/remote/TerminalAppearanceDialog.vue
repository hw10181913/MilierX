<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Palette } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { defaultTerminalDisplay, displayLimits, saveTerminalAppearance, terminalColorKeys, terminalColorLabels, terminalFonts, terminalPresets, validDisplayNumber, type TerminalAppearance, type TerminalTheme } from "@/lib/remote/terminalThemes";

const props = defineProps<{ appearance: TerminalAppearance }>();
const emit = defineEmits<{ saved: [appearance: TerminalAppearance] }>();
const open = ref(false);
function copyAppearance() {
  return { ...props.appearance, theme: { ...props.appearance.theme }, display: { ...props.appearance.display } };
}
const draft = ref<TerminalAppearance>(copyAppearance());
const error = ref("");
const fontValid = computed(() => validDisplayNumber("fontSize", draft.value.display.fontSize));
const scrollbackValid = computed(() => validDisplayNumber("scrollback", draft.value.display.scrollback));
watch(open, (visible) => {
  if (visible) { draft.value = copyAppearance(); error.value = ""; }
});

function select(event: Event) {
  const preset = (event.target as HTMLSelectElement).value as TerminalAppearance["preset"];
  const customTheme = draft.value.preset === "custom" ? { ...draft.value.theme } : draft.value.customTheme;
  const theme = preset === "custom" ? customTheme ?? draft.value.theme : terminalPresets[preset].theme;
  draft.value = { ...draft.value, preset, theme: { ...theme }, customTheme };
}

function changeColor(key: keyof TerminalTheme, event: Event) {
  draft.value.theme[key] = (event.target as HTMLInputElement).value;
}

function save() {
  if (!fontValid.value || !scrollbackValid.value) return;
  try { emit("saved", saveTerminalAppearance(draft.value)); open.value = false; }
  catch { error.value = "无法保存终端设置，请检查设备存储后重试。"; }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child>
      <Button type="button" size="sm" variant="outline" class="min-w-0 flex-1 px-1.5" title="调整配色、字体、光标和回滚行数"><Palette class="size-3.5" />终端配色</Button>
    </DialogTrigger>
    <DialogContent class="max-w-lg overflow-auto">
      <DialogHeader>
        <DialogTitle>终端配色</DialogTitle>
        <DialogDescription>配色和显示设置保存后，立即应用到本机所有内置终端。</DialogDescription>
      </DialogHeader>
      <label class="grid gap-1.5 text-xs">配色方案
        <select :value="draft.preset" class="rounded-md border bg-background p-2 focus-visible:outline-primary" @change="select">
          <option v-for="(preset, name) in terminalPresets" :key="name" :value="name">{{ preset.label }}</option>
          <option value="custom">自定义</option>
        </select>
      </label>
      <div class="space-y-2 rounded-md border p-3 leading-snug" :style="{ backgroundColor: draft.theme.background, color: draft.theme.foreground, fontFamily: draft.display.fontFamily, fontSize: (fontValid ? draft.display.fontSize : defaultTerminalDisplay.fontSize) + 'px' }" aria-label="配色预览">
        <div class="break-all">$ <span :style="{ color: draft.theme.green }">echo</span> <span :style="{ backgroundColor: draft.theme.selectionBackground }">MilierX</span><span aria-hidden="true" class="ml-1 inline-block h-[1em] w-[0.55em] align-middle" :class="{ 'preview-blink': draft.display.cursorBlink }" :style="{ backgroundColor: draft.theme.cursor }" /></div>
        <div class="grid grid-cols-8 gap-1" aria-hidden="true">
          <span v-for="key in terminalColorKeys.slice(4)" :key="key" class="h-2 rounded-sm" :style="{ backgroundColor: draft.theme[key] }" />
        </div>
      </div>
      <template v-if="draft.preset === 'custom'">
        <div class="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
          <label v-for="key in terminalColorKeys.slice(0, 4)" :key="key" class="flex items-center justify-between gap-1 rounded border px-2 py-1.5">{{ terminalColorLabels[key] }}
            <input type="color" class="h-6 w-9" :value="draft.theme[key]" @input="changeColor(key, $event)" />
          </label>
        </div>
        <details class="text-xs">
          <summary class="cursor-pointer">自定义 ANSI 颜色</summary>
          <div class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label v-for="key in terminalColorKeys.slice(4)" :key="key" class="flex items-center justify-between gap-1 rounded border px-2 py-1.5">{{ terminalColorLabels[key] }}
              <input type="color" class="h-6 w-9" :value="draft.theme[key]" @input="changeColor(key, $event)" />
            </label>
          </div>
        </details>
      </template>
      <section class="grid gap-2 border-t pt-3 text-xs" aria-label="终端显示设置">
        <div class="flex items-center justify-between">
          <h3 class="font-semibold">终端显示</h3>
          <button type="button" class="text-muted-foreground hover:text-foreground hover:underline" @click="draft.display = { ...defaultTerminalDisplay }">恢复显示默认值</button>
        </div>
        <div class="grid grid-cols-[minmax(0,3fr)_minmax(6rem,2fr)] items-end gap-3">
          <label class="grid min-w-0 gap-1.5">终端字体
            <select v-model="draft.display.fontFamily" class="h-9 min-w-0 rounded-md border bg-background px-2 focus-visible:outline-primary">
              <option v-for="(family, label) in terminalFonts" :key="label" :value="family">{{ label }}</option>
            </select>
          </label>
          <label class="grid gap-1.5">字号（像素）
            <input v-model.number="draft.display.fontSize" type="number" required v-bind="displayLimits.fontSize" :aria-invalid="!fontValid" class="h-9 min-w-0 rounded-md border bg-background px-2 focus-visible:outline-primary aria-invalid:border-destructive" />
          </label>
          <label class="grid gap-1.5">回滚行数
            <input v-model.number="draft.display.scrollback" type="number" required v-bind="displayLimits.scrollback" :aria-invalid="!scrollbackValid" class="h-9 min-w-0 rounded-md border bg-background px-2 focus-visible:outline-primary aria-invalid:border-destructive" />
          </label>
          <label class="flex h-9 items-center gap-2"><input v-model="draft.display.cursorBlink" type="checkbox" />光标闪烁</label>
        </div>
        <p v-if="!fontValid" role="alert" class="text-destructive">字号请输入 {{ displayLimits.fontSize.min }}–{{ displayLimits.fontSize.max }} 之间的整数。</p>
        <p v-if="!scrollbackValid" role="alert" class="text-destructive">回滚行数请输入 0–{{ displayLimits.scrollback.max }} 之间的整数。</p>
        <p v-else-if="draft.display.scrollback < appearance.display.scrollback" class="text-amber-700 dark:text-amber-300">减少回滚行数后，已打开会话中超出上限的旧输出会被清除。</p>
        <p class="text-muted-foreground">未安装的字体会自动回退到等宽字体。回滚行数设为 0 时，不保留屏幕上方的输出。</p>
      </section>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
      <DialogFooter>
        <Button type="button" size="sm" variant="outline" @click="open = false">取消</Button>
        <Button type="button" size="sm" :disabled="!fontValid || !scrollbackValid" @click="save">保存配色</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .preview-blink { animation: terminal-cursor 1.2s step-end infinite; }
}
@keyframes terminal-cursor {
  50% { opacity: 0; }
}
</style>
