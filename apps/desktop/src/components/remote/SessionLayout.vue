<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useResizeObserver } from "@vueuse/core";
import { Activity, FolderOpen, Maximize, Minimize, PanelLeft, RotateCw, Search, Terminal, X } from "@lucide/vue";
import HostMonitorPane from "./HostMonitorPane.vue";
import type { MonitorSnapshot } from "@/lib/remote/monitor";
import SftpPane from "./SftpPane.vue";

const props = defineProps<{
  sessionId: string;
  active: boolean;
  name: string;
  endpoint?: string;
  host?: string;
  ssh: boolean;
  sftpAvailable: boolean;
  sftpPath?: string;
  libraryOpen?: boolean;
  startMonitor: boolean;
  status: "connecting" | "connected" | "ended";
  connectionFailed?: boolean;
  error: string;
}>();
const emit = defineEmits<{ cancel: []; reconnect: []; showFiles: []; sample: [value: MonitorSnapshot] }>();
type Side = "files" | "monitor";
type Pane = Side | "terminal";
const root = ref<HTMLElement>();
const width = ref(1280);
const expanded = ref<Pane>();
const selected = ref<Pane>(props.startMonitor ? "monitor" : "files");
const files = ref(true);
const homeDirectory = ref<string>();
const terminalDirectory = ref<string>();
const directoryRevision = ref(0);
function reportDirectory(path: string, initial: boolean) {
  // A configured start directory applies until the first shell navigation.
  if (initial && props.sftpPath?.trim()) return;
  terminalDirectory.value = path;
  directoryRevision.value++;
}
const monitoring = ref(props.startMonitor);
const connected = computed(() => props.status === "connected" && props.ssh);
const hasFiles = computed(() => connected.value && props.sftpAvailable);
const compact = computed(() => width.value < 940);
const narrow = computed(() => width.value < 630);
const open = computed(() => ({
  files: hasFiles.value && files.value && !props.libraryOpen,
  monitor: connected.value && monitoring.value,
}));

// Preserve both panel choices when the workspace temporarily shrinks (e.g. AI sidebar).
const singleSide = computed(() => {
  if (selected.value !== "terminal" && open.value[selected.value]) return selected.value;
  if (narrow.value) return undefined;
  return open.value.files ? "files" : open.value.monitor ? "monitor" : undefined;
});
function isVisible(side: Side) {
  if (expanded.value) return expanded.value === side;
  return open.value[side] && (!compact.value || singleSide.value === side);
}
const fileVisible = computed(() => isVisible("files"));
const monitorVisible = computed(() => isVisible("monitor"));
const terminalVisible = computed(() => expanded.value ? expanded.value === "terminal" :
  !narrow.value || (!fileVisible.value && !monitorVisible.value));

useResizeObserver(root, ([entry]) => {
  if (entry && entry.contentRect.width > 0) width.value = Math.floor(entry.contentRect.width);
});
watch(narrow, (value) => {
  if (value && !expanded.value) selected.value = "terminal";
});
watch(connected, value => {
  if (!value) { expanded.value = undefined; monitoring.value = false; }
});
function toggle(side: Side) {
  const visible = isVisible(side);
  expanded.value = undefined;
  if (side === "files" && props.libraryOpen) emit("showFiles");
  if (side === "files") files.value = !visible;
  else monitoring.value = !visible;
  selected.value = visible ? "terminal" : side;
}
function expand(pane: Pane) {
  expanded.value = expanded.value === pane ? undefined : pane;
}
watch(() => props.libraryOpen, (open) => {
  if (open && expanded.value === "files") expanded.value = undefined;
});
let terminal: { openSearch: () => void; sendCommand: (text: string, execute: boolean) => Promise<void> } | null = null;
function registerTerminal(instance: unknown) {
  terminal = instance as typeof terminal;
}
async function revealTerminal() {
  if (!terminalVisible.value) {
    expanded.value = undefined;
    selected.value = "terminal";
    await nextTick();
  }
}
async function openSearch() {
  if (!terminalVisible.value) await revealTerminal();
  terminal?.openSearch();
}
async function sendCommand(text: string, execute: boolean) {
  await revealTerminal();
  if (!terminal || !props.active || props.status !== "connected") throw new Error("终端已切换或断开，请重新预览。");
  await terminal.sendCommand(text, execute);
}
// The terminal handles its own key events. Keep the shortcut accessible from the side panels too.
function findFromPanel(event: KeyboardEvent) {
  if (!props.active || event.defaultPrevented || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
  if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return;
  event.preventDefault();
  event.stopPropagation();
  void openSearch();
}
defineExpose({ openSearch, sendCommand });

const minSide = 244;
const divider = 5;
const preferred = ref<Partial<Record<Side, number>>>({});
const available = computed(() => width.value - (compact.value ? 330 : 410) -
  divider * (Number(fileVisible.value) + Number(monitorVisible.value)));
function defaultSize(side: Side) {
  return Math.min(side === "files" ? 460 : 410, Math.round(width.value * (side === "files" ? 0.23 : 0.20)));
}
const sizes = computed(() => {
  const value = (side: Side) => Math.max(minSide, preferred.value[side] ?? defaultSize(side));
  let left = fileVisible.value ? value("files") : 0;
  let right = monitorVisible.value ? value("monitor") : 0;
  const budget = Math.max(available.value, minSide);
  if (left + right > budget) {
    if (!right) left = budget;
    else if (!left) right = budget;
    else {
      left = Math.max(minSide, Math.min(budget - minSide, Math.round(budget * left / (left + right))));
      right = budget - left;
    }
  }
  return { files: left, monitor: right };
});
function maxSize(side: Side) {
  return Math.max(minSide, Math.min(600, available.value - sizes.value[side === "files" ? "monitor" : "files"]));
}
function resize(side: Side, value: number) {
  preferred.value[side] = Math.min(maxSize(side), Math.max(minSide, Math.round(value)));
}
let drag: { id: number; start: number; size: number; side: Side } | undefined;
function startResize(event: PointerEvent, side: Side) {
  if (event.button !== 0 || !event.isPrimary) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, start: event.clientX, size: sizes.value[side], side };
}
function moveResize(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId) return;
  resize(drag.side, drag.size + (event.clientX - drag.start) * (drag.side === "files" ? 1 : -1));
}
function endResize(event: PointerEvent) {
  if (drag?.id === event.pointerId) drag = undefined;
}
function keyboardResize(event: KeyboardEvent, side: Side) {
  if (event.key === "Home") resize(side, minSide);
  else if (event.key === "End") resize(side, maxSize(side));
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const delta = event.key === "ArrowLeft" ? -16 : 16;
    resize(side, sizes.value[side] + (side === "files" ? delta : -delta));
  } else return;
  event.preventDefault();
}
</script>

<template>
  <section ref="root" class="session-layout" :aria-label="name + ' 会话工作区'" @keydown.shift.f="findFromPanel">
    <section v-if="hasFiles" v-show="fileVisible" class="pane" data-pane="files"
      :style="terminalVisible ? { flex: '0 0 ' + sizes.files + 'px' } : undefined">
      <header class="file-accent">
        <FolderOpen class="accent" /><h2>文件工作区</h2>
        <button v-if="!narrow || expanded" type="button" class="ml-auto" :title="expanded === 'files' ? '还原文件工作区' : '放大文件工作区'" @click="expand('files')"><component :is="expanded === 'files' ? Minimize : Maximize" /></button>
        <button type="button" :class="{ 'ml-auto': narrow && !expanded }" title="收起文件工作区" @click="toggle('files')"><X /></button>
      </header>
      <SftpPane class="min-h-0 min-w-0 flex-1" :session-id="sessionId" :sftp-path="sftpPath"
        :active="active && fileVisible" :send-command="sendCommand"
        :terminal-directory="terminalDirectory" :terminal-directory-revision="directoryRevision" @home-directory="homeDirectory = $event" />
    </section>
    <template v-for="side in (['files', 'monitor'] as const)" :key="side">
      <div v-if="terminalVisible && (side === 'files' ? fileVisible : monitorVisible)"
        role="separator" tabindex="0" aria-orientation="vertical" :aria-label="side === 'files' ? '调整文件区宽度' : '调整监控区宽度'"
        :aria-valuemin="minSide" :aria-valuemax="maxSize(side)" :aria-valuenow="sizes[side]"
        class="divider" :style="{ order: side === 'files' ? 1 : 3, width: divider + 'px' }"
        title="拖动调整宽度，双击恢复默认宽度" @pointerdown="startResize($event, side)" @pointermove="moveResize"
        @lostpointercapture="endResize" @dblclick="delete preferred[side]" @keydown="keyboardResize($event, side)" />
    </template>
    <section v-show="terminalVisible" class="pane order-2" data-pane="terminal">
      <header class="terminal-accent" :class="'session-' + (connectionFailed ? 'failed' : status)">
        <Terminal class="accent" /><h2>终端</h2>
        <span class="status-dot ml-1 size-1.5 shrink-0 rounded-full" />
        <span class="session-status">{{ connectionFailed ? "连接失败" : { connecting: "正在连接…", connected: "已连接", ended: "会话已结束" }[status] }}</span>
        <span class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" :title="endpoint">{{ endpoint }}</span>
        <button v-if="status === 'connecting'" type="button" @click="emit('cancel')">取消连接</button>
        <button v-if="status === 'ended'" type="button" @click="emit('reconnect')"><RotateCw />重新连接</button>
        <button v-if="hasFiles" type="button" class="file-accent" title="文件工作区" aria-label="文件" :aria-pressed="fileVisible" @click="toggle('files')"><PanelLeft /><span>文件</span></button>
        <button v-if="connected" type="button" class="monitor-accent" title="系统监控" aria-label="系统监控" :aria-pressed="monitorVisible" @click="toggle('monitor')"><Activity /><span>监控</span></button>
        <button type="button" aria-label="查找终端内容" title="查找终端内容 (Ctrl+Shift+F)" @click="openSearch"><Search /><span>查找</span></button>
        <button v-if="(connected && !narrow) || expanded === 'terminal'" type="button" :title="expanded === 'terminal' ? '还原终端' : '放大终端'" @click="expand('terminal')"><component :is="expanded === 'terminal' ? Minimize : Maximize" /></button>
      </header>
      <p v-if="error" role="alert" class="shrink-0 break-all border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">{{ error }}</p>
      <slot :visible="terminalVisible" :register="registerTerminal" :homeDirectory="homeDirectory" :reportDirectory="reportDirectory" />
    </section>
    <section v-if="connected" v-show="monitorVisible" class="pane order-4" data-pane="monitor"
      :style="terminalVisible ? { flex: '0 0 ' + sizes.monitor + 'px' } : undefined">
      <header class="monitor-accent">
        <Activity class="accent" /><h2>系统监控</h2>
        <button v-if="!narrow || expanded" type="button" class="ml-auto" :title="expanded === 'monitor' ? '还原系统监控' : '放大系统监控'" @click="expand('monitor')"><component :is="expanded === 'monitor' ? Minimize : Maximize" /></button>
        <button type="button" :class="{ 'ml-auto': narrow && !expanded }" title="关闭系统监控" @click="toggle('monitor')"><X /></button>
      </header>
      <HostMonitorPane :session-id="sessionId" :name="name" :host="host || ''" :enabled="monitoring"
        :active="active && monitorVisible" class="min-h-0 min-w-0 flex-1" @sample="emit('sample', $event)" @stop="toggle('monitor')" />
    </section>
  </section>
</template>

<style scoped>
@reference "../../styles/globals.css";
.session-layout { display:flex; flex:1; min-height:0; min-width:0; overflow:hidden; }
.pane { display:flex; flex:1; flex-direction:column; min-width:0; min-height:0; container-type:inline-size; }
.file-accent { --pane-color:var(--twb-blue, #2563eb); }
.terminal-accent { --pane-color:var(--twb-green, #047857); }
.monitor-accent { --pane-color:var(--twb-amber, #b45309); }
header {
  display:flex; align-items:center; height:2.375rem; flex-shrink:0; padding:0 0.6rem;
  gap:0.35rem; border-bottom:1px solid var(--twb-border, var(--border)); font-size:0.75rem; white-space:nowrap;
  background:color-mix(in srgb, var(--pane-color) 4%, var(--twb-surface, var(--background)));
}
header h2 { font-weight:600; color:color-mix(in srgb, var(--pane-color) 50%, var(--foreground)); }
header svg { width:0.875rem; height:0.875rem; flex-shrink:0; }
header .accent { width:1rem; height:1rem; color:var(--pane-color); }
header button {
  display:inline-flex; align-items:center; justify-content:center; gap:0.25rem;
  height:1.625rem; min-width:1.625rem; border-radius:0.3rem; padding:0 0.3rem; color:var(--muted-foreground);
}
header button:hover, header button[aria-pressed="true"] {
  color:color-mix(in srgb, var(--pane-color) 88%, var(--foreground));
  background:color-mix(in srgb, var(--pane-color) 10%, transparent);
}
header button[aria-pressed="true"]:hover { background:color-mix(in srgb, var(--pane-color) 16%, transparent); }
.session-connected { --status-color:var(--pane-color); }
.session-connecting { --status-color:var(--twb-amber, #b45309); }
.session-failed { --status-color:var(--destructive); }
.session-status { font-size:0.6875rem; color:var(--status-color, var(--muted-foreground)); }
.status-dot { background:var(--status-color, var(--muted-foreground)); }
.divider {
  flex-shrink:0; cursor:col-resize; user-select:none; touch-action:none;
  background:linear-gradient(to right, transparent 2px, var(--twb-border, var(--border)) 2px 3px, transparent 3px);
}
.divider:hover, .divider:active, .divider:focus-visible { background:color-mix(in srgb, var(--twb-green, #047857) 55%, transparent); }
@container (max-width: 31rem) { header button span { display:none; } }
@container (max-width: 21rem) { .session-status { display:none; } header { gap:0.125rem; padding-inline:0.25rem; } }
</style>
