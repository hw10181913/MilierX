<script setup lang="ts">
import { computed } from "vue";
import { Braces, ChevronRight, LoaderCircle, Plug, Send, Square } from "@lucide/vue";
import { contentTypes, methods } from "@/lib/apiWorkbench/model";
import { addressText, editAddress, parameterRows, updateParameters } from "@/lib/apiWorkbench/address";
import { indentJson } from "@/lib/apiWorkbench/json";
import { inspectPostmanTests } from "@/lib/apiWorkbench/postmanScript";
import { parseJson } from "@/lib/apiWorkbench/request";
import type { RequestTab } from "@/lib/apiWorkbench/useRequests";
import PairEditor from "./PairEditor.vue";
import TestEditor from "./TestEditor.vue";

const props = defineProps<{ tab: RequestTab }>();
const emit = defineEmits<{ run: []; message: []; retest: [] }>();
const r = computed(() => props.tab.request);
const address = computed({ get: () => addressText(r.value), set: (url: string) => editAddress(r.value, url) });
const parameters = computed({ get: () => parameterRows(r.value), set: (rows) => updateParameters(r.value, rows) });
const live = computed(() => ["websocket", "sse"].includes(r.value.kind));
const busy = computed(() => !!props.tab.pending || props.tab.state !== "closed");
const hasBody = computed(() => !["GET", "HEAD"].includes(r.value.method));
const script = computed(() => (r.value.testScript?.trim() ? inspectPostmanTests(r.value.testScript) : null));
const sections = computed(() => {
  const count = (rows: { active: boolean; key: string }[]) => rows.filter((p) => p.active && p.key.trim()).length;
  const params = { key: "params", name: "参数", count: count(parameters.value) };
  if (live.value) return [{ key: "stream", name: r.value.kind === "websocket" ? "消息" : "事件" }, params];
  const sections = r.value.kind === "graphql" ? [{ key: "query", name: "查询" }, { key: "variables", name: "变量" }, params] : [params, ...(hasBody.value ? [{ key: "body", name: "请求体" }] : [])];
  return [
    ...sections,
    { key: "headers", name: "请求头", count: count(r.value.headers) },
    { key: "auth", name: "认证", count: r.value.authType === "none" ? 0 : 1 },
    { key: "tests", name: "测试", count: script.value?.error ? "!" : (r.value.assertions?.filter((a) => a.active).length ?? 0) + (script.value?.count ?? 0) },
    { key: "timeout", name: "超时" },
  ];
});
const panel = computed(() => (sections.value.some((s) => s.key === props.tab.panel) ? props.tab.panel : sections.value[0].key));
function format(field: "body" | "variables") {
  try {
    parseJson(r.value[field], "内容");
    r.value[field] = indentJson(r.value[field]);
    props.tab.error = "";
  } catch (e) {
    props.tab.error = (e as Error).message;
  }
}
</script>

<template>
  <div class="request-editor">
    <form class="address" @submit.prevent="emit('run')">
      <select v-if="r.kind === 'rest'" v-model="r.method" aria-label="请求方法" data-api-method :class="'method ' + r.method">
        <option v-for="method in methods" :key="method" :value="method">{{ method }}</option>
      </select>
      <span v-else class="method" :class="r.kind === 'graphql' ? 'GQL' : 'WS'">{{ r.kind === "graphql" ? "POST" : r.kind === "websocket" ? "WS" : "SSE" }}</span>
      <input v-model="address" maxlength="16384" aria-label="接口地址" data-api-url autocomplete="off" spellcheck="false" :disabled="live && busy" :placeholder="r.kind === 'websocket' ? 'wss:// 服务器地址' : '输入接口地址，或使用 {{baseUrl}}/path'" />
      <button type="submit" class="send" :disabled="!!r.importWarnings?.length" data-api-send :class="{ cancel: busy }">
        <Square v-if="busy" /><Plug v-else-if="live" /><Send v-else />
        {{ busy ? (tab.state === "connected" ? "断开" : "取消") : live ? "连接" : "发送" }}
      </button>
    </form>
    <div class="api-tabs" aria-label="请求选项">
      <button v-for="s of sections" :key="s.key" :data-api-panel="s.key" :aria-pressed="panel === s.key" @click="tab.panel = s.key">
        {{ s.name }}<span v-if="'count' in s && s.count" class="num">{{ s.count }}</span>
      </button>
      <span v-if="busy" class="api-hint ml-auto inline-flex items-center gap-1 pr-3"><LoaderCircle v-if="tab.state !== 'connected'" class="animate-spin" />{{ tab.state === "connected" ? "已连接" : live ? "连接中" : "请求中" }}</span>
    </div>
    <div class="contents-pane">
      <PairEditor v-if="panel === 'params'" :key="'params'" v-model="parameters" label="参数" />
      <PairEditor v-else-if="panel === 'headers'" :key="'headers'" v-model="r.headers" label="请求头" headers />
      <div v-else-if="panel === 'query'" class="editing">
        <textarea v-model="r.body" data-api-query spellcheck="false" aria-label="GraphQL 查询" placeholder="query { … }"></textarea>
      </div>
      <div v-else-if="panel === 'variables'" class="editing">
        <button class="api-btn" @click="format('variables')"><Braces />格式化 JSON</button>
        <textarea v-model="r.variables" spellcheck="false" aria-label="GraphQL 变量" placeholder="{}"></textarea>
      </div>
      <div v-else-if="panel === 'body'" class="editing">
        <div class="flex items-center gap-1">
          <button v-for="(label, id) in contentTypes" :key="id" class="api-btn" :aria-pressed="r.bodyType === id" @click="r.bodyType = id">{{ label }}</button>
          <button v-if="r.bodyType === 'json'" class="api-btn ml-auto" @click="format('body')"><Braces />格式化</button>
        </div>
        <PairEditor v-if="r.bodyType === 'form'" v-model="r.form" label="表单字段" />
        <textarea v-else-if="r.bodyType !== 'none'" v-model="r.body" data-api-body spellcheck="false" aria-label="请求体" :placeholder="'输入 ' + contentTypes[r.bodyType] + ' 内容'"></textarea>
        <p v-else class="api-hint">当前请求不发送正文。选择上方格式即可编辑请求体。</p>
      </div>
      <div v-else-if="panel === 'auth'" class="fields">
        <label
          >认证方式<select v-model="r.authType">
            <option value="none">无需认证</option>
            <option value="bearer">Bearer Token</option>
            <option value="basic">Basic Auth</option>
            <option value="api-key">API Key</option>
          </select></label
        >
        <template v-if="r.authType === 'basic'">
          <label>用户名<input v-model="r.username" autocomplete="off" /></label>
          <label>密码<input v-model="r.password" type="password" autocomplete="new-password" /></label>
        </template>
        <template v-else-if="r.authType !== 'none'">
          <label v-if="r.authType === 'api-key'">请求头名称<input v-model="r.authKey" /></label>
          <label>{{ r.authType === "bearer" ? "令牌" : "API Key" }}<input v-model="r.authValue" type="password" autocomplete="new-password" placeholder="直接填写或引用 <<token>>" /></label>
        </template>
        <p class="api-hint">认证密码和令牌仅用于本次会话。同名请求头优先。</p>
      </div>
      <TestEditor v-else-if="panel === 'tests'" :tab="tab" :problem="script?.error" @retest="emit('retest')" />
      <div v-else-if="panel === 'timeout'" class="fields">
        <label>请求超时（毫秒）<input :value="r.timeoutMs ?? 30000" @input="r.timeoutMs = Number(($event.target as HTMLInputElement).value)" type="number" min="1" max="120000" /></label>
        <p class="api-hint">默认 30 秒，最长 120 秒，保存请求时一并记住。客户端不会自动跟随重定向。</p>
      </div>
      <div v-else-if="panel === 'stream'" class="editing">
        <template v-if="r.kind === 'websocket'">
          <div class="fields">
            <label>子协议<input v-model="r.protocols" :disabled="busy" placeholder="可选，多个子协议用英文逗号分隔" /></label>
          </div>
          <textarea v-model="tab.message" spellcheck="false" aria-label="WebSocket 消息" placeholder="输入要发送的消息"></textarea>
          <button class="api-btn" :disabled="tab.state !== 'connected' || !tab.message" @click="emit('message')"><ChevronRight />发送消息</button>
        </template>
        <div v-else class="fields">
          <label>监听事件<input v-model="r.eventName" :disabled="busy" placeholder="message" /></label>
          <p class="api-hint">使用浏览器 EventSource，服务端需要允许跨域访问。</p>
        </div>
      </div>
    </div>
  </div>
</template>
<style scoped>
.request-editor {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}
.address {
  display: flex;
  align-items: stretch;
  margin: 2px 16px 8px;
  min-height: 39px;
  border: 1px solid var(--api-border);
  border-radius: 6px;
  background: var(--background);
}
.address:focus-within {
  border-color: var(--api-blue);
  box-shadow: 0 0 0 2px var(--api-tint);
}
.address .method {
  display: flex;
  align-items: center;
  justify-content: center;
  border-right: 1px solid var(--api-border);
  background: var(--api-surface);
  min-width: 74px;
  padding: 0 10px;
  border-radius: 5px 0 0 5px;
  font: 600 13px var(--font-mono, monospace);
}
.address input {
  height: 37px;
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, monospace);
  padding: 0 11px;
  font-size: 13px;
  outline: none;
}
.send {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin: -1px;
  width: 94px;
  border-radius: 0 6px 6px 0;
  color: var(--api-on);
  background: var(--api-solid);
  font-size: 13px;
  font-weight: 600;
}
.send:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.send:hover {
  filter: brightness(1.08);
}
.send.cancel {
  background: var(--destructive);
  color: white;
}
.contents-pane {
  overflow: auto;
  flex: 1;
  padding: 12px 16px;
  min-height: 0;
}
.editing {
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: 100%;
}
.editing > button {
  align-self: flex-start;
}
.editing textarea {
  flex: 1;
  min-height: 68px;
  border: 1px solid var(--api-border);
  border-radius: 5px;
  resize: none;
  padding: 8px 12px;
  font: 13px/1.6 var(--font-mono, monospace);
  tab-size: 2;
}
.fields {
  display: grid;
  gap: 10px;
  max-width: 590px;
}
.fields label {
  display: grid;
  align-items: center;
  grid-template-columns: 110px 1fr;
  gap: 8px;
}
.fields :is(input, select) {
  min-width: 0;
  background: var(--background);
  border: 1px solid var(--api-border);
  border-radius: 5px;
  height: 31px;
  padding: 0 8px;
}
</style>
