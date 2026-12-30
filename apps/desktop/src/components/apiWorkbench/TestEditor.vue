<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { Code2, ListChecks, Plus, RotateCw, Trash2 } from "@lucide/vue";
import { allowedOperators, assertionOperators, assertionTargets, maxAssertions, maxTestScriptLength, type ApiAssertion } from "@/lib/apiWorkbench/model";
import { configuredTests, createAssertion, jsonTypes, needsExpected, type Target } from "@/lib/apiWorkbench/assertions";
import type { RequestTab } from "@/lib/apiWorkbench/useRequests";

const props = defineProps<{ tab: RequestTab; problem?: string | null }>();
defineEmits<{ retest: [] }>();
const request = computed(() => props.tab.request);
const rows = computed(() => request.value.assertions ?? []);
const showScript = ref(!!request.value.testScript && !rows.value.length);
const source = computed({
  get: () => request.value.testScript ?? "",
  set: (value: string) => {
    request.value.testScript = value;
  },
});
const templates = {
  状态码: 'pm.test("状态码为 200", function () {\n  pm.response.to.have.status(200);\n});',
  响应时间: 'pm.test("耗时小于 1 秒", () => {\n  pm.expect(pm.response.responseTime).to.be.below(1000);\n});',
  响应头: 'pm.test("返回 JSON", () => {\n  pm.expect(pm.response.headers.get("Content-Type")).to.include("application/json");\n});',
  "JSON 字段": 'pm.test("业务状态正常", () => {\n  const data = pm.response.json();\n  pm.expect(data.code).to.eql(0);\n});',
};
const quick: [Target, string][] = [
  ["status", "状态码 200"],
  ["time", "耗时 < 1 秒"],
  ["validJson", "有效 JSON"],
  ["json", "JSON 字段"],
];
const list = ref<HTMLElement>();
const editor = ref<HTMLTextAreaElement>();
function insert(snippet: string) {
  source.value = (source.value ? source.value.trimEnd() + "\n\n" : "") + snippet;
  void nextTick(() => {
    if (editor.value) {
      editor.value.focus();
      editor.value.setSelectionRange(source.value.length, source.value.length);
      editor.value.scrollTop = editor.value.scrollHeight;
    }
  });
}
function add(target: Target) {
  if (rows.value.length >= maxAssertions) return;
  request.value.assertions = [...rows.value, createAssertion(target)];
  void nextTick(() => list.value?.lastElementChild?.scrollIntoView?.({ block: "nearest" }));
}
function changeTarget(row: ApiAssertion, event: Event) {
  Object.assign(row, createAssertion((event.target as HTMLSelectElement).value as Target), { active: row.active });
}
function changeOperator(row: ApiAssertion, event: Event) {
  const next = (event.target as HTMLSelectElement).value as ApiAssertion["operator"];
  if (next === "type") row.expected = "string";
  else if (row.operator === "type") row.expected = "";
  row.operator = next;
}
</script>

<template>
  <div class="tests" data-api-tests>
    <div class="test-nav">
      <button class="api-btn" :aria-pressed="!showScript" @click="showScript = false">
        <ListChecks />可视化断言 <span v-if="rows.length">{{ rows.filter((r) => r.active).length }}</span>
      </button>
      <button class="api-btn" :aria-pressed="showScript" @click="showScript = true"><Code2 />Postman 脚本 <span v-if="source.trim()" :class="problem ? 'warn' : 'ok'">●</span></button>
      <button v-if="tab.response" class="api-btn rerun" title="按当前规则和环境检查上次响应，不重新发送请求" :disabled="!configuredTests(request) && !tab.results.length" @click="$emit('retest')"><RotateCw />重新校验</button>
    </div>
    <template v-if="!showScript">
      <div v-if="!rows.length" class="quick">
        <p>添加断言后，每次发送都会自动检查响应。</p>
        <div class="flex flex-wrap gap-2">
          <button v-for="[target, label] of quick" :key="target" class="api-btn" :data-api-preset="target" @click="add(target)"><Plus />{{ label }}</button>
        </div>
      </div>
      <div v-else ref="list" class="rules">
        <div v-for="(row, i) of rows" :key="i" class="rule" data-api-assertion>
          <input v-model="row.active" type="checkbox" :aria-label="'启用断言' + (i + 1)" />
          <select :value="row.target" :aria-label="'断言目标' + (i + 1)" @change="changeTarget(row, $event)">
            <option v-for="(label, key) of assertionTargets" :key="key" :value="key">{{ label }}</option>
          </select>
          <input v-if="row.target === 'json' || row.target === 'header'" v-model="row.path" :aria-label="'字段路径' + (i + 1)" maxlength="512" :placeholder="row.target === 'json' ? 'data.items[0].id' : 'Content-Type'" spellcheck="false" />
          <select v-if="row.target !== 'validJson'" :value="row.operator" :aria-label="'判断条件' + (i + 1)" @change="changeOperator(row, $event)">
            <option v-for="op of allowedOperators[row.target]" :key="op" :value="op">{{ assertionOperators[op] }}</option>
          </select>
          <select v-if="row.operator === 'type'" v-model="row.expected" :aria-label="'预期类型' + (i + 1)">
            <option v-for="(label, key) of jsonTypes" :key="key" :value="key">{{ label }}</option>
          </select>
          <input v-else-if="needsExpected(row.operator)" v-model="row.expected" :aria-label="'预期值' + (i + 1)" maxlength="4096" placeholder="预期值或变量" spellcheck="false" />
          <span v-else-if="row.target === 'validJson'" class="api-hint">响应正文能解析为 JSON</span>
          <button class="api-btn" :aria-label="'删除断言' + (i + 1)" title="删除断言" @click="rows.splice(i, 1)"><Trash2 /></button>
        </div>
      </div>
      <div class="append">
        <button class="api-btn" :disabled="rows.length >= maxAssertions" @click="add('status')"><Plus />添加断言</button>
        <span v-if="rows.length" class="api-hint">发送时校验，保存后可在集合中运行</span>
      </div>
    </template>
    <template v-else>
      <div class="snippets">
        <span class="api-hint">插入示例</span>
        <button v-for="(snippet, key) in templates" :key="key" class="api-btn" :disabled="source.length + snippet.length + 2 > maxTestScriptLength" @click="insert(snippet)">{{ key }}</button>
      </div>
      <textarea ref="editor" v-model="source" data-api-script :maxlength="maxTestScriptLength" spellcheck="false" aria-label="Postman 响应测试脚本" :placeholder="templates['状态码']"></textarea>
      <p v-if="problem" role="alert" class="warn">{{ problem }}</p>
      <p v-else class="api-hint">支持常用 pm.test、pm.expect、pm.response 和 pm.environment.get。仅解析断言，不能运行任意 JavaScript。</p>
    </template>
  </div>
</template>

<style scoped>
.tests {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  height: 100%;
  gap: 8px;
}
.test-nav,
.snippets,
.append,
.rule {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.test-nav .rerun {
  margin-left: auto;
  color: var(--api-blue);
  border: 1px solid var(--api-border);
}
.test-nav span {
  font-size: 11px;
}
.quick {
  display: grid;
  gap: 10px;
  padding: 12px;
  background: var(--api-surface);
  border: 1px solid var(--api-border);
  border-radius: 6px;
}
.quick .api-btn {
  border: 1px solid var(--api-border);
  background: var(--background);
  color: var(--api-blue);
}
.rule {
  padding: 6px 0;
  border-bottom: 1px solid var(--border);
}
.rule:first-child {
  padding-top: 0;
}
.rule .api-btn {
  margin-left: auto;
  color: var(--muted-foreground);
}
.rule .api-btn:hover {
  color: var(--destructive);
}
.rule input[type="checkbox"] {
  accent-color: var(--api-solid);
  margin-inline: 5px;
}
.rule input:not([type="checkbox"]),
.rule select,
textarea {
  min-width: 0;
  height: 30px;
  background: var(--background);
  border-radius: 5px;
  border: 1px solid var(--api-border);
  padding: 0 7px;
}
.rule input:not([type="checkbox"]) {
  flex: 1 0 100px;
}
.rule select:first-of-type {
  width: 118px;
}
.append .api-btn,
.snippets .api-btn {
  color: var(--api-blue);
}
.snippets {
  gap: 3px;
}
textarea {
  font: 13px/1.5 var(--font-mono, monospace);
  resize: vertical;
  padding: 8px;
  min-height: 100px;
  flex: 1 0 auto;
}
.warn {
  color: var(--destructive);
}
.ok {
  color: var(--api-green);
}
</style>
