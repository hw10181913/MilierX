<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { ArrowDown, ArrowUp, Check, ChevronRight, Download, Play, Square, X } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/composables/useToast";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { configuredTests } from "@/lib/apiWorkbench/assertions";
import { exportRunReport, previewRequest, reasonLabels, resultLabels, runCollection, summarize, type RunResult } from "@/lib/apiWorkbench/runner";
import type { ApiEnvironment, ApiRequest } from "@/lib/apiWorkbench/model";

const props = defineProps<{ open: boolean; requests: ApiRequest[]; environments: ApiEnvironment[]; environmentId: string; initialFolder?: string }>();
const emit = defineEmits<{ "update:open": [value: boolean] }>();
const { toast } = useToast();
const mode = ref<"setup" | "report">("setup");
const envId = ref("");
const folder = ref<string | null>(null);
const order = shallowRef<ApiRequest[]>([]);
const excluded = ref(new Set<string>());
const override = ref<number | "">("");
const stopOnFailure = ref(false);
const confirmed = ref(false);
const controller = shallowRef<AbortController>();
const running = computed(() => !!controller.value);
const cancelling = ref(false);
const error = ref("");
const exporting = ref(false);
const results = shallowRef<RunResult[]>([]);
const startedAt = ref("");
const summary = computed(() => summarize(results.value));
const finished = computed(() => results.value.length - summary.value.running - summary.value.queued);
const variables = computed(() => props.environments.find((e) => e.id === envId.value)?.values ?? []);
const timeoutOK = computed(() => override.value === "" || (Number.isInteger(override.value) && override.value > 0 && override.value <= 120000));
const folders = computed(() => {
  const paths = new Set<string>();
  for (const { folder: path } of order.value) {
    if (paths.has(path)) continue;
    // Include implicit parents of imported collections. Escaped slashes are part of a name.
    for (let i = 0; i < Math.min(path.length, 512); i++) {
      if (path[i] === "\\") i++;
      else if (i && path[i] === "/") paths.add(path.slice(0, i));
    }
    paths.add(path);
  }
  return Array.from(paths);
});
const preview = computed(() => {
  if (!props.open || mode.value !== "setup") return [];
  const timeout = override.value !== "" && timeoutOK.value ? override.value : undefined;
  return order.value.filter((r) => folder.value === null || r.folder === folder.value || (!!folder.value && r.folder.startsWith(folder.value + "/"))).map((r) => previewRequest(r, variables.value, timeout));
});
const valid = computed(() => preview.value.filter((p) => !p.issue));
const selected = computed(() => valid.value.filter((p) => !excluded.value.has(p.request.id)));
const writes = computed(() => selected.value.filter((p) => p.changesData).length);
const ready = computed(() => !!selected.value.length && timeoutOK.value && (!writes.value || confirmed.value) && !running.value);
watch(
  selected,
  () => {
    confirmed.value = false;
  },
  { flush: "sync" },
);

function load(clearSelection = false) {
  order.value = props.requests.filter((r) => r.kind === "rest" || r.kind === "graphql");
  excluded.value = new Set(clearSelection ? order.value.map((r) => r.id) : []);
  folder.value = props.initialFolder !== undefined && folders.value.includes(props.initialFolder) ? props.initialFolder : null;
  envId.value = props.environments.some((e) => e.id === props.environmentId) ? props.environmentId : "";
  confirmed.value = false;
  error.value = "";
}
watch(
  () => props.open,
  (visible) => {
    if (!visible) {
      controller.value?.abort();
      order.value = [];
      return;
    }
    if (!running.value) {
      mode.value = "setup";
      load();
    }
  },
  { immediate: true },
);
watch([() => props.requests, () => props.environments, () => props.open], ([, , open], [, , wasOpen]) => {
  if (open && wasOpen) {
    load(true);
    error.value = "保存的请求或环境已更新，下一次运行前请重新勾选。";
  }
});
onBeforeUnmount(() => controller.value?.abort());
function selectAll() {
  const all = selected.value.length === valid.value.length;
  for (const { request } of valid.value) {
    if (all) excluded.value.add(request.id);
    else excluded.value.delete(request.id);
  }
}
function move(index: number, direction: number) {
  const ordered = order.value.slice();
  const from = ordered.indexOf(preview.value[index].request);
  const to = ordered.indexOf(preview.value[index + direction].request);
  [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
  order.value = ordered;
}
async function start() {
  if (!ready.value) return;
  const plan = selected.value;
  const approved = confirmed.value;
  error.value = "";
  cancelling.value = false;
  mode.value = "report";
  startedAt.value = new Date().toISOString();
  controller.value = new AbortController();
  try {
    await runCollection(plan, variables.value, {
      signal: controller.value.signal,
      confirmed: approved,
      stopOnFailure: stopOnFailure.value,
      update: (rows) => {
        results.value = rows;
      },
    });
  } catch {
    error.value = "无法运行，请检查已保存的请求和变量。";
  } finally {
    controller.value = undefined;
  }
}
function cancel() {
  cancelling.value = true;
  controller.value?.abort();
}
async function download() {
  exporting.value = true;
  error.value = "";
  try {
    const name = "MilierX-API-" + startedAt.value.replace(/[:.]/g, "-") + ".json";
    if (await saveTextFile(exportRunReport(results.value, startedAt.value), name, "集合测试报告", "json")) toast("已导出脱敏报告");
  } catch {
    error.value = "报告导出失败，请检查保存位置。";
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <Dialog
    :open="open"
    @update:open="
      (value) => {
        if (!running && !exporting) emit('update:open', value);
      }
    "
  >
    <DialogContent v-if="open" data-api-runner class="runner max-w-[860px] gap-3 overflow-y-auto" :show-close-button="!running && !exporting">
      <DialogHeader>
        <DialogTitle>集合运行</DialogTitle>
        <DialogDescription>按顺序发送已保存的 REST 和 GraphQL 请求。每项执行一次，未保存的更改不参与运行。</DialogDescription>
      </DialogHeader>
      <div class="switcher" v-if="results.length && !running">
        <button :aria-pressed="mode === 'setup'" :disabled="exporting" @click="mode = 'setup'">运行配置</button>
        <button :aria-pressed="mode === 'report'" @click="mode = 'report'">上次结果</button>
      </div>

      <template v-if="mode === 'setup'">
        <div class="options">
          <label
            >集合目录
            <select v-model="folder" aria-label="集合目录">
              <option :value="null">全部目录</option>
              <option v-for="f in folders" :key="f" :value="f">{{ f || "未分组" }}</option>
            </select>
          </label>
          <label
            >运行环境
            <select v-model="envId" aria-label="运行环境">
              <option value="">无环境</option>
              <option v-for="env in environments" :key="env.id" :value="env.id">{{ env.name }}</option>
            </select>
          </label>
          <label
            >单项超时（毫秒）
            <input type="number" v-model.number="override" min="1" max="120000" aria-label="单项超时（毫秒）" placeholder="沿用请求设置" />
          </label>
          <label class="check"><input type="checkbox" v-model="stopOnFailure" />失败即停止</label>
        </div>
        <p v-if="!timeoutOK" class="text-destructive" role="alert">请输入 1 到 120000 之间的整数，或留空沿用请求设置。</p>
        <div class="list">
          <div class="row heading">
            <input type="checkbox" aria-label="全选有效请求" :checked="!!valid.length && selected.length === valid.length" :indeterminate="!!selected.length && selected.length < valid.length" :disabled="!valid.length" @change="selectAll" />
            <span>方法</span><span>请求与目标地址</span><span>测试</span><span>顺序</span>
          </div>
          <p v-if="!preview.length" class="p-6 text-center text-muted-foreground">请先在接口工作台保存或导入 REST 或 GraphQL 请求。</p>
          <div class="row" v-for="(item, i) in preview" :key="item.request.id" data-runner-row>
            <input type="checkbox" :aria-label="'选择 ' + item.request.name" :disabled="!!item.issue" :checked="!item.issue && !excluded.has(item.request.id)" @change="excluded.has(item.request.id) ? excluded.delete(item.request.id) : excluded.add(item.request.id)" />
            <span class="font-mono font-semibold" :class="item.changesData ? 'write' : 'read'">{{ item.request.kind === "graphql" ? "GQL" : item.method }}</span>
            <div class="min-w-0">
              <div class="truncate font-medium" :title="item.request.name">{{ item.request.name }}</div>
              <p v-if="item.issue" class="issue text-destructive">{{ item.issue }}</p>
              <p v-else class="truncate font-mono text-muted-foreground" :title="item.target">{{ item.target }}</p>
            </div>
            <span class="text-muted-foreground">{{ configuredTests(item.request) ? "已配置" : "未配置" }}</span>
            <div class="flex">
              <Button variant="ghost" size="icon-xs" :disabled="i === 0" :aria-label="'上移 ' + item.request.name" @click="move(i, -1)"><ArrowUp /></Button>
              <Button variant="ghost" size="icon-xs" :disabled="i === preview.length - 1" :aria-label="'下移 ' + item.request.name" @click="move(i, 1)"><ArrowDown /></Button>
            </div>
          </div>
        </div>
        <div class="flex flex-wrap justify-between gap-1 text-muted-foreground">
          <span
            >已选 {{ selected.length }} / {{ preview.length }} 项<span v-if="preview.length !== valid.length">，{{ preview.length - valid.length }} 项配置不完整，不会发送</span></span
          >
          <span>请求地址隐藏查询参数值</span>
        </div>
        <label class="check warning" v-if="writes">
          <input type="checkbox" v-model="confirmed" data-runner-confirm aria-label="确认发送可能变更数据的请求" />
          确认发送可能变更数据的请求（{{ writes }} 项）。中止运行不会回滚已提交的操作。
        </label>
      </template>
      <template v-else>
        <div class="summary" role="status">
          <strong>{{ running ? "正在运行" : cancelling ? "已取消" : "运行结束" }} · {{ finished }} / {{ results.length }}</strong>
          <span class="read">通过 {{ summary.passed }}</span>
          <span class="text-destructive">失败 {{ summary.failed }}</span>
          <span>未配置断言 {{ summary.untested }}</span>
          <span>取消或跳过 {{ summary.cancelled + summary.skipped }}</span>
          <span class="ml-auto">断言通过 {{ summary.testsPassed }} / {{ summary.tests }}</span>
        </div>
        <progress :value="finished" :max="results.length || 1" aria-label="集合运行进度"></progress>
        <div class="list">
          <div class="report-row heading"><span>序号</span><span>请求</span><span>HTTP</span><span>耗时</span><span>断言</span><span>结果</span></div>
          <details v-for="(result, i) in results" :key="i" :open="result.state === 'failed'" data-runner-result :data-state="result.state">
            <summary class="report-row">
              <span class="text-muted-foreground">{{ i + 1 }}</span>
              <span class="truncate" :title="result.name"
                ><b class="mr-2 font-mono">{{ result.method }}</b
                >{{ result.name }}</span
              >
              <span :class="{ 'text-destructive': result.status && result.status >= 400 }">{{ result.status ?? "—" }}</span>
              <span>{{ result.durationMs === undefined ? "—" : result.durationMs + " ms" }}</span>
              <span>{{ result.tests.length ? result.tests.filter((t) => t.passed).length + "/" + result.tests.length : "—" }}</span>
              <span class="outcome" :class="{ read: result.state === 'passed', 'text-destructive': result.state === 'failed' }">{{ resultLabels[result.state] }}<ChevronRight /></span>
            </summary>
            <div class="checks">
              <p v-if="result.reason">{{ reasonLabels[result.reason] }}</p>
              <p v-else-if="!result.tests.length" class="text-muted-foreground">{{ resultLabels[result.state] }}</p>
              <p v-for="(test, j) in result.tests" :key="j">
                <Check v-if="test.passed" class="read" aria-label="通过" /><X v-else class="text-destructive" aria-label="失败" /><span
                  >{{ test.name }}<span v-if="test.message" class="ml-2 text-muted-foreground">{{ test.message }}</span></span
                >
              </p>
            </div>
          </details>
        </div>
        <p class="text-muted-foreground">{{ new Date(startedAt).toLocaleString() }} 开始。报告按序号列出结果，不含名称、地址、正文或变量值。</p>
      </template>

      <p v-if="error" class="text-destructive" role="alert">{{ error }}</p>
      <DialogFooter class="py-3">
        <Button v-if="running" data-runner-stop :disabled="cancelling" variant="destructive" @click="cancel">{{ cancelling ? "正在停止…" : "停止运行" }}<Square /></Button>
        <template v-else>
          <Button variant="outline" :disabled="exporting" @click="emit('update:open', false)">关闭</Button>
          <Button v-if="mode === 'setup'" :disabled="!ready" data-runner-start @click="start"><Play />开始运行</Button>
          <Button v-else data-runner-export :disabled="!results.length || exporting" @click="download"><Download />导出报告</Button>
        </template>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.runner {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.options {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) 142px auto;
  gap: 12px;
  align-items: end;
}
.options label:not(.check) {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.options select,
.options input[type="number"] {
  height: 31px;
  padding: 4px 7px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--background);
  min-width: 0;
  text-overflow: ellipsis;
}
.runner :is(button, select, summary, input[type="checkbox"]):not(:disabled) {
  cursor: pointer;
}
.check,
.summary,
.outcome,
.checks p,
.switcher {
  display: flex;
  align-items: center;
  gap: 7px;
}
.check {
  min-height: 31px;
}
.warning {
  background: color-mix(in srgb, var(--background) 90%, #d8922d);
  padding: 7px 10px;
  border-radius: 5px;
}
.list {
  border: 1px solid var(--border);
  border-radius: 6px;
  max-height: min(45vh, 390px);
  overflow: auto;
  min-height: 88px;
}
.row,
.report-row {
  display: grid;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  grid-template-columns: 18px 54px minmax(0, 1fr) 50px 48px;
}
.row:not(.heading),
details {
  border-top: 1px solid var(--border);
}
.row p,
.checks p {
  user-select: text;
  overflow-wrap: anywhere;
}
.report-row {
  grid-template-columns: 34px minmax(0, 1fr) 50px 76px 62px 92px;
  min-width: 492px;
}
.heading {
  background: var(--muted);
  color: var(--muted-foreground);
  position: sticky;
  top: 0;
  z-index: 1;
}
.row:not(.heading):hover,
summary:hover,
.checks {
  background: color-mix(in srgb, var(--background) 55%, var(--muted));
}
.summary {
  gap: 8px 15px;
  flex-wrap: wrap;
}
progress {
  width: 100%;
  height: 5px;
  accent-color: var(--primary);
}
summary {
  list-style: none;
}
.outcome {
  justify-content: space-between;
}
.switcher {
  border-bottom: 1px solid var(--border);
}
.switcher button {
  padding: 4px 10px 8px;
  border-bottom: 2px solid transparent;
  color: var(--muted-foreground);
}
.switcher button[aria-pressed="true"] {
  color: var(--foreground);
  border-color: var(--primary);
  font-weight: 600;
}
.checks {
  padding: 5px 12px 5px 54px;
}
.checks p {
  margin: 4px 0;
  align-items: baseline;
}
.checks svg,
.outcome svg {
  width: 14px;
  height: 14px;
  flex: none;
}
details[open] .outcome svg {
  transform: rotate(90deg);
}
.read {
  color: #087862;
}
.write {
  color: #a55a06;
}
.dark .read {
  color: #5de3b7;
}
.dark .write {
  color: #ffc06c;
}
@media (max-width: 660px) {
  .options {
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .list {
    max-height: 36vh;
  }
  .row {
    gap: 6px;
    padding-inline: 6px;
    grid-template-columns: 14px 46px minmax(0, 1fr) 40px 48px;
  }
}
</style>
