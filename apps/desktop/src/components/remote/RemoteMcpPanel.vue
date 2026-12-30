<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { PlugZap, Copy, X, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import * as api from "@/lib/backend/api";
import { remoteInvoke } from "@/lib/remote/workspace";
import type { RemoteSessionContext } from "@/lib/remote/context";
import type { McpHttpServerStatus } from "@/lib/backend/tauri";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";

const props = defineProps<{ context: RemoteSessionContext | null; active: boolean }>();
const emit = defineEmits<{ close: []; settings: [] }>();
const enabled = ref(false);
const pending = ref(false);
const status = ref<McpHttpServerStatus | null>(null);
const error = ref("");
const copied = ref(false);
let generation = 0;

async function refresh() {
  const request = ++generation;
  const sessionId = props.context?.sessionId;
  error.value = "";
  enabled.value = false;
  status.value = null;
  pending.value = false;
  if (!props.active || !isTauriRuntime()) return;
  try {
    const [server, grant] = await Promise.all([api.mcpHttpServerStatus(), sessionId && props.context?.status === "connected" ? remoteInvoke<{ enabled: boolean }>("terminal_mcp_status", { sessionId }) : Promise.resolve({ enabled: false })]);
    if (request !== generation) return;
    status.value = server;
    enabled.value = grant.enabled;
  } catch (failure) {
    if (request === generation) error.value = String(failure);
  }
}

async function toggleGrant() {
  const sessionId = props.context?.sessionId;
  if (!sessionId || pending.value || props.context?.status !== "connected") return;
  const request = generation;
  const next = !enabled.value;
  pending.value = true;
  error.value = "";
  try {
    await remoteInvoke("terminal_mcp_grant", { sessionId, enabled: next });
    if (request === generation && props.context?.sessionId === sessionId) enabled.value = next;
  } catch (failure) {
    if (request === generation) error.value = String(failure);
  } finally {
    if (request === generation && props.context?.sessionId === sessionId) pending.value = false;
  }
}

async function copyConfiguration() {
  if (!status.value?.running || !status.value.endpoint || !status.value.accessToken) return;
  const text = JSON.stringify({ mcpServers: { MilierX: { type: "http", url: status.value.endpoint, headers: { Authorization: `Bearer ${status.value.accessToken}` } } } }, null, 2);
  try {
    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
    await writeText(text);
    copied.value = true;
  } catch (failure) {
    error.value = String(failure);
  }
}

watch(
  () => [props.active, props.context?.sessionId, props.context?.status],
  () => {
    copied.value = false;
    void refresh();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  generation++;
});
</script>

<template>
  <section class="flex h-full min-h-0 flex-col border-l bg-background" data-remote-mcp-panel>
    <header class="flex h-12 shrink-0 items-center gap-2 border-b bg-[var(--twb-surface)] px-3 text-sm font-medium">
      <PlugZap class="h-4 w-4 text-[var(--twb-blue)]" />主机 MCP
      <button class="ml-auto rounded p-1 hover:bg-muted" title="刷新 MCP 状态" @click="refresh"><RefreshCw class="h-4 w-4" /></button>
      <button class="rounded p-1 hover:bg-muted" title="关闭主机 MCP" @click="emit('close')"><X class="h-4 w-4" /></button>
    </header>
    <div class="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-xs leading-6">
      <p>让外部 AI 客户端通过 MilierX 操作已经打开的终端会话。</p>
      <div class="space-y-2 rounded-lg border p-3">
        <div class="font-medium">{{ context?.name || "请先打开一个终端" }}</div>
        <p class="text-muted-foreground">授权后，MCP 可读取此后产生的终端输出和浏览 SFTP 目录。每次发送命令都会显示单独确认；关闭会话后授权失效。</p>
        <Button class="w-full" :variant="enabled ? 'outline' : 'default'" :disabled="pending || context?.status !== 'connected'" @click="toggleGrant">{{ pending ? "正在更新…" : enabled ? "撤销此会话的 MCP 访问" : "允许 MCP 访问此会话" }}</Button>
        <p role="status" :class="enabled ? 'text-emerald-600' : 'text-muted-foreground'">{{ enabled ? "此会话已授权" : "此会话尚未授权" }}</p>
      </div>
      <div class="space-y-2">
        <div class="font-medium">连接外部客户端</div>
        <p v-if="status?.running" class="break-all font-mono">{{ status.endpoint }}</p>
        <p v-else class="text-muted-foreground">请在 MCP 设置中启用 HTTP 服务，并配置允许的工具与访问级别。</p>
        <Button variant="outline" class="w-full" @click="emit('settings')">打开 MCP 设置</Button>
        <Button variant="outline" class="w-full" :disabled="!status?.running || !status?.accessToken" @click="copyConfiguration"><Copy class="mr-2 h-3.5 w-3.5" />{{ copied ? "配置已复制" : "复制 HTTP 客户端配置" }}</Button>
        <p class="text-muted-foreground">复制的配置包含访问令牌，请仅粘贴到你信任的 MCP 客户端。桌面内置 HTTP 服务支持本次主机工具，无需另装上游 MCP 程序。</p>
      </div>
      <div class="space-y-2">
        <div class="font-medium">可用工具</div>
        <ul class="space-y-1 font-mono text-[11px]">
          <li>milierx_terminal_list</li>
          <li>milierx_terminal_read</li>
          <li>milierx_terminal_send</li>
          <li>milierx_sftp_list</li>
        </ul>
        <p class="text-muted-foreground">同时受 MCP 全局开关、工具白名单和访问级别控制。未授权的会话不会出现在工具结果中。</p>
      </div>
      <p v-if="error" role="alert" class="whitespace-pre-wrap break-all text-destructive">{{ error }}</p>
    </div>
  </section>
</template>
