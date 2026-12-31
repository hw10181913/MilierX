<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { ArrowUp, BookOpen, Bot, Check, ChevronRight, CircleAlert, Cloud, Copy, Database, FileText, FolderOpen, HardDrive, LibraryBig, MessageSquare, PanelLeft, Paperclip, Pencil, Plus, Search, Sparkles, Square, Trash2, UserRound, Waypoints, X } from "@lucide/vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { agentModels, agentServers, runAgent, type AgentApproval, type AgentSource } from "@/lib/aiWorkbench/agent";
import { formatDate, newDoc, problem, type Conversation, type Doc, type Entry, type Resource, type Space, type Usage } from "@/lib/aiWorkbench/space";
import { modelHistory, readingLabel, readResource, referenceKey, referenceText, safeReferences, snippets, visibleEntry } from "@/lib/aiWorkbench/library";
import type { AiWorkbenchAction } from "@/components/layout/workbenchNavigation";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import KnowledgePanel from "./KnowledgePanel.vue";
import KnowledgeReader from "./KnowledgeReader.vue";
import IdentityPanel from "./IdentityPanel.vue";
import ResourcePanel from "./ResourcePanel.vue";
import AgentConnections from "./AgentConnections.vue";
import Markdown from "@/components/remote/LibraryNotePreview.vue";
import "./workbench.css";

const props = defineProps<{ active: boolean; space: Space }>();
const space = props.space;
const owner = space.workspace;
const settings = useSettingsStore();
const panels = { knowledge: "知识库", connections: "模型与 MCP", library: "个人资料库", account: "账号与同步" };
type Panel = keyof typeof panels;
const panel = ref<Panel>();
const sidebar = ref(true);
const activeId = ref("");
const search = ref("");
const searchBox = ref<HTMLInputElement>();
const input = ref<HTMLTextAreaElement>();
const picker = ref<HTMLInputElement>();
const log = ref<HTMLElement>();
const composer = ref("");
const editing = ref("");
const title = ref("");
const remove = ref("");
const useKnowledge = ref(true);
const selectedFiles = ref<string[]>([]);
const citations = ref<AgentSource[]>([]);
const reader = shallowRef<AgentSource>();
const modelId = ref("");
const templateId = ref("");
const copied = ref<number>();
const pending = ref<Doc<Conversation>>();
const unsaved = ref<{ turn: Doc<Conversation>; usage: Doc<Usage> }>();
let runner: AbortController | undefined;
const permission = shallowRef<{ tool?: AgentApproval; sources?: AgentSource[]; destination: string; answer: (ok: boolean) => void }>();
const managed = computed(() => space.status.mode === "milierx");
const models = computed(() => agentModels(space.status.mode === "local" ? settings.aiConfigs : [], managed.value ? (space.status.profile?.models ?? []) : undefined, space.preferences.models));
const servers = computed(() => agentServers(space.preferences.mcp, managed.value ? (space.status.profile?.mcp ?? []) : undefined));
const model = computed(() => models.value.find((m) => m.id === modelId.value));
const templates = computed(() => space.resources.filter((d) => d.kind === "template"));
const template = computed(() => templates.value.find((d) => d.id === templateId.value));
const selected = computed(() => space.resources.filter((d) => selectedFiles.value.includes(d.id)));
const current = computed(() => pending.value ?? unsaved.value?.turn ?? space.sessions.find((s) => s.id === activeId.value));
const allowed = shallowRef(new Set<string>());
const messages = computed(() => current.value?.data.messages.map((m) => visibleEntry(m, space.restrictKnowledge ? allowed.value : undefined)) ?? []);
const historySources = computed(() => current.value?.data.messages.flatMap((m) => m.sources ?? []) ?? []);
watch(
  [historySources, () => space.knowledgeScope, () => space.switching],
  async ([sources], _, onCleanup) => {
    let stale = false;
    onCleanup(() => {
      stale = true;
    });
    allowed.value = new Set();
    if (!space.restrictKnowledge || !sources.length || space.switching) return;
    try {
      const keys = await space.visibleKnowledge(sources);
      if (!stale && keys) allowed.value = keys;
    } catch {
      if (!stale) space.error = "暂时无法核对历史引用，相关内容已隐藏。";
    }
  },
  { immediate: true },
);
watch(
  () => space.knowledgeScope,
  () => {
    reader.value = undefined;
    citations.value = [];
    if (permission.value?.sources) endPermission(false);
  },
);
const sessions = computed(() => {
  const q = search.value.trim().toLowerCase();
  return space.sessions.filter((s) => !q || s.data.title.toLowerCase().includes(q) || s.data.messages.some((m) => (!space.restrictKnowledge || m.role === "user" || !m.sources?.some(referenceKey)) && m.text.toLowerCase().includes(q)));
});
const locked = computed(() => space.working || space.switching || !space.ready || !!unsaved.value);
const notice = computed(() => space.error || (space.status.conflicts.length ? "云端和本机均有更改，请在「账号与同步」中选择要保留的版本。" : ""));
const history = new Map<string, string>();
const actions = [
  { panel: "knowledge", icon: BookOpen, label: "查询业务知识", note: "搜索文档与案例" },
  { panel: "library", icon: LibraryBig, label: "使用个人资料", note: "提示词、模板与文件" },
  { panel: "connections", icon: Waypoints, label: "接入模型与工具", note: "配置模型和 MCP" },
] as const;
function openPanel(id: Panel) {
  panel.value = panel.value === id ? undefined : id;
}
function endPermission(allow: boolean) {
  permission.value?.answer(allow);
  permission.value = undefined;
}
function stop() {
  runner?.abort();
  endPermission(false);
}
function ask(destination: string, sources?: AgentSource[], tool?: AgentApproval) {
  return new Promise<boolean>((answer) => {
    permission.value = { destination, sources, tool, answer };
  });
}
function bottom() {
  void nextTick(() => {
    if (log.value) log.value.scrollTop = log.value.scrollHeight;
  });
}
function defaults() {
  const profile = space.status.profile?.settings;
  const preset = typeof profile?.defaultModelId === "string" ? profile.defaultModelId : "";
  modelId.value = space.preferences.modelId ?? preset;
  templateId.value = space.preferences.agentId ?? "";
}
function select(session?: Doc<Conversation>) {
  if (locked.value) return;
  history.set(activeId.value, composer.value);
  activeId.value = session?.id ?? "";
  composer.value = history.get(activeId.value) ?? "";
  selectedFiles.value = [];
  citations.value = [];
  panel.value = undefined;
  editing.value = remove.value = "";
  defaults();
  if (session) {
    templateId.value = session.data.agentId ?? "";
    modelId.value = session.data.modelId ?? "";
  } else search.value = "";
  bottom();
  void nextTick(() => input.value?.focus());
}
watch(
  () => space.ready,
  (ready) => {
    if (ready) defaults();
  },
  { immediate: true },
);
watch(() => space.status.mode, defaults);
watch(
  () => space.sessions,
  (rows) => {
    if (!space.working && !unsaved.value && activeId.value && !rows.some((d) => d.id === activeId.value)) select();
  },
);
function choose() {
  if (!model.value) modelId.value = "";
  if (!template.value) templateId.value = "";
  void space.prefs({ modelId: modelId.value, agentId: templateId.value }).catch(report);
}
function report(e: unknown) {
  space.error = problem(e);
}
function action(e: Event) {
  if (!props.active || permission.value || reader.value) return;
  const a = (e as CustomEvent<AiWorkbenchAction>).detail;
  if (a === "search") {
    sidebar.value = true;
    panel.value = undefined;
    void nextTick(() => searchBox.value?.focus());
  } else if (a === "new") select();
  else if (a === "close") {
    if (panel.value) panel.value = undefined;
    else select();
  } else if (a in panels) openPanel(a);
}
onMounted(() => window.addEventListener("milierx:ai-action", action));
onBeforeUnmount(() => {
  stop();
  window.removeEventListener("milierx:ai-action", action);
});
watch(
  () => props.active,
  (v) => {
    if (!v) {
      reader.value = undefined;
      endPermission(false);
    }
  },
);
async function persist(doc: Doc<Conversation>, deleted = false) {
  if (locked.value || (!title.value.trim() && !deleted)) return;
  try {
    await space.save({ ...doc, deleted, data: { ...doc.data, title: deleted ? "" : title.value.trim() } });
    editing.value = remove.value = "";
    if (deleted) {
      history.delete(doc.id);
      if (doc.id === activeId.value) select();
    }
  } catch (e) {
    report(e);
  }
}
function cite(hit: AgentSource) {
  if (locked.value) return;
  if (citations.value.length >= 5) {
    report("一次最多手动引用 5 个片段。");
    return;
  }
  citations.value.push(hit);
  panel.value = undefined;
  input.value?.focus();
}
function useResource(d: Doc<Resource>) {
  if (locked.value) return;
  if (d.kind === "template") {
    templateId.value = d.id;
    choose();
  }
  if (d.kind === "prompt") composer.value += (composer.value ? "\n" : "") + d.data.text;
  if (d.kind === "file" && !selectedFiles.value.includes(d.id)) {
    if (selectedFiles.value.length >= 5) {
      report("每次最多引用 5 个文件。");
      return;
    }
    selectedFiles.value.push(d.id);
  }
  panel.value = undefined;
  input.value?.focus();
}
async function upload() {
  const file = picker.value?.files?.[0];
  if (!file || !picker.value || locked.value) return;
  picker.value.value = "";
  const id = space.workspace;
  try {
    const doc = newDoc("file", await readResource(file));
    if (space.workspace !== id) return;
    await space.save(doc);
    if (doc.data.text) useResource(doc);
    else {
      panel.value = "library";
      space.error = "已保存原件，此格式暂不支持提取正文。";
    }
  } catch (e) {
    report(e);
  }
}
async function retry() {
  if (!unsaved.value) return;
  try {
    await space.save(unsaved.value.turn, unsaved.value.usage);
    unsaved.value = undefined;
    space.error = "";
  } catch (e) {
    report(e);
  }
}
async function send() {
  const question = composer.value.trim();
  if (locked.value || !question || permission.value) return;
  if (question === "/new") {
    composer.value = "";
    select();
    return;
  }
  const chosen = model.value;
  const started = Date.now();
  const controller = new AbortController();
  runner = controller;
  const base = current.value;
  const doc = base ? { ...base, data: { ...base.data, messages: [...base.data.messages] } } : newDoc<Conversation>("session", { title: question.slice(0, 42), messages: [] });
  const session = doc.data;
  session.agentId = templateId.value;
  session.modelId = chosen?.id ?? "";
  const human: Entry = { role: "user", at: started, text: question, local: !chosen };
  const assistant: Entry = { role: "assistant", at: started, text: "", state: "working", local: !chosen, model: chosen?.name ?? "本地检索", steps: [] };
  session.messages.push(human, assistant);
  pending.value = doc;
  space.working = true;
  const reply = pending.value.data.messages[session.messages.length - 1]!;
  const turn = pending.value;
  let saved = false;
  try {
    await space.save(turn);
    saved = true;
    history.delete(activeId.value);
    activeId.value = doc.id;
    composer.value = "";
    search.value = "";
    bottom();
    const scope = space.knowledgeScope;
    const sources = [...citations.value, ...snippets(question, space.resources, selectedFiles.value)];
    if (useKnowledge.value && space.kb?.chunks) {
      reply.steps?.push({ kind: "tool", text: "检索个人知识库" });
      const hits = await space.search(question, 5);
      for (const hit of hits) if (!sources.some((s) => s.text === hit.text)) sources.push(hit);
      reply.steps?.push({ kind: "result", text: "找到 " + hits.length + " 条知识片段" });
    }
    controller.signal.throwIfAborted();
    const keys = await space.visibleKnowledge(sources);
    controller.signal.throwIfAborted();
    if (scope !== space.knowledgeScope && sources.some(referenceKey)) throw new Error("引用范围已变化，请重新选择资料。");
    const references = safeReferences(sources.filter((s) => !keys || !referenceKey(s) || keys.has(referenceKey(s))));
    if (chosen) {
      if (references.length && (!props.active || !(await ask(chosen.name + " · " + chosen.config.endpoint, references)))) {
        controller.abort();
        controller.signal.throwIfAborted();
      }
      // The index may have changed while the approval prompt was open.
      const verified = await space.visibleKnowledge([...historySources.value, ...references]);
      controller.signal.throwIfAborted();
      if (scope !== space.knowledgeScope || (verified && references.some((s) => referenceKey(s) && !verified.has(referenceKey(s))))) throw new Error("引用范围已变化，请重新选择资料。");
      reply.sources = references;
      reply.text = await runAgent({
        workspace: space.workspace,
        model: chosen,
        servers: servers.value,
        signal: controller.signal,
        messages: modelHistory(session, verified),
        instructions: template.value?.data.text,
        sources: references,
        onStep: (step) => {
          endPermission(false);
          reply.steps?.push(step);
          bottom();
        },
        onText: (text) => {
          reply.text = text;
          bottom();
        },
        approve: (tool) => (props.active ? ask(tool.server, undefined, tool) : Promise.resolve(false)),
      });
    } else {
      reply.sources = references;
      reply.text = references.length ? "以下是本地资料中的相关片段，点击标题可展开查看。" : "没有找到匹配的本地资料。可更换关键词、添加文件，或在「模型与 MCP」中接入模型后提问。";
    }
    reply.state = "complete";
    selectedFiles.value = [];
    citations.value = [];
  } catch (e) {
    if (!saved) {
      report(e);
      return;
    }
    reply.state = controller.signal.aborted ? "stopped" : "failed";
    reply.local = true;
    turn.data.messages[turn.data.messages.length - 2].local = true;
    if (!reply.text) reply.text = controller.signal.aborted ? "本轮已停止。" : problem(e);
  } finally {
    endPermission(false);
    if (saved && space.workspace === owner) {
      const usage = newDoc<Usage>("usage", { model: reply.model!, tools: reply.steps?.filter((s) => s.kind === "result").length ?? 0, duration: Date.now() - started, status: reply.state === "complete" ? "完成" : reply.state === "stopped" ? "已停止" : "失败" });
      try {
        await space.save(turn, usage);
      } catch (e) {
        unsaved.value = { turn, usage };
        report(e);
      }
    }
    pending.value = undefined;
    space.working = false;
    runner = undefined;
    bottom();
  }
}
function inputKey(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    void send();
  }
}
async function copy(text: string, index: number) {
  try {
    await navigator.clipboard.writeText(text);
    copied.value = index;
    setTimeout(() => {
      if (copied.value === index) copied.value = undefined;
    }, 1500);
  } catch {
    report("无法访问剪贴板，请手动选择文本复制。");
  }
}
</script>

<template>
  <div class="mx-ai" :class="{ 'ai-expanded': panel }" @keydown.esc="panel = undefined">
    <aside v-if="sidebar" class="ai-rail" aria-label="历史会话">
      <div class="ai-rail-head">
        <b>会话</b><span>{{ space.sessions.length }}</span>
        <button class="ai-icon" aria-label="新建 AI 会话" :disabled="locked" @click="select()"><Plus /></button>
      </div>
      <div class="ai-filter"><Search /><input ref="searchBox" v-model="search" aria-label="搜索会话" placeholder="搜索会话" /></div>
      <div class="ai-history">
        <div v-for="s in sessions" :key="s.id" class="ai-history-row" :class="{ chosen: s.id === activeId }">
          <form v-if="editing === s.id" @submit.prevent="persist(s)">
            <input v-model="title" maxlength="100" aria-label="会话标题" required @keydown.esc="editing = ''" />
            <button class="ai-icon" aria-label="保存标题"><Check /></button>
          </form>
          <template v-else-if="remove === s.id"> <button class="ai-link" @click="persist(s, true)">确认删除</button><button class="ai-link" @click="remove = ''">取消</button> </template>
          <template v-else>
            <button class="ai-select" :disabled="locked" :title="s.data.title" @click="select(s)">
              <MessageSquare /><span>{{ s.data.title }}</span>
            </button>
            <div class="ai-row-actions">
              <button
                class="ai-icon"
                aria-label="重命名会话"
                :disabled="locked"
                @click="
                  editing = s.id;
                  title = s.data.title;
                "
              >
                <Pencil />
              </button>
              <button class="ai-icon" aria-label="删除会话" :disabled="locked" @click="remove = s.id"><Trash2 /></button>
            </div>
          </template>
        </div>
        <p v-if="!sessions.length">{{ search ? "没有匹配的会话" : "发送第一条消息后，会话会显示在这里。" }}</p>
      </div>
      <button class="ai-profile" @click="openPanel('account')">
        <span class="ai-avatar"><UserRound /></span
        ><span
          ><b>{{ space.status.displayName || "本地空间" }}</b> <small>{{ space.label }}{{ space.status.mode === "local" && space.native ? " · 登录同步" : "" }}</small></span
        ><ChevronRight />
      </button>
    </aside>
    <main class="ai-center">
      <div class="ai-top">
        <button class="ai-icon" aria-label="切换会话列表" @click="sidebar = !sidebar"><PanelLeft /></button>
        <strong>{{ current?.data.title || "新会话" }}</strong>
        <button class="ai-badge" @click="openPanel('knowledge')"><Database />{{ space.kb?.running ? space.kb.phase + " " + space.kb.scanned : (space.kb?.documents ?? 0).toLocaleString() + " 条知识" }}</button>
        <button class="ai-badge" @click="openPanel('account')"><component :is="space.status.mode === 'local' ? HardDrive : Cloud" />{{ space.label }}</button>
      </div>
      <div v-if="notice" class="ai-alert" role="alert">
        <CircleAlert /><span>{{ notice }}</span>
        <button v-if="unsaved" class="ai-link" @click="retry">重试保存</button>
        <button v-else-if="!space.ready" class="ai-link" @click="space.open()">重新加载</button>
        <button v-else-if="space.error" class="ai-icon" aria-label="关闭提示" @click="space.error = ''"><X /></button>
        <button v-else class="ai-link" @click="panel = 'account'">处理冲突</button>
      </div>
      <div ref="log" class="ai-log" role="log" aria-label="Agent 会话" aria-live="polite">
        <div v-if="!space.ready" class="ai-intro">
          <p>{{ space.error ? "个人空间暂不可用" : "正在打开个人空间…" }}</p>
        </div>
        <div v-else-if="!current" class="ai-intro">
          <div class="ai-mark"><Sparkles /></div>
          <h2>今天想解决什么问题？</h2>
          <p>{{ model ? "使用 " + model.name + " 对话，或附上资料一起分析。" : "输入关键词检索本地资料，或选择模型开始对话。" }}</p>
          <div class="ai-launch">
            <button v-for="a in actions" :key="a.panel" @click="openPanel(a.panel)">
              <component :is="a.icon" /><b>{{ a.label }}</b
              ><small>{{ a.note }}</small>
            </button>
          </div>
        </div>
        <div v-else class="ai-thread">
          <article v-for="(m, i) in messages" :key="i" :class="['ai-message', m.role]">
            <div class="ai-message-meta">
              <Bot v-if="m.role === 'assistant'" />
              <b>{{ m.role === "user" ? "你" : m.model }}</b>
              <time>{{ formatDate(m.at) }}</time>
              <button v-if="m.text" class="ai-icon" aria-label="复制消息" @click="copy(m.text, i)"><Check v-if="copied === i" /><Copy v-else /></button>
            </div>
            <details v-if="m.steps?.length" class="ai-steps">
              <summary>{{ m.steps.length }} 个执行步骤 · {{ m.steps[m.steps.length - 1]?.text }}</summary>
              <p v-for="(step, j) in m.steps" :key="j">{{ j + 1 }}. {{ step.text }}</p>
            </details>
            <div v-if="m.role === 'user'" class="ai-question">{{ m.text }}</div>
            <Markdown v-else-if="m.text" :content="m.text" />
            <p v-if="m.state === 'working'">{{ space.working ? "处理中…" : "上次会话中断，可重新提问。" }}</p>
            <details v-for="(source, n) in m.sources" :key="n" class="ai-source" :open="!!m.local && n === 0">
              <summary>[{{ n + 1 }}] {{ source.title }}</summary>
              <div>{{ referenceText(source) }}</div>
              <button v-if="source.id || source.url" class="ai-link" @click="reader = source"><BookOpen />{{ readingLabel(source) }}</button>
            </details>
          </article>
        </div>
      </div>
      <div class="ai-entry">
        <div class="ai-composer">
          <div v-if="selected.length || citations.length" class="ai-chips">
            <button v-for="d in selected" :key="d.id" @click="selectedFiles = selectedFiles.filter((id) => id !== d.id)"><FileText />{{ d.data.name }}<X /></button>
            <button v-for="(s, i) in citations" :key="i" @click="citations.splice(i, 1)">{{ s.title }}<X /></button>
          </div>
          <textarea ref="input" v-model="composer" rows="3" maxlength="30000" aria-label="输入消息" :disabled="locked" :placeholder="model ? '输入问题，或附上个人资料…' : '搜索本地知识库和已选资料…'" @keydown="inputKey" />
          <div class="ai-controls">
            <button class="ai-icon" title="添加文件" aria-label="添加文件" :disabled="locked" @click="picker?.click()"><Paperclip /></button>
            <input ref="picker" type="file" hidden @change="upload" />
            <button class="ai-icon" title="检索知识库" aria-label="检索知识库" :aria-pressed="useKnowledge" :disabled="locked" @click="useKnowledge = !useKnowledge"><Database /></button>
            <select
              aria-label="选择模型"
              :disabled="locked"
              :value="model?.id ?? ''"
              @change="
                modelId = ($event.target as HTMLSelectElement).value;
                choose();
              "
            >
              <option value="">本地检索</option>
              <option v-for="m in models" :key="m.id" :value="m.id">{{ m.name }}</option>
            </select>
            <select v-if="templates.length" v-model="templateId" aria-label="选择 Agent" :disabled="locked || !model" @change="choose">
              <option value="">通用助手</option>
              <option v-for="t in templates" :key="t.id" :value="t.id">{{ t.data.name }}</option>
            </select>
            <button v-else class="ai-link" @click="openPanel('library')"><FolderOpen />模板</button>
            <button class="ai-send" v-if="space.working" aria-label="停止生成" @click="stop"><Square /></button>
            <button class="ai-send" v-else aria-label="发送消息" :disabled="!composer.trim() || locked" @click="send"><ArrowUp /></button>
          </div>
        </div>
        <div class="ai-caption">
          <span>{{ !space.native ? "浏览器预览 · 刷新后清空" : model ? "对话将发送给所选模型" : "本地检索不调用模型" }}</span
          ><span>Enter 发送 · Shift + Enter 换行</span>
        </div>
      </div>
    </main>
    <aside v-if="panel" class="ai-side" :aria-label="panels[panel]">
      <div class="ai-top">
        <strong>{{ panels[panel] }}</strong
        ><button class="ai-icon" aria-label="关闭侧栏" @click="panel = undefined"><X /></button>
      </div>
      <div class="ai-overflow">
        <KnowledgePanel v-if="panel === 'knowledge'" :space="space" @cite="cite" @read="reader = $event" />
        <IdentityPanel v-if="panel === 'account'" :space="space" />
        <ResourcePanel v-if="panel === 'library'" :space="space" @upload="picker?.click()" @use="useResource" />
        <AgentConnections
          v-if="panel === 'connections'"
          :key="space.workspace"
          :workspace="space.workspace"
          :models="models"
          :servers="servers"
          :managed="managed"
          :busy="locked"
          @change="(mcp) => space.prefs({ mcp }).catch(report)"
          @models-change="(list) => space.prefs({ models: list }).catch(report)"
        />
      </div>
    </aside>
    <KnowledgeReader v-if="reader && active && !permission" :source="reader" :space="space" @close="reader = undefined" />
    <Dialog
      :open="!!permission && active"
      @update:open="
        (v) => {
          if (!v) endPermission(false);
        }
      "
    >
      <DialogContent v-if="permission" class="sm:max-w-xl">
        <DialogTitle>{{ permission.tool ? "允许本次 MCP 工具调用？" : "将这些资料发送给模型？" }}</DialogTitle>
        <DialogDescription class="break-all">{{ permission.destination }}</DialogDescription>
        <div class="max-h-[50vh] overflow-auto text-sm whitespace-pre-wrap break-words">
          <template v-if="permission.tool">
            <p>{{ permission.tool.url }}</p>
            <b>{{ permission.tool.tool }}</b>
            <p>参数将发送到该服务，工具返回内容将提供给本轮模型。</p>
            <pre class="whitespace-pre-wrap break-all">{{ JSON.stringify(permission.tool.arguments, null, 2) }}</pre>
          </template>
          <article v-for="(s, i) in permission.sources" :key="i" class="mb-3">
            <b>[{{ i + 1 }}] {{ s.title }}</b>
            <p>{{ s.text }}</p>
          </article>
        </div>
        <div class="flex justify-end gap-3 text-sm">
          <button class="rounded-md border px-4 py-2" @click="endPermission(false)">取消本轮</button>
          <button class="rounded-md bg-primary px-4 py-2 text-primary-foreground" @click="endPermission(true)">仅允许这一次</button>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>
