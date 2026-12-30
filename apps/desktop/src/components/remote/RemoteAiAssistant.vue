<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { uuid } from "@/lib/common/utils";
import { Bot, X, Settings, Send, Square, Plus, Terminal, Copy, RefreshCw } from "@lucide/vue";
import * as api from "@/lib/backend/api";
import type { AiCompletionRequest, AiMessage } from "@/lib/backend/tauri";
import type { AiConfig } from "@/types/ai";
import { useSettingsStore } from "@/stores/settingsStore";
import { isCliProvider } from "@/lib/ai/aiConfigCandidates";
import { bytesToBase64, remoteInvoke } from "@/lib/remote/workspace";
import type { RemoteSessionContext } from "@/lib/remote/context";
import { parseRemoteAgentReply, remoteAgentSystemPrompt, REMOTE_AGENT_APPROVAL_MS, REMOTE_AGENT_MAX_ROUNDS, REMOTE_AGENT_MAX_OUTPUT, sameConnectedRemoteSession, terminalObservation, terminalTextForAi, type RemoteAgentReply, type RemoteTerminalSnapshot } from "@/lib/remote/agent";

const props = withDefaults(defineProps<{ context: RemoteSessionContext | null; active?: boolean }>(), { active: true });
const emit = defineEmits<{ close: []; settings: []; mcp: [] }>();
const settings = useSettingsStore();
type ChatEntry = { id: string; role: "user" | "assistant" | "observation"; text: string; action?: RemoteAgentReply; target?: RemoteSessionContext; state?: "pending" | "executed" | "declined" | "invalidated" | "expired"; expiresAt?: number; output?: RemoteTerminalSnapshot };
type Conversation = { transcript: AiMessage[]; entries: ChatEntry[] };
const conversations = new Map<string, Conversation>();
const currentKey = () => props.context?.sessionId || "general";
const conversation = ref<Conversation>({ transcript: [], entries: [] });
const prompt = ref("");
const includeOutput = ref(false);
const error = ref("");
const loading = ref(false);
const phase = ref<"idle" | "thinking" | "observing">("idle");
const selectedConfigId = ref("");
const messagesElement = ref<HTMLElement>();
const inputElement = ref<HTMLTextAreaElement>();
let generation = 0;
let streamController: AbortController | null = null;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let rounds = 0;

const apiConfigs = computed(() => settings.aiConfigs.filter((config) => !isCliProvider(config.provider)));
const hasCliConfigs = computed(() => settings.aiConfigs.some((config) => isCliProvider(config.provider)));
const selectedConfig = computed(() => apiConfigs.value.find((config) => config.id === selectedConfigId.value));
const activeModel = computed(() => {
  const config = selectedConfig.value;
  return config ? (settings.activeModel?.configId === config.id ? settings.activeModel.modelId : config.model) : "";
});
const busy = computed(() => phase.value !== "idle");
const hasPending = computed(() => conversation.value.entries.some((entry) => entry.state === "pending"));
const connected = computed(() => props.context?.status === "connected");
const canSend = computed(() => props.active && !loading.value && !busy.value && !hasPending.value && Boolean(prompt.value.trim()) && Boolean(selectedConfig.value && activeModel.value));

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function entry(role: ChatEntry["role"], text: string): ChatEntry {
  return { id: uuid(), role, text };
}
async function scroll() {
  await nextTick();
  messagesElement.value?.scrollTo({ top: messagesElement.value.scrollHeight });
}

function configSnapshot(): AiConfig {
  if (!selectedConfig.value || !activeModel.value) throw new Error("请先在 AI 设置中配置模型。");
  return { ...selectedConfig.value, model: activeModel.value, runtimeEffort: settings.activeModel?.configId === selectedConfig.value.id ? settings.activeEffort : null };
}

function invalidateActions() {
  clearTimeout(expiryTimer);
  expiryTimer = undefined;
  for (const item of conversation.value.entries) if (item.state === "pending") item.state = "invalidated";
}

function expireAction(item: ChatEntry): boolean {
  if (item.state !== "pending" || !item.expiresAt || Date.now() < item.expiresAt) return false;
  item.state = "expired";
  error.value = "待确认操作已超过 5 分钟，请重新提问或读取最新输出。";
  return true;
}

function awaitApproval(item: ChatEntry) {
  clearTimeout(expiryTimer);
  item.state = "pending";
  item.expiresAt = Date.now() + REMOTE_AGENT_APPROVAL_MS;
  expiryTimer = setTimeout(() => {
    expireAction(item);
    expiryTimer = undefined;
  }, REMOTE_AGENT_APPROVAL_MS);
}

function stop() {
  generation++;
  streamController?.abort();
  streamController = null;
  phase.value = "idle";
  invalidateActions();
}

function settleObservation(version: number) {
  if (version === generation && phase.value !== "thinking") phase.value = "idle";
}

function reset() {
  stop();
  conversation.value = { transcript: [], entries: [] };
  conversations.set(currentKey(), conversation.value);
  rounds = 0;
  error.value = "";
}

async function snapshot(target: string, afterSeq?: number) {
  return remoteInvoke<RemoteTerminalSnapshot>("terminal_snapshot", { sessionId: target, afterSeq, maxChars: REMOTE_AGENT_MAX_OUTPUT });
}

async function askModel() {
  if (!props.active) return;
  if (++rounds > REMOTE_AGENT_MAX_ROUNDS) {
    error.value = "本次任务已达到 8 轮，请输入下一步要求后继续。";
    phase.value = "idle";
    return;
  }
  const version = generation;
  const target = props.context ? { ...props.context } : null;
  const targetKey = currentKey();
  const requestId = uuid();
  const controller = new AbortController();
  streamController = controller;
  phase.value = "thinking";
  error.value = "";
  const answer = entry("assistant", "");
  conversation.value.entries.push(answer);
  const displayed = conversation.value.entries[conversation.value.entries.length - 1]!;
  try {
    const request: AiCompletionRequest = {
      config: configSnapshot(),
      systemPrompt: remoteAgentSystemPrompt(target),
      messages: conversation.value.transcript.slice(-32).map((item) => ({ ...item })),
      maxTokens: 4096,
      promptCacheKey: `milierx-terminal-${targetKey}`,
    };
    await api.aiStream(
      requestId,
      request,
      (chunk) => {
        if (version !== generation || currentKey() !== targetKey || !props.active) return;
        if (chunk.error) {
          error.value = chunk.error;
          return;
        }
        displayed.text += chunk.delta || "";
        void scroll();
      },
      controller.signal,
    );
    if (version !== generation || currentKey() !== targetKey || !props.active) return;
    if (error.value) throw new Error(error.value);
    if (!displayed.text.trim()) throw new Error("模型没有返回内容，请重试或检查 AI 配置。");
    const action = parseRemoteAgentReply(displayed.text);
    conversation.value.transcript.push({ role: "assistant", content: displayed.text });
    displayed.action = action;
    displayed.text = action.type === "answer" ? action.text : action.reason;
    if (action.type !== "answer") {
      displayed.target = target ?? undefined;
      if (!target || target.status !== "connected") {
        displayed.state = "invalidated";
        error.value = "当前没有已连接终端。请先连接主机或打开本地终端，再继续。";
      } else {
        awaitApproval(displayed);
      }
    }
    phase.value = "idle";
    if (streamController === controller) streamController = null;
    if (action.type === "read" && includeOutput.value && displayed.state === "pending") await shareOutput(displayed);
  } catch (failure) {
    if (version === generation && currentKey() === targetKey) {
      error.value = message(failure);
      phase.value = "idle";
      if (streamController === controller) streamController = null;
    }
  } finally {
    void scroll();
  }
}

async function send() {
  if (!canSend.value) return;
  const text = prompt.value.trim();
  prompt.value = "";
  error.value = "";
  rounds = 0;
  conversation.value.entries.push(entry("user", text));
  conversation.value.transcript.push({ role: "user", content: text });
  if (includeOutput.value && props.context?.status === "connected") {
    const target = props.context.sessionId;
    const version = generation;
    try {
      phase.value = "observing";
      const result = await snapshot(target);
      if (version !== generation || !sameConnectedRemoteSession(props.context, target) || !props.active) return;
      conversation.value.transcript.push({ role: "user", content: terminalObservation(result) });
    } catch (failure) {
      if (version !== generation) return;
      phase.value = "idle";
      error.value = `读取终端输出失败：${message(failure)}`;
      return;
    }
  }
  await askModel();
}

async function observeAfterInput(target: string, afterSeq: number, version: number): Promise<RemoteTerminalSnapshot | undefined> {
  const until = Date.now() + 6000;
  let last: RemoteTerminalSnapshot | undefined;
  let lastChanged = Date.now();
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (version !== generation || !props.active || !sameConnectedRemoteSession(props.context, target)) return;
    const next = await snapshot(target, afterSeq);
    if (!last || last.cursor !== next.cursor) lastChanged = Date.now();
    last = next;
    if (next.ended || (Date.now() - lastChanged >= 1200 && next.text)) break;
  }
  return last;
}

async function approve(item: ChatEntry) {
  if (busy.value || item.state !== "pending" || item.action?.type !== "command" || !props.active) return;
  if (expireAction(item)) return;
  const target = item.target?.sessionId;
  if (!target || !sameConnectedRemoteSession(props.context, target)) {
    item.state = "invalidated";
    error.value = "目标会话已变化或断开。请重新生成命令。";
    return;
  }
  const version = generation;
  const sharing = includeOutput.value;
  phase.value = "observing";
  error.value = "";
  try {
    const before = sharing ? await snapshot(target) : undefined;
    if (version !== generation || !props.active || !sameConnectedRemoteSession(props.context, target)) return;
    if (expireAction(item) || item.state !== "pending") return;
    const dataBase64 = bytesToBase64(new TextEncoder().encode(item.action.command + "\r"));
    await remoteInvoke("terminal_write", { sessionId: target, dataBase64 });
    item.state = "executed";
    clearTimeout(expiryTimer);
    if (version !== generation || !props.active || !sameConnectedRemoteSession(props.context, target)) return;
    if (!sharing) {
      conversation.value.transcript.push({ role: "user", content: "用户已确认将该命令发送到当前终端，但未授权发送终端输出。没有退出码，不知道命令是否已完成。等待用户反馈。" });
      conversation.value.entries.push(entry("observation", "已将命令发送到终端。未发送终端输出给 AI；请在终端查看结果，或点击“读取结果并继续”。"));
      phase.value = "idle";
      return;
    }
    const result = await observeAfterInput(target, before!.cursor, version);
    if (!result || version !== generation) return;
    item.output = result;
    conversation.value.entries.push(entry("observation", terminalTextForAi(result.text) || "暂未观察到新输出。"));
    conversation.value.transcript.push({ role: "user", content: terminalObservation(result) });
    await askModel();
  } catch (failure) {
    if (version === generation) {
      error.value = `终端操作失败：${message(failure)}`;
      phase.value = "idle";
    }
  } finally {
    settleObservation(version);
    void scroll();
  }
}

async function shareOutput(item?: ChatEntry) {
  if (busy.value || !props.active) return;
  if (item && expireAction(item)) return;
  const target = item?.target?.sessionId ?? props.context?.sessionId;
  if (!target || !sameConnectedRemoteSession(props.context, target)) {
    if (item) item.state = "invalidated";
    error.value = "请先连接目标终端。";
    return;
  }
  const version = generation;
  phase.value = "observing";
  error.value = "";
  try {
    const result = await snapshot(target);
    if (version !== generation || !props.active || !sameConnectedRemoteSession(props.context, target)) return;
    if (item && (expireAction(item) || item.state !== "pending")) return;
    if (item) item.state = "executed";
    clearTimeout(expiryTimer);
    conversation.value.entries.push(entry("observation", terminalTextForAi(result.text) || "暂未观察到新输出。"));
    conversation.value.transcript.push({ role: "user", content: terminalObservation(result) });
    await askModel();
  } catch (failure) {
    if (version === generation) error.value = `读取终端输出失败：${message(failure)}`;
  } finally {
    settleObservation(version);
    void scroll();
  }
}

function decline(item: ChatEntry) {
  if (busy.value || item.state !== "pending") return;
  item.state = "declined";
  clearTimeout(expiryTimer);
  conversation.value.transcript.push({ role: "user", content: "用户拒绝了这一步终端操作。等待用户提供下一步要求，不要执行。" });
}

async function copy(command: string) {
  try {
    await navigator.clipboard.writeText(command);
  } catch {
    error.value = "复制失败，请手动选择命令复制。";
  }
}

watch(
  () => props.context?.sessionId,
  () => {
    stop();
    conversations.set(previousKey, conversation.value);
    conversation.value = conversations.get(currentKey()) ?? { transcript: [], entries: [] };
    conversations.set(currentKey(), conversation.value);
    previousKey = currentKey();
    prompt.value = "";
    error.value = "";
    includeOutput.value = false;
    rounds = 0;
  },
);
let previousKey = currentKey();
conversations.set(previousKey, conversation.value);
watch(
  () => props.context?.status,
  (status) => {
    if (status !== "connected") {
      stop();
      invalidateActions();
    }
  },
);
watch(
  () => props.active,
  (active) => {
    if (!active) stop();
    else void nextTick(() => inputElement.value?.focus());
  },
);
watch(
  () => settings.activeModel?.configId,
  (value) => {
    if (!selectedConfigId.value && value && apiConfigs.value.some((config) => config.id === value)) selectedConfigId.value = value;
  },
);
onMounted(async () => {
  loading.value = true;
  try {
    await settings.initAiConfigs();
    const active = apiConfigs.value.find((config) => config.id === settings.activeModel?.configId);
    selectedConfigId.value = active?.id ?? apiConfigs.value.find((config) => config.isDefault)?.id ?? apiConfigs.value[0]?.id ?? "";
  } catch (failure) {
    error.value = `加载 AI 配置失败：${message(failure)}`;
  } finally {
    loading.value = false;
  }
});
onBeforeUnmount(stop);
</script>

<template>
  <section class="flex h-full min-h-0 min-w-0 flex-col border-l bg-background" aria-label="终端 AI Agent" data-remote-ai>
    <header class="flex h-12 shrink-0 items-center gap-2 border-b bg-[var(--twb-surface)] px-3">
      <Bot class="h-4 w-4 text-[var(--twb-purple)]" /><strong class="text-sm">终端 AI Agent</strong>
      <button class="ml-auto rounded p-1.5 hover:bg-muted" title="新对话" :disabled="busy" @click="reset"><Plus class="h-4 w-4" /></button>
      <button
        class="rounded p-1.5 hover:bg-muted"
        title="AI 设置"
        @click="
          stop();
          emit('settings');
        "
      >
        <Settings class="h-4 w-4" />
      </button>
      <button
        class="rounded p-1.5 hover:bg-muted"
        title="关闭终端 AI"
        @click="
          stop();
          emit('close');
        "
      >
        <X class="h-4 w-4" />
      </button>
    </header>
    <div class="shrink-0 space-y-2 border-b p-3 text-xs">
      <p class="flex items-center gap-1.5">
        <Terminal class="h-3.5 w-3.5" /><span class="min-w-0 flex-1 truncate">{{ context ? `${context.name} · ${context.kind === "local" ? context.shell || "本地 Shell" : "SSH"}` : "未选择终端，可先咨询操作方法" }}</span
        ><span :class="connected ? 'text-emerald-600' : 'text-muted-foreground'">{{ connected ? "已连接" : context ? "未连接" : "" }}</span>
      </p>
      <select v-model="selectedConfigId" aria-label="终端 AI 模型配置" class="w-full rounded border bg-background p-1.5" :disabled="busy || hasPending">
        <option value="" disabled>{{ loading ? "正在加载 AI 配置…" : "选择 AI 配置" }}</option>
        <option v-for="config in apiConfigs" :key="config.id" :value="config.id">{{ config.name }} · {{ settings.activeModel?.configId === config.id ? settings.activeModel.modelId : config.model }}</option>
      </select>
      <label class="flex items-center gap-2 text-muted-foreground"><input v-model="includeOutput" type="checkbox" :disabled="busy" />允许附带最近终端输出，并将执行结果交给 AI</label>
      <p class="text-[10px] leading-4 text-muted-foreground">每条命令都需确认。仅发送勾选或主动读取的输出，请留意其中的敏感信息。</p>
      <p v-if="hasCliConfigs" class="text-[10px] leading-4 text-muted-foreground">
        本面板使用 API 模型。Codex、Claude Code 等 CLI Agent 可通过
        <button
          class="text-primary underline"
          @click="
            stop();
            emit('mcp');
          "
        >
          终端 MCP
        </button>
        接入。
      </p>
    </div>
    <div ref="messagesElement" class="min-h-0 flex-1 space-y-3 overflow-auto p-3" aria-live="polite">
      <div v-if="!conversation.entries.length" class="space-y-3 py-5 text-xs leading-6 text-muted-foreground">
        <p>可让 AI 分析终端报错、规划排查步骤或生成当前 Shell 的命令。</p>
        <button
          class="rounded-lg border px-3 py-2 text-left hover:bg-muted"
          @click="
            prompt = '检查当前系统与 Shell 信息，先给出要执行的命令。';
            inputElement?.focus();
          "
        >
          检查当前环境
        </button>
        <button v-if="!apiConfigs.length && !loading" class="block text-primary underline" @click="emit('settings')">配置 API 模型</button>
      </div>
      <article v-for="item in conversation.entries" :key="item.id" class="space-y-2 rounded-lg p-3 text-xs" :class="item.role === 'user' ? 'ml-4 bg-primary/10' : item.role === 'observation' ? 'border bg-muted/20' : 'mr-1 bg-muted/30'" :data-agent-role="item.role">
        <p class="text-[10px] font-medium text-muted-foreground">{{ item.role === "user" ? "你" : item.role === "assistant" ? "AI Agent" : "终端观察" }}</p>
        <p class="whitespace-pre-wrap break-words leading-5">{{ item.text || (busy ? "正在思考…" : "未返回文本") }}</p>
        <template v-if="item.action?.type === 'command'">
          <div class="rounded-md border bg-background p-2">
            <div class="mb-2 flex items-center justify-between text-[10px] text-muted-foreground">
              <span>目标：{{ item.target?.name || "无可用会话" }}</span
              ><button title="复制命令" class="rounded p-1 hover:bg-muted" @click="copy(item.action.command)"><Copy class="h-3 w-3" /></button>
            </div>
            <pre class="max-h-52 overflow-auto whitespace-pre-wrap break-all font-mono text-xs">{{ item.action.command }}</pre>
          </div>
          <div v-if="item.state === 'pending'" class="flex flex-wrap gap-2">
            <button class="rounded bg-primary px-2.5 py-1.5 text-primary-foreground disabled:opacity-40" :disabled="busy || !active || !sameConnectedRemoteSession(context, item.target?.sessionId || '')" @click="approve(item)">{{ includeOutput ? "执行并将结果交给 AI" : "确认发送到终端" }}</button>
            <button class="rounded border px-2.5 py-1.5 hover:bg-muted" :disabled="busy" @click="decline(item)">拒绝</button>
          </div>
          <p v-if="item.state === 'pending'" class="text-[10px] text-muted-foreground">5 分钟内有效；切换、隐藏或断开会话后失效。</p>
          <p v-else class="text-[10px] text-muted-foreground">{{ item.state === "executed" ? "已发送到终端，不代表命令已完成" : item.state === "declined" ? "已拒绝执行" : item.state === "expired" ? "确认已超时，请重新生成命令" : "会话或任务已变化，命令不可再执行" }}</p>
        </template>
        <div v-if="item.action?.type === 'read' && item.state === 'pending'" class="flex gap-2">
          <button class="rounded bg-primary px-2.5 py-1.5 text-primary-foreground disabled:opacity-40" :disabled="busy || !active" @click="shareOutput(item)">附带最近输出并继续</button>
          <button class="rounded border px-2.5 py-1.5" :disabled="busy" @click="decline(item)">不发送</button>
        </div>
        <p v-if="item.action?.type === 'read' && item.state === 'pending'" class="text-[10px] text-muted-foreground">5 分钟内有效，超时后需重新请求。</p>
      </article>
    </div>
    <p v-if="error" role="alert" class="mx-3 mb-2 shrink-0 break-words rounded border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive">{{ error }}</p>
    <form class="shrink-0 space-y-2 border-t p-3" @submit.prevent="send">
      <div class="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
        <span>{{ busy ? (phase === "observing" ? "正在观察终端，命令可能仍在运行…" : "正在生成回复…") : hasPending ? "请先确认或拒绝上一步操作" : "对话仅保留在本次应用会话中" }}</span
        ><button v-if="connected && !hasPending" type="button" class="flex items-center gap-1 text-primary disabled:opacity-40" :disabled="busy || !active" @click="shareOutput()"><RefreshCw class="h-3 w-3" />读取结果并继续</button>
      </div>
      <textarea
        ref="inputElement"
        v-model="prompt"
        aria-label="终端 AI 问题"
        placeholder="输入需求，例如：分析最近报错并给出排查步骤"
        class="min-h-20 w-full resize-y rounded-md border bg-background p-2 text-xs outline-none focus:ring-1 focus:ring-primary"
        :disabled="busy || hasPending"
        @keydown.ctrl.enter.prevent="send"
        @keydown.meta.enter.prevent="send"
      />
      <div class="flex justify-end">
        <button v-if="busy" type="button" class="flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs hover:bg-muted" @click="stop"><Square class="h-3 w-3" />停止 AI</button
        ><button v-else class="flex items-center gap-1.5 rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-40" :disabled="!canSend"><Send class="h-3 w-3" />发送</button>
      </div>
    </form>
  </section>
</template>
