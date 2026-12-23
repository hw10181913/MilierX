<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch, nextTick } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { base64ToBytes, bytesToBase64, remoteInvoke, terminalConnectionFields, type HostProfile, type TerminalEvent, type TerminalKind } from "@/lib/remote/workspace";
import { terminalPresets, type TerminalTheme } from "@/lib/remote/terminalThemes";
import "@xterm/xterm/css/xterm.css";

const props = defineProps<{ sessionId: string; active: boolean; kind: TerminalKind; shell?: string; profile?: HostProfile; password?: string; passphrase?: string; useSavedCredentials?: boolean; theme?: TerminalTheme }>();
const emit = defineEmits<{ ready: [sftpAvailable: boolean]; ended: []; error: [message: string] }>();
const container = ref<HTMLDivElement>();
const currentTheme = () => props.theme ?? terminalPresets.milierx.theme;
let terminal: Terminal | undefined;
let fit: FitAddon | undefined;
let observer: ResizeObserver | undefined;
let unlisten: UnlistenFn | undefined;
let disposed = false;
let ready = false;
let sessionEnded = false;
let openStarted = false;
let frame = 0;
let inputQueue = Promise.resolve();
function report(error: unknown) { if (!disposed) emit("error", String(error)); }
function endSession() {
  ready = false;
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
    terminal = new Terminal({ cursorBlink: true, fontFamily: '"Cascadia Code", "Consolas", monospace', fontSize: 14, scrollback: 10000,
      theme: currentTheme(), allowProposedApi: false });
    fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(container.value!); fit.fit();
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
    if (result.sftpError) report(`SSH 已连接，SFTP 不可用：${result.sftpError}`);
    fitTerminal(); if (props.active) terminal.focus();
  } catch (error) {
    if (!disposed) { report(error); endSession(); }
    if (openStarted) await closeSession();
  }
});
watch(() => props.active, async active => { if (active) { await nextTick(); if (!disposed) { fitTerminal(); terminal?.focus(); } } });
watch(currentTheme, (theme) => { if (terminal && !disposed) terminal.options.theme = theme; });
onBeforeUnmount(() => {
  disposed = true; ready = false; cancelAnimationFrame(frame); observer?.disconnect(); unlisten?.(); terminal?.dispose();
  if (openStarted) closeSession();
});
</script>

<template><div ref="container" class="milierx-terminal h-full min-h-0 w-full overflow-hidden p-3" :style="{ backgroundColor: currentTheme().background }" /></template>

<style scoped>.milierx-terminal :deep(.xterm) { height: 100%; }.milierx-terminal :deep(.xterm-viewport) { scrollbar-width: thin; }</style>
