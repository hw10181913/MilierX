<script setup lang="ts">
import { ref, watch } from "vue";
import { Palette } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { saveTerminalAppearance, terminalColorKeys, terminalColorLabels, terminalPresets, type TerminalAppearance, type TerminalTheme } from "@/lib/remote/terminalThemes";

const props = defineProps<{ appearance: TerminalAppearance }>();
const emit = defineEmits<{ saved: [appearance: TerminalAppearance] }>();
const open = ref(false);
const draft = ref<TerminalAppearance>({ ...props.appearance, theme: { ...props.appearance.theme } });
const error = ref("");
watch(open, (visible) => {
  if (visible) { draft.value = { ...props.appearance, theme: { ...props.appearance.theme } }; error.value = ""; }
});

function select(event: Event) {
  const preset = (event.target as HTMLSelectElement).value as TerminalAppearance["preset"];
  const customTheme = draft.value.preset === "custom" ? { ...draft.value.theme } : draft.value.customTheme;
  const theme = preset === "custom" ? customTheme ?? draft.value.theme : terminalPresets[preset].theme;
  draft.value = { preset, theme: { ...theme }, customTheme };
}

function changeColor(key: keyof TerminalTheme, event: Event) {
  draft.value.theme[key] = (event.target as HTMLInputElement).value;
}

function save() {
  try { emit("saved", saveTerminalAppearance(draft.value)); open.value = false; }
  catch { error.value = "无法保存终端配色，请检查设备存储后重试。"; }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child>
      <Button type="button" size="sm" variant="outline" class="min-w-0 flex-1 px-1.5"><Palette class="size-3.5" />终端配色</Button>
    </DialogTrigger>
    <DialogContent class="max-w-lg overflow-auto">
      <DialogHeader>
        <DialogTitle>终端配色</DialogTitle>
        <DialogDescription>保存后应用到本机的所有内置终端，包括已打开的会话。</DialogDescription>
      </DialogHeader>
      <label class="grid gap-1.5 text-xs">配色方案
        <select :value="draft.preset" class="rounded-md border bg-background p-2 focus-visible:outline-primary" @change="select">
          <option v-for="(preset, name) in terminalPresets" :key="name" :value="name">{{ preset.label }}</option>
          <option value="custom">自定义</option>
        </select>
      </label>
      <div class="space-y-2 rounded-md border p-3 font-mono text-sm" :style="{ backgroundColor: draft.theme.background, color: draft.theme.foreground }" aria-label="配色预览">
        <div>$ <span :style="{ color: draft.theme.green }">echo</span> <span :style="{ backgroundColor: draft.theme.selectionBackground }">MilierX</span><span aria-hidden="true" class="ml-1 inline-block h-3.5 w-1 align-middle" :style="{ backgroundColor: draft.theme.cursor }" /></div>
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
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
      <DialogFooter><Button type="button" size="sm" @click="save">保存配色</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
