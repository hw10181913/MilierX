<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Check, CircleCheck, CircleX, RotateCw, Clock3, Copy, Download, Inbox, LoaderCircle, TriangleAlert, Trash2, Weight } from "@lucide/vue";
import { configuredTests, testDefinition } from "@/lib/apiWorkbench/assertions";
import { indentJson, jsonTokens } from "@/lib/apiWorkbench/json";
import { useToast } from "@/composables/useToast";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { copyToClipboard } from "@/lib/common/clipboard";
import findStatusGroup from "@/lib/apiWorkbench/hoppscotch/findStatusGroup";
import type { RequestTab } from "@/lib/apiWorkbench/useRequests";

const props = defineProps<{ tab: RequestTab }>();
defineEmits<{ retest: [] }>();
const { toast } = useToast();
const res = computed(() => props.tab.response);
const live = computed(() => ["websocket", "sse"].includes(props.tab.request.kind));
const hasResults = computed(() => !!props.tab.results.length);
const view = ref<"pretty" | "raw" | "headers" | "tests">(hasResults.value && props.tab.panel === "tests" ? "tests" : "pretty");
const failed = computed(() => props.tab.results.filter((result) => !result.passed).length);
const changed = computed(() => testDefinition(props.tab.request) !== props.tab.testedDefinition);
watch(
  () => props.tab.testRevision,
  () => {
    if (props.tab.panel === "tests" && hasResults.value) view.value = "tests";
  },
);
watch(
  () => props.tab.panel,
  (panel) => {
    if (panel === "tests" && hasResults.value) view.value = "tests";
  },
);
const copied = ref(false);
watch(res, () => {
  view.value = props.tab.panel === "tests" && hasResults.value ? "tests" : "pretty";
  copied.value = false;
});
const pretty = computed(() => {
  const body = res.value?.body;
  if (!body || res.value?.binary || body.length > 512000) return null;
  try {
    JSON.parse(body);
    return indentJson(body);
  } catch {
    return null;
  }
});
const text = computed(() => {
  if (view.value === "tests") return props.tab.results.map((t) => (t.passed ? "通过" : "失败") + "  " + t.name + "  " + t.message).join("\n");
  if (view.value === "headers") return res.value?.headers.map((h) => h.key + ": " + h.value).join("\n") ?? "";
  return (view.value === "pretty" ? pretty.value : null) ?? res.value?.body ?? "";
});
const tokens = computed(() => (view.value === "pretty" && pretty.value ? jsonTokens(pretty.value) : null));
async function copy() {
  try {
    await copyToClipboard(text.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1600);
  } catch {
    toast("复制失败，请选中内容后手动复制。");
  }
}
async function download() {
  const json = (view.value === "pretty" || view.value === "raw") && !!pretty.value;
  try {
    if (await saveTextFile(text.value, json ? "response.json" : "response.txt", "响应内容", json ? "json" : "txt")) toast("已导出当前内容");
  } catch {
    toast("导出响应失败，请检查保存位置。");
  }
}
const size = computed(() => {
  const n = res.value?.size ?? 0;
  return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(2) + " MiB";
});
</script>

<template>
  <section class="api-response" aria-label="响应">
    <header>
      <strong>{{ live ? "消息记录" : "响应" }}</strong>
      <template v-if="res">
        <span data-api-status role="status" :class="findStatusGroup(res.status).className">{{ res.status }} {{ res.statusText }}</span>
        <span><Clock3 />{{ res.durationMs }} ms</span><span><Weight />{{ size }}</span>
      </template>
      <button v-if="live && tab.messages.length" class="api-btn ml-auto" @click="tab.messages = []"><Trash2 />清空</button>
      <span v-if="!res && !live && !tab.pending && !tab.error" class="api-hint ml-auto">等待发送</span>
    </header>
    <div v-if="tab.request.importWarnings?.length" role="alert" class="review">
      <strong>导入后需检查请求配置</strong>
      <p v-for="issue in tab.request.importWarnings" :key="issue">{{ issue }}</p>
      <p>核对并补充缺失的内容，确认后可手动发送。保存请求后才能批量运行和导出。</p>
      <button
        class="api-btn"
        data-api-reviewed
        @click="
          delete tab.request.importWarnings;
          tab.error = '';
        "
      >
        已检查，允许发送
      </button>
    </div>
    <p v-else-if="tab.error" class="feedback" role="alert"><TriangleAlert />{{ tab.error }}</p>
    <div v-if="live && tab.messages.length" class="messages">
      <div v-for="(message, i) of [...tab.messages].reverse()" :key="i">
        <time>{{ new Date(message.time).toLocaleTimeString() }}</time>
        <b :class="message.type">{{ { in: "接收", out: "发送", info: "状态" }[message.type] }}</b>
        <pre>{{ message.message }}</pre>
      </div>
    </div>
    <div v-else-if="tab.pending" class="waiting" role="status"><LoaderCircle class="animate-spin" />正在等待服务器响应…</div>
    <template v-else-if="res">
      <nav class="api-tabs">
        <button :aria-pressed="view === 'pretty'" @click="view = 'pretty'">响应体</button>
        <button :aria-pressed="view === 'raw'" @click="view = 'raw'">原始内容</button>
        <button :aria-pressed="view === 'headers'" @click="view = 'headers'">
          响应头 <span class="num">{{ res.headers.length }}</span>
        </button>
        <button data-api-results-tab :aria-pressed="view === 'tests'" @click="view = 'tests'">
          测试结果<span v-if="hasResults" class="score" :class="failed ? 'fail' : 'pass'">{{ tab.results.length - failed }}/{{ tab.results.length }}</span>
        </button>
        <button class="ml-auto" title="复制当前内容" :disabled="!text" aria-label="复制当前内容" @click="copy"><Check v-if="copied" /><Copy v-else /></button>
        <button :disabled="!text" title="导出当前内容" aria-label="导出当前内容" @click="download"><Download /></button>
      </nav>
      <div v-if="res.truncated || res.binary" class="px-4 py-1 api-hint">{{ res.truncated ? "响应已截断，仅保留前 4 MiB。" : "" }}{{ res.binary ? "二进制内容以 Base64 显示。" : "" }}</div>
      <div v-if="view === 'tests'" class="checks" data-api-test-results>
        <div class="test-heading">
          <strong v-if="hasResults" role="status" :class="failed ? 'fail' : 'pass'">{{ changed ? "上次校验 · " : "" }}{{ tab.results.length - failed }} 项通过 · {{ failed }} 项失败</strong>
          <span v-if="changed" class="api-hint">规则已修改，请重新校验上次响应。</span>
          <span v-else-if="!hasResults" class="api-hint">本次未配置测试。</span>
          <button v-if="!hasResults" class="api-btn" @click="tab.panel = 'tests'">设置测试</button>
          <button v-if="tab.panel !== 'tests' && (configuredTests(tab.request) || hasResults)" class="api-btn" title="不发送请求，重新校验上次响应" @click="$emit('retest')"><RotateCw />重新校验</button>
        </div>
        <div v-for="(test, i) in tab.results" :key="i" class="test-row" data-api-test-result :data-passed="test.passed">
          <span v-if="test.passed" class="pass"><CircleCheck />通过</span>
          <span v-else class="fail"><CircleX />失败</span>
          <strong>{{ test.name }}</strong
          ><span class="detail">{{ test.message }}</span>
        </div>
      </div>
      <pre v-else class="result" data-api-response tabindex="0"><template v-if="tokens"><span v-for="(token,i) in tokens" :key="i" :class="token.tone">{{token.text}}</span></template><template v-else>{{ text || '（空）' }}</template></pre>
    </template>
    <div v-else-if="!tab.error && !tab.request.importWarnings?.length" class="waiting">
      <Inbox />
      <template v-if="live">连接后在此查看实时消息</template>
      <span v-else>填写地址后点击「发送」，或按 <kbd>Ctrl</kbd> + <kbd>Enter</kbd></span>
    </div>
  </section>
</template>
<style scoped>
.checks {
  overflow: auto;
  flex: 1;
  padding: 4px 16px 12px;
  user-select: text;
}
.test-heading,
.test-row,
.test-row > span {
  display: flex;
  align-items: center;
  gap: 5px;
}
.test-heading {
  min-height: 36px;
  gap: 14px;
  flex-wrap: wrap;
}
.test-heading .api-btn {
  color: var(--api-blue);
}
.test-row {
  display: grid;
  grid-template-columns: 56px minmax(120px, 1fr) 1.8fr;
  min-height: 34px;
  padding: 6px 0;
  overflow-wrap: anywhere;
  border-top: 1px solid var(--border);
}
.test-row strong {
  font-weight: 500;
}
.test-row .detail {
  color: var(--muted-foreground);
}
.score {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--api-surface);
}
.fail {
  color: var(--destructive);
}
.pass {
  color: var(--api-green);
}
.review {
  overflow: auto;
  padding: 12px 16px;
  line-height: 1.8;
}
.review strong {
  color: var(--destructive);
}
.review .api-btn {
  margin-top: 6px;
  color: var(--api-blue);
  border: 1px solid var(--api-border);
}
.api-response {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
header {
  display: flex;
  gap: 16px;
  align-items: center;
  padding: 0 16px;
  min-height: 36px;
  background: var(--api-surface);
  border-bottom: 1px solid var(--border);
}
header span,
.feedback {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--muted-foreground);
  font-variant-numeric: tabular-nums;
}
header [data-api-status] {
  font-weight: 600;
  color: var(--api-blue);
}
header .success-response {
  color: var(--api-green);
}
header :is(.critical-error-response, .server-error-response),
.feedback {
  color: var(--destructive);
}
.feedback {
  margin: 12px 16px;
  overflow: auto;
  overflow-wrap: anywhere;
}
.result,
.messages {
  overflow: auto;
  user-select: text;
  cursor: text;
  padding: 12px 16px;
  flex: 1;
}
pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 13px/1.6 var(--font-mono, monospace);
}
.messages > div {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 6px;
  border-bottom: 1px solid var(--border);
}
.result .key {
  color: var(--api-blue);
}
.result .string {
  color: var(--api-green);
}
.result .number {
  color: var(--api-amber);
}
.result .literal {
  color: var(--api-purple);
}
.messages b,
time {
  flex: none;
  color: var(--muted-foreground);
}
.messages .in {
  color: var(--api-green);
}
.messages .out {
  color: var(--api-blue);
}
.waiting {
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--muted-foreground);
  padding: 10px;
}
.waiting svg {
  height: 32px;
  width: 32px;
  stroke-width: 1.35;
  color: var(--api-blue);
  opacity: 0.75;
}
kbd {
  font: 11px var(--font-mono, monospace);
  border: 1px solid var(--border);
  background: var(--api-surface);
  padding: 2px 4px;
  border-radius: 4px;
}
</style>
