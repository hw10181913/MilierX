<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch, nextTick } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { ChevronDown, ChevronUp, Search, X } from "@lucide/vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { base64ToBytes, bytesToBase64, remoteInvoke, terminalConnectionFields, type HostProfile, type TerminalEvent, type TerminalKind } from "@/lib/remote/workspace";
import { defaultTerminalDisplay, terminalPresets, type TerminalDisplay, type TerminalTheme } from "@/lib/remote/terminalThemes";
import { observeTerminalDirectory } from "@/lib/remote/terminalDirectory";
import "@xterm/xterm/css/xterm.css";

const props = defineProps<{ sessionId: string; active: boolean; kind: TerminalKind; shell?: string; profile?: HostProfile; password?: string; passphrase?: string; useSavedCredentials?: boolean; theme?: TerminalTheme; display?: TerminalDisplay; homeDirectory?: string }>();
const emit = defineEmits<{ ready: [sftpAvailable: boolean]; ended: []; error: [message: string]; directory: [path: string, initial: boolean] }>();
const container = ref<HTMLDivElement>();
const currentTheme = () => props.theme ?? terminalPresets.milierx.theme;
let terminal: Terminal | undefined;
let fit: FitAddon | undefined;
let observer: ResizeObserver | undefined;
let unlisten: UnlistenFn | undefined;
let stopDirectory: (() => void) | undefined;
let disposed = false;
let ready = false;
let sessionEnded = false;
let openStarted = false;
let frame = 0;
let inputQueue = Promise.resolve();
let activation = 0;
const searchOpen = ref(false);
const searchInput = ref<HTMLInputElement>();
const searchTerm = ref("");
const searchStatus = ref("");
const highlightLimit = 500;
let search: SearchAddon | undefined;

async function openSearch() {
  if (!props.active || disposed || !terminal) return;
  if (!search) {
    search = new SearchAddon({ highlightLimit });
    terminal.loadAddon(search);
    search.onDidChangeResults(({ resultCount, resultIndex }) => {
      if (!searchTerm.value) return;
      const total = resultCount >= highlightLimit ? `${highlightLimit}+` : String(resultCount);
      searchStatus.value = resultCount === 0 ? "无匹配" : resultIndex < 0 ? `${total} 项` : `${resultIndex + 1} / ${total}`;
    });
  }
  searchOpen.value = true;
  await nextTick();
  if (props.active && !disposed && searchOpen.value) {
    // Opening the search bar reduces terminal height. A later resize would clear the first match.
    fit?.fit();
    searchInput.value?.focus();
    searchInput.value?.select();
  }
}

function closeSearch() {
  // Dispose the addon's output listeners and any pending re-highlighting timer.
  search?.dispose();
  search = undefined;
  if (searchTerm.value) terminal?.clearSelection();
  searchOpen.value = false;
  searchTerm.value = searchStatus.value = "";
  if (props.active && !disposed) terminal?.focus();
}

function find(previous = false) {
  if (!search || !props.active || disposed) return;
  if (!searchTerm.value) {
    search.clearDecorations();
    terminal?.clearSelection();
    searchStatus.value = "";
    return;
  }
  const options = { decorations: {
    matchBorder: "#d49422", matchOverviewRuler: "#d49422",
    activeMatchBorder: "#1ba3d6", activeMatchColorOverviewRuler: "#1ba3d6",
  } };
  if (previous) search.findPrevious(searchTerm.value, options);
  else search.findNext(searchTerm.value, options);
}
watch(searchTerm, () => find());

function searchKeydown(event: KeyboardEvent) {
  if (!props.active || event.isComposing || event.keyCode === 229) return;
  if (event.shiftKey && (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
    event.preventDefault();
    event.stopPropagation();
    void openSearch();
  } else if (searchOpen.value && event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
  } else if (event.target === searchInput.value && event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    find(event.shiftKey);
  }
}
// Use the same queue as keyboard input. Keep a command in a single write so a
// failed or canceled send cannot leave a second chunk (including Enter) pending.
async function sendCommand(text: string, execute: boolean) {
  const started = activation;
  function ensureCurrent() {
    if (disposed || !ready || !props.active || sessionEnded || started !== activation) throw new Error("当前会话不可用，请重新选择终端。");
  }
  ensureCurrent();
  const lines = text.replace(/\r\n?/g, "\n");
  if (!lines.trim() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(lines.replaceAll("\n", ""))) {
    throw new Error("命令为空或包含不可发送的控制字符。");
  }
  if (!execute && lines.includes("\n")) throw new Error("多行命令不能直接填入终端。");
  const payload = execute ? lines.replace(/\n+$/, "").replaceAll("\n", "\r") + "\r" : lines;
  const bytes = new TextEncoder().encode(payload);
  if (bytes.length > 65536) throw new Error("替换变量后的命令超过 64 KiB，请缩短内容。");
  const write = inputQueue.then(async () => {
    ensureCurrent();
    await remoteInvoke<void>("terminal_write", { sessionId: props.sessionId, dataBase64: bytesToBase64(bytes) });
  });
  inputQueue = write.catch(() => {});
  await write;
  if (searchOpen.value) closeSearch();
  requestAnimationFrame(() => {
    if (!disposed && ready && props.active && !document.querySelector('[role="dialog"][data-state="open"]')) terminal?.focus();
  });
}
defineExpose({ openSearch, sendCommand });

function report(error: unknown) { if (!disposed) emit("error", String(error)); }
function endSession() {
  ready = false;
  stopDirectory?.();
  stopDirectory = undefined;
  if (!sessionEnded) { sessionEnded = true; emit("ended"); }
}
function closeSession() { return remoteInvoke("terminal_close", { sessionId: props.sessionId }).catch(() => {}); }
function fitTerminal() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    if (disposed || !props.active || !container.value?.clientWidth || !container.value.clientHeight || !terminal || !fit) return;
    fit.fit();
    if (ready) remoteInvoke("terminal_resize", { sessionId: props.sessionId, cols: terminal.cols, rows: terminal.rows }).catch(report);
  });
}
function input(bytes: Uint8Array) {
  if (!ready) return;
  // Keep key/paste ordering even while a previous invoke is in flight.
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    const dataBase64 = bytesToBase64(bytes.subarray(offset, offset + 16384));
    inputQueue = inputQueue.then(async () => {
      if (!disposed && ready) await remoteInvoke<void>("terminal_write", { sessionId: props.sessionId, dataBase64 });
    }).catch(report);
  }
}
onMounted(async () => {
  try {
    // The official search addon's match decorations use xterm's registerDecoration API.
    terminal = new Terminal({ ...(props.display ?? defaultTerminalDisplay), theme: currentTheme(), allowProposedApi: true });
    fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(container.value!); fit.fit();
    if (props.kind === "ssh") {
      stopDirectory = observeTerminalDirectory(terminal, () => props.homeDirectory, (path, initial) => emit("directory", path, initial));
    }
    unlisten = await listen<TerminalEvent>("milierx-terminal", ({ payload }) => {
      if (payload.sessionId !== props.sessionId || disposed) return;
      if (payload.type === "data" && payload.dataBase64) {
        try { terminal?.write(base64ToBytes(payload.dataBase64)); } catch (error) { report(error); }
      } else if (payload.type === "exit") {
        if (!sessionEnded) terminal?.writeln(`\r\n\x1b[90m[会话已结束${payload.exitCode != null ? ` · ${payload.exitCode}` : ""}]\x1b[0m`);
        endSession();
      } else if (payload.type === "error") { report(payload.message || "终端连接失败"); endSession(); }
    });
    if (disposed) { unlisten(); return; }
    terminal.onData(data => input(new TextEncoder().encode(data)));
    terminal.onBinary(data => input(Uint8Array.from(data, c => c.charCodeAt(0))));
    observer = new ResizeObserver(fitTerminal); observer.observe(container.value!);
    openStarted = true;
    const result = await remoteInvoke<{ sftpAvailable: boolean; sftpError?: string | null }>("terminal_open", { config: {
      kind: props.kind, shell: props.shell || "powershell",
      ...terminalConnectionFields(props.profile, props.password, props.passphrase, props.useSavedCredentials),
      sessionId: props.sessionId, cols: terminal.cols, rows: terminal.rows,
    } });
    if (disposed || sessionEnded) { await closeSession(); return; }
    ready = true; emit("ready", result.sftpAvailable);
    if (!result.sftpAvailable) { stopDirectory?.(); stopDirectory = undefined; }
    if (result.sftpError) report(`SSH 已连接，SFTP 不可用：${result.sftpError}`);
    fitTerminal(); if (props.active && !searchOpen.value) terminal.focus();
  } catch (error) {
    if (!disposed) { report(error); endSession(); }
    if (openStarted) await closeSession();
  }
});
watch(() => props.active, async active => {
  if (!active) {
    activation++;
    if (searchOpen.value) closeSearch();
    return;
  }
  await nextTick();
  if (!disposed && props.active) {
    fitTerminal();
    if (!searchOpen.value) terminal?.focus();
  }
});
watch(currentTheme, (theme) => { if (terminal && !disposed) terminal.options.theme = theme; });
watch(() => props.display, options => {
  if (terminal && !disposed) {
    Object.assign(terminal.options, options ?? defaultTerminalDisplay);
    fitTerminal();
  }
});
onBeforeUnmount(() => {
  disposed = true; ready = false; cancelAnimationFrame(frame); observer?.disconnect(); unlisten?.(); stopDirectory?.(); terminal?.dispose();
  if (openStarted) closeSession();
});
</script>

<template>
  <div class="milierx-terminal flex h-full min-h-0 w-full flex-col overflow-hidden" :style="{ backgroundColor: currentTheme().background }" @keydown.capture="searchKeydown">
    <div v-if="searchOpen" role="search" aria-label="终端内查找" class="flex shrink-0 items-center gap-1 border-b bg-background px-2 py-1 text-xs text-foreground">
      <Search aria-hidden="true" class="size-3.5 shrink-0 text-muted-foreground" />
      <input ref="searchInput" v-model="searchTerm" aria-label="查找终端输出" placeholder="查找终端输出" spellcheck="false" autocomplete="off" class="h-7 min-w-0 flex-1 rounded border bg-background px-2 focus-visible:ring-1 focus-visible:ring-primary" />
      <span role="status" class="shrink-0 px-1 tabular-nums text-muted-foreground">{{ searchStatus }}</span>
      <button type="button" aria-label="上一个匹配项" title="上一个匹配项 (Shift+Enter)" :disabled="!searchTerm" @mousedown.prevent @click="find(true)"><ChevronUp class="size-4" /></button>
      <button type="button" aria-label="下一个匹配项" title="下一个匹配项 (Enter)" :disabled="!searchTerm" @mousedown.prevent @click="find()"><ChevronDown class="size-4" /></button>
      <button type="button" aria-label="关闭查找" title="关闭查找 (Esc)" @click="closeSearch"><X class="size-4" /></button>
    </div>
    <div ref="container" class="min-h-0 flex-1 overflow-hidden p-3" />
  </div>
</template>

<style scoped>
.milierx-terminal { container-type: inline-size; }
.milierx-terminal :deep(.xterm) { height: 100%; }
.milierx-terminal :deep(.xterm-viewport) { scrollbar-width: thin; }
button { display: grid; place-items: center; flex-shrink: 0; width: 1.75rem; height: 1.75rem; border-radius: 0.25rem; }
button:enabled:hover { background: var(--muted); }
button:disabled { opacity: 0.45; }
@container (max-width: 18rem) {
  [role="search"] { display: grid; grid-template-columns: minmax(0, 1fr) repeat(3, auto); }
  [role="search"] > svg { display: none; }
  [role="search"] input { grid-column: 1 / -1; }
}
</style>
