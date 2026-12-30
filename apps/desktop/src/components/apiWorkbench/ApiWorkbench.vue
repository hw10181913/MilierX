<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { ChevronDown, ChevronRight, CircleHelp, Clock3, Copy, FileUp, Folder, FolderOpen, Layers3, PanelLeft, Plus, Save, Search, Settings2, Trash2, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { uuid } from "@/lib/common/utils";
import { useToast } from "@/composables/useToast";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { exportEnvironment, importEnvironments } from "@/lib/apiWorkbench/environments";
import { isPostmanCollection, importPostmanCollection, exportPostmanCollection, isPostmanEnvironment, importPostmanEnvironment, exportPostmanEnvironment } from "@/lib/apiWorkbench/postmanFiles";
import { createAssertion, configuredTests } from "@/lib/apiWorkbench/assertions";
import CollectionRunner from "./CollectionRunner.vue";
import { importCollections, exportCollections } from "@/lib/apiWorkbench/collections";
import { libraryKey, forStorage, clone, loadLibrary, encodeLibrary, emptyLibrary, type Library } from "@/lib/apiWorkbench/library";
import { createRequest, methodLabel, protocols, type ApiEnvironment, type ApiRequest } from "@/lib/apiWorkbench/model";
import { dirty, useRequests, type RequestTab } from "@/lib/apiWorkbench/useRequests";
import RequestEditor from "./RequestEditor.vue";
import ResponsePanel from "./ResponsePanel.vue";
import PairEditor from "./PairEditor.vue";
import license from "../../../../../vendor/hoppscotch/LICENSE?raw";

const props = defineProps<{ active: boolean }>();
const { toast } = useToast();
const library = shallowRef(emptyLibrary());
const loadError = ref("");
let stored: string | null = null;
function reload() {
  try {
    const next = localStorage.getItem(libraryKey);
    library.value = loadLibrary(next);
    stored = next;
    loadError.value = "";
  } catch {
    loadError.value = "无法读取接口集合，已暂停写入以保留原数据。";
  }
}
reload();
function persist(next: Library) {
  if (loadError.value) throw new Error(loadError.value);
  const value = encodeLibrary(next);
  if (localStorage.getItem(libraryKey) !== stored) throw new Error("集合已由其他窗口更改，请重新打开工作台。");
  try {
    localStorage.setItem(libraryKey, value);
  } catch {
    throw new Error("本机存储空间不足或不可用，未保存修改。");
  }
  stored = value;
  library.value = next;
}

const envId = ref("");
const environment = computed(() => library.value.environments.find((env) => env.id === envId.value));
const { tabs, activeId, current, request, history, run, retest, sendMessage, open, close, changeKind } = useRequests(() => environment.value?.values ?? []);
const sidebar = ref(true);
const section = ref<"saved" | "history">("saved");
const search = ref("");
const treeSearch = ref<HTMLInputElement>();
const root = ref<HTMLElement>();
const pane = ref<HTMLElement>();
const collapsed = ref(new Set<string>());
const matches = (item: ApiRequest) => [item.name, item.url, item.folder, methodLabel(item)].join(" ").toLowerCase().includes(search.value.trim().toLowerCase());
const folders = computed(() => Array.from(new Set(library.value.requests.map((req) => req.folder).filter(Boolean))));
const groups = computed(() => {
  const map = new Map<string, ApiRequest[]>();
  for (const item of library.value.requests.filter(matches)) {
    const name = item.folder || "未分组";
    if (!map.has(name)) map.set(name, []);
    map.get(name)!.push(item);
  }
  return [...map.entries()];
});
const examples = ["GET", "POST"].map((method, i) => ({
  ...createRequest(),
  method,
  name: i ? "发送 JSON" : "查询参数",
  assertions: [createAssertion("status"), createAssertion("validJson")],
  url: "https://echo.hoppscotch.io",
  params: i ? [] : [{ key: "page", value: "1", active: true }],
  bodyType: i ? ("json" as const) : ("none" as const),
  body: i ? '{\n  "name": "MilierX"\n}' : "",
}));
function duplicate(item: ApiRequest, example = false) {
  open({ ...item, id: uuid(), name: example ? item.name : item.name ? item.name + " 副本" : "" });
  if (example && item.method === "POST") current.value.panel = "body";
}
function focusUrl() {
  void nextTick(() => root.value?.querySelector<HTMLInputElement>("[data-api-url]")?.focus());
}
function newRequest() {
  open(createRequest(), false);
  focusUrl();
}
watch(activeId, () => nextTick(() => root.value?.querySelector("[data-current-tab=true]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" })));

const dialogs = { save: "保存请求", remove: "删除请求", close: "关闭标签", import: "导入集合", export: "导出集合", environments: "环境管理", about: "接口工作台说明" };
const dialog = ref<keyof typeof dialogs | null>(null);
const error = ref("");
const name = ref("");
const folder = ref("");
const envs = ref<ApiEnvironment[]>([]);
const editId = ref("");
const editing = computed(() => envs.value.find((e) => e.id === editId.value));
function addEnvironment() {
  const id = uuid();
  envs.value.push({ id, name: "环境 " + (envs.value.length + 1), values: [] });
  editId.value = id;
}
function removeEnvironment() {
  envs.value = envs.value.filter((e) => e.id !== editId.value);
  editId.value = envs.value[0]?.id ?? "";
}
const pendingDelete = shallowRef<ApiRequest>();
const closing = shallowRef<RequestTab>();
const runnerOpen = ref(false);
const staged = ref<ReturnType<typeof importPostmanCollection>>();
const postmanFile = ref(false);
const environmentFormat = ref<"hoppscotch" | "postman">("hoppscotch");
const exporting = ref<"rest" | "graphql" | "postman">("rest");
const exportCount = computed(() => library.value.requests.filter((r) => (exporting.value === "postman" ? r.kind === "rest" || r.kind === "graphql" : r.kind === exporting.value)).length);
const hasRules = computed(() => library.value.requests.some((r) => (configuredTests(r) || r.assertions?.length) && (r.kind === "rest" || r.kind === "graphql")));
const working = ref(false);
const environmentFile = ref<HTMLInputElement>();
async function importEnvironmentFile(e: Event) {
  const el = e.target as HTMLInputElement;
  const file = el.files?.[0];
  if (!file) return;
  el.value = "";
  error.value = "";
  working.value = true;
  try {
    if (file.size > 1024 * 1024) throw new Error("请选择不超过 1 MiB 的环境文件。");
    const text = await file.text();
    const isPostman = isPostmanEnvironment(text);
    const items = isPostman ? [importPostmanEnvironment(text, envs.value)] : importEnvironments(text, envs.value);
    environmentFormat.value = isPostman ? "postman" : "hoppscotch";
    envs.value.push(...items);
    editId.value = items[0].id;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "读取环境文件失败";
  } finally {
    working.value = false;
  }
}
async function saveEnvironmentFile() {
  if (!editing.value) return;
  working.value = true;
  error.value = "";
  try {
    const pm = environmentFormat.value === "postman";
    await saveTextFile(pm ? exportPostmanEnvironment(editing.value) : exportEnvironment(editing.value), pm ? "MilierX.postman_environment.json" : "MilierX-environment.json", pm ? "Postman 环境" : "Hoppscotch 环境", "json");
  } catch {
    error.value = "无法导出，请检查保存位置。";
  } finally {
    working.value = false;
  }
}
function show(kind: keyof typeof dialogs) {
  if (dialog.value) return;
  error.value = "";
  if (kind === "save") {
    name.value = request.value.name;
    folder.value = request.value.folder;
  } else if (kind === "environments") {
    envs.value = clone(library.value.environments);
    editId.value = envId.value || envs.value[0]?.id || "";
    if (!envs.value.length) addEnvironment();
  } else if (kind === "import") staged.value = undefined;
  else if (kind === "export") exporting.value = hasRules.value ? "postman" : library.value.requests.some((r) => r.kind === "rest") ? "rest" : "graphql";
  dialog.value = kind;
}
function closeTab(tab: RequestTab) {
  if (dirty(tab) || tab.pending || tab.state !== "closed") {
    closing.value = tab;
    show("close");
  } else close(tab);
}
async function pickFile(e: Event) {
  const el = e.target as HTMLInputElement;
  const file = el.files?.[0];
  if (!file) return;
  el.value = "";
  error.value = "";
  staged.value = undefined;
  working.value = true;
  try {
    if (file.size > 5 * 1024 * 1024) throw new Error("请选择不超过 5 MiB 的集合。");
    const text = await file.text();
    postmanFile.value = isPostmanCollection(text);
    const batch = postmanFile.value ? importPostmanCollection(text) : importCollections(text);
    if ("environment" in batch && batch.environment) {
      const env = batch.environment as ApiEnvironment;
      const base = env.name;
      let index = 2;
      while (library.value.environments.some((e) => e.name === env.name)) env.name = base + " (" + index++ + ")";
    }
    staged.value = batch;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "集合文件读取失败";
  } finally {
    working.value = false;
  }
}
async function confirm() {
  if (working.value) return;
  error.value = "";
  try {
    const { requests, environments } = library.value;
    if (dialog.value === "save") {
      if (!name.value.trim() || !request.value.url.trim()) throw new Error("请先填写接口地址和请求名称。");
      const item = forStorage({ ...request.value, name: name.value.trim(), folder: folder.value.trim() });
      const list = requests.slice();
      const i = list.findIndex((r) => r.id === item.id);
      if (i < 0) list.push(item);
      else list[i] = item;
      persist({ requests: list, environments });
      Object.assign(request.value, { name: item.name, folder: item.folder });
      current.value.baseline = JSON.stringify(request.value);
      collapsed.value.delete(item.folder || "未分组");
      search.value = "";
      section.value = "saved";
      toast("请求已保存到本机");
    } else if (dialog.value === "remove" && pendingDelete.value) {
      persist({ requests: requests.filter((r) => r.id !== pendingDelete.value?.id), environments });
    } else if (dialog.value === "close" && closing.value) close(closing.value);
    else if (dialog.value === "environments") {
      const cleaned = envs.value.map((env) => ({ ...env, name: env.name.trim(), values: env.values.filter((v) => v.key.trim() || v.value).map((v) => ({ ...v, key: v.key.trim() })) }));
      if (new Set(cleaned.map((e) => e.name)).size !== cleaned.length) throw new Error("环境名称不能重复。");
      persist({ requests, environments: cleaned });
      envId.value = editId.value;
      toast("已保存环境");
    } else if (dialog.value === "import" && staged.value) {
      const added = staged.value.requests;
      const env = staged.value.environment;
      persist({ requests: [...requests, ...added], environments: env ? [...environments, env] : environments });
      envId.value = env?.id ?? "";
      search.value = "";
      sidebar.value = true;
      section.value = "saved";
      collapsed.value.clear();
      open(added[0]);
      toast("已导入 " + added.length + " 个请求");
    } else if (dialog.value === "export") {
      working.value = true;
      const pm = exporting.value === "postman";
      const text = exporting.value === "postman" ? exportPostmanCollection(requests) : exportCollections(requests, exporting.value);
      if (!(await saveTextFile(text, pm ? "MilierX.postman_collection.json" : "MilierX-" + exporting.value + ".json", pm ? "Postman 集合" : "Hoppscotch 集合", "json"))) return;
      toast("已导出 " + exportCount.value + " 个请求");
    }
    dialog.value = null;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "操作失败，请检查文件或存储空间。";
  } finally {
    working.value = false;
  }
}
function onAction(e: Event) {
  if (!props.active || dialog.value || runnerOpen.value) return;
  switch ((e as CustomEvent).detail) {
    case "new":
      return newRequest();
    case "import":
      return show("import");
    case "runner":
      runnerOpen.value = true;
      return;
    case "export":
      return show("export");
    case "environments":
      return show("environments");
    case "close":
      return closeTab(current.value);
    case "search":
      sidebar.value = true;
      void nextTick(() => treeSearch.value?.focus());
  }
}
function shortcut(e: KeyboardEvent) {
  if (!props.active || dialog.value || runnerOpen.value || e.isComposing || e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.repeat) return;
  if ((e.target as HTMLElement)?.closest?.('[role="dialog"],[role="alertdialog"]')) return;
  if (e.key.toLowerCase() === "s") show("save");
  else if (e.key === "Enter") {
    if (current.value.state === "connected" && request.value.kind === "websocket") sendMessage();
    else if (!current.value.pending && current.value.state === "closed") void run();
  } else return;
  e.preventDefault();
  e.stopPropagation();
}
watch(dialog, (value) => {
  if (!value) {
    envs.value = [];
    staged.value = undefined;
    pendingDelete.value = undefined;
    closing.value = undefined;
    if (!loadError.value && localStorage.getItem(libraryKey) !== stored) {
      reload();
      envId.value = "";
    }
  }
});
function onStorage(e: StorageEvent) {
  if (e.key === libraryKey && !dialog.value) {
    reload();
    envId.value = "";
    toast("接口集合已从其他窗口更新，请重新选择环境");
  }
}
onMounted(() => {
  window.addEventListener("milierx:api-action", onAction);
  window.addEventListener("keydown", shortcut, true);
  window.addEventListener("storage", onStorage);
});
onBeforeUnmount(() => {
  window.removeEventListener("milierx:api-action", onAction);
  window.removeEventListener("keydown", shortcut, true);
  window.removeEventListener("storage", onStorage);
});
const split = ref(48);
function setSplit(n: number) {
  split.value = Math.max(32, Math.min(68, n));
}
function drag(e: PointerEvent) {
  if (!pane.value || !(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) return;
  const rect = pane.value.getBoundingClientRect();
  setSplit(Math.round(((e.clientY - rect.top) / rect.height) * 100));
}
</script>

<template>
  <div ref="root" class="api-workspace">
    <aside v-if="sidebar" class="api-library">
      <div class="api-tabs">
        <button :aria-pressed="section === 'saved'" @click="section = 'saved'"><FolderOpen />接口集合</button>
        <button :aria-pressed="section === 'history'" @click="section = 'history'"><Clock3 />历史记录</button>
      </div>
      <div class="filter">
        <Search /><input ref="treeSearch" v-model="search" type="search" :placeholder="section === 'saved' ? '搜索集合或接口' : '搜索历史记录'" aria-label="搜索接口" />
        <button class="api-btn" title="新建请求" @click="newRequest"><Plus /></button>
      </div>
      <div v-if="loadError" class="p-3 text-destructive" role="alert">{{ loadError }}</div>
      <div v-else-if="section === 'saved'" class="library-scroll">
        <div v-for="[group, list] in groups" :key="group">
          <button class="folder" :aria-expanded="!collapsed.has(group)" @click="collapsed.has(group) ? collapsed.delete(group) : collapsed.add(group)">
            <ChevronRight v-if="collapsed.has(group)" /><ChevronDown v-else /><Folder class="folder-icon" /><span class="truncate">{{ group }}</span
            ><small>{{ list.length }}</small>
          </button>
          <div v-for="item in collapsed.has(group) ? [] : list" :key="item.id" class="tree-row" :class="{ chosen: activeId === item.id }">
            <button :title="item.name" @click="open(item)">
              <b :class="methodLabel(item)">{{ methodLabel(item) }}</b
              ><span class="truncate">{{ item.name }}</span
              ><small v-if="item.importWarnings?.length" class="text-destructive">待检查</small>
            </button>
            <button
              class="api-btn tree-delete"
              :title="'删除 ' + item.name"
              @click="
                pendingDelete = item;
                show('remove');
              "
            >
              <Trash2 />
            </button>
          </div>
        </div>
        <div v-if="!groups.length && !search" class="library-empty">
          <div class="empty-folder"><FolderOpen /></div>
          <strong>还没有保存的接口</strong>
          <span>保存请求后，可在这里分组管理。</span>
          <button class="api-btn" @click="show('import')"><FileUp />导入接口集合</button>
        </div>
        <p v-else-if="!groups.length" class="api-hint p-3">没有匹配的接口</p>
        <details v-if="!search" class="examples" :open="!library.requests.length">
          <summary>示例请求</summary>
          <div v-for="example in examples" :key="example.id" class="tree-row">
            <button :title="example.url" @click="duplicate(example, true)">
              <b :class="example.method">{{ example.method }}</b
              >{{ example.name }}
            </button>
          </div>
        </details>
      </div>
      <div v-else class="library-scroll">
        <div class="flex items-center justify-between p-2 api-hint">本次会话 · 最近 40 次<button class="api-btn" :disabled="!history.length" @click="history = []">清空</button></div>
        <button v-for="(entry, i) in history.filter((h) => matches(h.request))" :key="i" class="history-row" @click="duplicate(entry.request)">
          <b :class="methodLabel(entry.request)">{{ methodLabel(entry.request) }}</b>
          <span class="truncate">{{ entry.request.name || entry.request.url }}</span>
          <span :class="entry.status >= 400 ? 'text-destructive' : 'GET'">{{ entry.status }}</span>
          <time
            >{{ new Date(entry.time).toLocaleTimeString() }} <span v-if="entry.total" :class="entry.total === entry.passed ? 'GET' : 'text-destructive'"> · 测试 {{ entry.passed }}/{{ entry.total }}</span></time
          >
        </button>
        <p v-if="!history.some((h) => matches(h.request))" class="p-3 api-hint">暂无匹配记录</p>
      </div>
      <footer>
        <button class="api-btn" @click="show('about')"><CircleHelp />使用说明与开源许可</button>
      </footer>
    </aside>

    <main class="api-main">
      <div class="documents">
        <button class="api-btn" :title="sidebar ? '收起集合' : '展开集合'" @click="sidebar = !sidebar"><PanelLeft /></button>
        <div class="doc-scroll">
          <div v-for="tab in tabs" :key="tab.request.id" :data-current-tab="activeId === tab.request.id" class="doc">
            <button :aria-pressed="activeId === tab.request.id" @click="activeId = tab.request.id">
              <b :class="methodLabel(tab.request)">{{ methodLabel(tab.request) }}</b
              ><span class="truncate">{{ tab.request.name || "未命名请求" }}</span>
              <i v-if="dirty(tab)" aria-label="未保存"></i>
            </button>
            <button class="api-btn" title="关闭请求" @click="closeTab(tab)"><X /></button>
          </div>
        </div>
        <button class="api-btn" title="添加标签" @click="newRequest"><Plus /></button>
      </div>
      <div class="protocol">
        <div class="mode-switch">
          <button v-for="(label, kind) in protocols" :key="kind" class="api-btn" :aria-pressed="request.kind === kind" :data-api-kind="kind" @click="changeKind(kind)">{{ label }}</button>
        </div>
        <div class="environment">
          <Layers3 />
          <select v-model="envId" aria-label="当前环境">
            <option value="">无环境</option>
            <option v-for="env in library.environments" :key="env.id" :value="env.id">{{ env.name }}</option>
          </select>
          <button class="api-btn" title="管理环境" @click="show('environments')"><Settings2 /></button>
        </div>
        <button class="api-btn copy-request" title="复制为新请求" @click="duplicate(request)"><Copy /></button>
        <button class="api-btn save" title="保存请求 (Ctrl+S)" @click="show('save')"><Save />保存</button>
      </div>
      <div ref="pane" class="api-pane" :style="{ gridTemplateRows: 'minmax(138px,' + split + 'fr) 6px minmax(96px,' + (100 - split) + 'fr)' }">
        <RequestEditor :key="activeId" :tab="current" @run="run" @message="sendMessage" @retest="retest" />
        <div
          class="split"
          role="separator"
          tabindex="0"
          aria-label="调整请求和响应区域"
          aria-orientation="horizontal"
          :aria-valuenow="split"
          aria-valuemin="32"
          aria-valuemax="68"
          @pointerdown.prevent="($event.currentTarget as HTMLElement).setPointerCapture($event.pointerId)"
          @pointermove="drag"
          @keydown.up.prevent="setSplit(split - 4)"
          @keydown.down.prevent="setSplit(split + 4)"
          @dblclick="split = 48"
        ></div>
        <ResponsePanel :key="activeId" :tab="current" @retest="retest" />
      </div>
    </main>

    <CollectionRunner :open="runnerOpen && active" :requests="library.requests" :environments="library.environments" :environment-id="envId" :initial-folder="library.requests.find((r) => r.id === activeId)?.folder" @update:open="runnerOpen = $event" />
    <Dialog
      :open="!!dialog && active"
      @update:open="
        (value) => {
          if (!value && !working) dialog = null;
        }
      "
    >
      <DialogContent v-if="dialog" class="max-w-xl overflow-y-auto" :class="{ 'max-w-2xl': dialog === 'environments' }">
        <DialogHeader>
          <DialogTitle>{{ dialogs[dialog] }}</DialogTitle>
          <DialogDescription v-if="dialog === 'save'">保存在本机。认证密码、令牌和常见敏感请求头的值会移除，正文、测试和自定义字段按原文保存。敏感内容请用私密变量代替。</DialogDescription>
          <DialogDescription v-else-if="dialog === 'environments'">可在地址、请求头和正文中使用 &#123;&#123;变量名&#125;&#125; 或 &lt;&lt;变量名&gt;&gt;。锁定的变量只在当前窗口保留值。</DialogDescription>
          <DialogDescription v-else-if="dialog === 'import'">支持 Postman Collection v2.1 和 Hoppscotch 集合 JSON，最大 5 MiB。导入不发送请求或执行脚本，也不会沿用当前环境。正文、测试和普通变量会按原文保存，请先检查敏感信息。</DialogDescription>
          <DialogDescription v-else-if="dialog === 'export'">导出已保存的请求，不含历史记录、响应和环境变量值。请检查正文与测试中是否含有私密内容。</DialogDescription>
        </DialogHeader>
        <div v-if="dialog === 'save'" class="api-dialog-form">
          <label>请求名称<input v-model="name" autocomplete="off" maxlength="160" placeholder="例如 获取订单列表" @keydown.enter.prevent="confirm" /></label>
          <label>集合路径<input v-model="folder" list="api-folders" maxlength="512" placeholder="例如 业务系统/订单，留空归入未分组" @keydown.enter.prevent="confirm" /></label>
          <datalist id="api-folders"><option v-for="f in folders" :key="f" :value="f" /></datalist>
        </div>
        <div v-else-if="dialog === 'environments'" class="api-dialog-form">
          <div class="flex items-center gap-2">
            <select v-if="envs.length" v-model="editId" aria-label="编辑环境" class="flex-1">
              <option v-for="env in envs" :key="env.id" :value="env.id">{{ env.name }}</option>
            </select>
            <Button variant="outline" size="sm" @click="addEnvironment">新建环境</Button>
            <Button v-if="editing" variant="outline" size="sm" @click="removeEnvironment">移除环境</Button>
          </div>
          <template v-if="editing">
            <label>环境名称<input v-model="editing.name" maxlength="80" /></label>
            <PairEditor :key="editId" v-model="editing.values" label="变量" environment />
          </template>
          <p v-else>保存后将移除全部环境。</p>
          <div class="flex flex-wrap gap-2">
            <input ref="environmentFile" type="file" hidden accept=".json,application/json" @change="importEnvironmentFile" />
            <Button variant="outline" size="sm" :disabled="working" @click="environmentFile?.click()">导入环境</Button>
            <select v-model="environmentFormat" aria-label="环境导出格式">
              <option value="hoppscotch">Hoppscotch</option>
              <option value="postman">Postman</option>
            </select>
            <Button variant="outline" size="sm" :disabled="!editing || working" @click="saveEnvironmentFile">导出当前环境</Button>
          </div>
          <p class="text-xs text-muted-foreground">{{ environmentFormat === "postman" ? "Postman 导出包含已停用的变量，并保留启用状态。" : "Hoppscotch 导出只包含启用的变量。" }}私密值留空。导入后请检查并保存。</p>
        </div>
        <div v-else-if="dialog === 'import'" class="api-dialog-form">
          <input type="file" aria-label="选择集合文件" accept=".json,application/json" :disabled="working" @change="pickFile" />
          <template v-if="staged">
            <p>{{ postmanFile ? "Postman" : "Hoppscotch" }} · 将新增 {{ staged.requests.length }} 个请求</p>
            <p v-if="staged.environment">集合变量将保存到新环境「{{ staged.environment.name }}」并选中。</p>
            <p v-for="warning in staged.warnings" :key="warning" class="text-muted-foreground">{{ warning }}</p>
          </template>
        </div>
        <div v-else-if="dialog === 'export'" class="api-dialog-form">
          <select v-model="exporting" aria-label="导出类型">
            <option value="postman">Postman v2.1 · REST 和 GraphQL</option>
            <option value="rest">Hoppscotch · REST</option>
            <option value="graphql">Hoppscotch · GraphQL</option>
          </select>
          <p v-if="hasRules && exporting !== 'postman'" class="text-muted-foreground">Hoppscotch 导出不包含测试。要保留规则，请选 Postman。</p>
          <p v-else-if="hasRules" class="text-muted-foreground">MilierX 可恢复全部测试配置。Postman 仅运行支持的脚本和可转换的断言，其他规则保存在扩展字段。</p>
          <p>{{ exportCount ? "将导出 " + exportCount + " 个请求" : "该协议还没有已保存的请求。" }}</p>
        </div>
        <p v-else-if="dialog === 'remove'" class="break-words">确定从本机集合删除「{{ pendingDelete?.name }}」？已打开的标签将保留。</p>
        <p v-else-if="dialog === 'close'">关闭此标签会丢弃未保存的更改，并停止进行中的请求或连接。</p>
        <div v-else-if="dialog === 'about'" class="space-y-3 text-xs leading-5">
          <p>Ctrl + Enter 发送请求，Ctrl + S 保存。示例请求使用 echo.hoppscotch.io，点击发送时才会访问。</p>
          <p>在 REST 或 GraphQL 的「测试」中添加断言或填写常用 pm.test 表达式。发送后查看「测试结果」，修改断言后可直接重新校验。通过「运行集合」按顺序测试已保存的请求。</p>
          <p>REST 与 GraphQL 可通过集合导入导出。WebSocket 与 SSE 使用当前浏览器内核，实时消息只保留最近 200 条。HTTP 响应最多预览 4 MiB。请求内容和响应仅作数据展示。</p>
          <p>本功能使用并改编了 Hoppscotch 的开源模块。版本 f690151d，来源 github.com/hoppscotch/hoppscotch。</p>
          <pre class="whitespace-pre-wrap text-muted-foreground select-text">{{ license }}</pre>
        </div>
        <p v-if="error" role="alert" class="text-destructive text-xs">{{ error }}</p>
        <DialogFooter>
          <Button v-if="dialog !== 'about'" variant="outline" :disabled="working" @click="dialog = null">取消</Button>
          <Button :disabled="working || (dialog === 'import' && !staged) || (dialog === 'export' && !exportCount)" :variant="dialog === 'remove' || dialog === 'close' ? 'destructive' : 'default'" @click="confirm">
            {{ { save: "保存", remove: "删除", close: "放弃并关闭", import: "确认导入", export: "导出", environments: "保存环境", about: "知道了" }[dialog] }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>

<style src="./workbench.css"></style>
