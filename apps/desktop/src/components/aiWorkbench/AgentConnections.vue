<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { Check, Cpu, Pencil, PlugZap, Plus, RefreshCw, Settings2, Trash2, X } from "@lucide/vue";
import { uuid } from "@/lib/common/utils";
import { connectMcp } from "@/lib/aiWorkbench/mcp";
import { agentProviders, defaultEntry, endpointUrl, modelEntry, personalEntry, saveCredential, testModel, type AgentModel, type AgentModelEntry, type AgentServer } from "@/lib/aiWorkbench/models";
import type { AiProvider } from "@/types/ai";

const props = defineProps<{
  workspace: string;
  models: AgentModel[];
  servers: AgentServer[];
  busy?: boolean;
  managed?: boolean;
  showSettings?: boolean;
  initialTab?: "models" | "mcp";
}>();
const emit = defineEmits<{
  settings: [];
  change: [servers: AgentServer[]];
  "models-change": [models: AgentModelEntry[]];
}>();

const tab = ref(props.initialTab ?? "models");
const draft = ref<AgentModelEntry | AgentServer>();
const secret = ref("");
const clearSecret = ref(false);
const removeId = ref("");
const pending = ref("");
const notice = ref("");
const error = ref("");
let controller: AbortController | undefined;
const disabled = computed(() => !!pending.value || props.busy);
const entries = computed(() => props.models.filter((model) => model.origin === "personal").map(personalEntry));
const all = computed(() => (tab.value === "models" ? props.models : props.servers));
const original = computed(() => [...entries.value, ...props.servers].find((item) => item.id === draft.value?.id));
const address = (entry: AgentModelEntry | AgentServer) => endpointUrl("provider" in entry ? entry.endpoint : entry.url);
const changed = computed(() => {
  const a = original.value;
  const b = draft.value;
  if (!a || !b) return false;
  if (address(a) !== address(b)) return true;
  return "provider" in a && "provider" in b && (a.provider !== b.provider || a.apiStyle !== b.apiStyle || a.authMethod !== b.authMethod);
});

function reset() {
  draft.value = undefined;
  secret.value = "";
  clearSecret.value = false;
  removeId.value = "";
  notice.value = "";
  error.value = "";
}

function switchTab(next: "models" | "mcp") {
  if (next === tab.value || pending.value) return;
  reset();
  tab.value = next;
}

function edit(item?: AgentModel | AgentServer) {
  if (disabled.value || props.managed || item?.origin === "local" || item?.origin === "authorized") return;
  reset();
  draft.value = item ? ("config" in item ? personalEntry(item) : { ...item }) : tab.value === "models" ? defaultEntry("openai-compatible", "model-" + uuid()) : { id: "mcp-" + uuid(), name: "", url: "", enabled: false };
}

function chooseProvider(event: Event) {
  if (!draft.value || !("provider" in draft.value)) return;
  const provider = (event.target as HTMLSelectElement).value as AiProvider;
  draft.value = { ...defaultEntry(provider, draft.value.id), name: draft.value.name };
  secret.value = "";
  clearSecret.value = false;
}

function sendServers(list: AgentServer[]) {
  emit(
    "change",
    list.map(({ id, name, url, enabled }) => ({ id, name, url, enabled })),
  );
}

function enable(server: AgentServer) {
  if (disabled.value) return;
  sendServers(props.servers.map((s) => (s.id === server.id ? { ...s, enabled: !s.enabled } : s)));
}

async function save() {
  const value = draft.value;
  if (!value || disabled.value || props.managed) return;
  const name = value.name.trim();
  if (!name || /[\p{Cc}\p{Cf}]/u.test(name)) {
    error.value = "请填写有效名称。";
    return;
  }
  const url = address(value);
  if (!url) {
    error.value = "请填写完整的 HTTP 或 HTTPS 地址，不能包含账号、参数或片段。";
    return;
  }
  const entry = "provider" in value ? modelEntry(value) : { id: value.id, name, url, enabled: !changed.value && value.enabled };
  if (!entry) {
    error.value = "请填写模型标识。";
    return;
  }
  const old = original.value;
  const rebind = changed.value;
  pending.value = entry.id;
  error.value = "";
  try {
    if (secret.value.trim() || clearSecret.value) {
      await saveCredential(props.workspace, entry, clearSecret.value ? "" : secret.value);
    }
    if (old && rebind) await saveCredential(props.workspace, old, "");
    if ("provider" in entry) {
      emit("models-change", old ? entries.value.map((m) => (m.id === entry.id ? entry : m)) : [...entries.value, entry]);
    } else {
      sendServers(old ? props.servers.map((s) => (s.id === entry.id ? entry : s)) : [...props.servers, entry]);
    }
    reset();
  } catch {
    error.value = "无法保存本机凭据，请检查登录状态或在桌面版重试。";
  } finally {
    pending.value = "";
  }
}

async function remove(item: AgentModel | AgentServer) {
  if (disabled.value || props.managed || item.origin !== "personal") return;
  if (removeId.value !== item.id) {
    reset();
    removeId.value = item.id;
    return;
  }
  pending.value = item.id;
  try {
    await saveCredential(props.workspace, "config" in item ? personalEntry(item) : item, "");
    if ("config" in item)
      emit(
        "models-change",
        entries.value.filter((m) => m.id !== item.id),
      );
    else sendServers(props.servers.filter((s) => s.id !== item.id));
    reset();
  } catch {
    error.value = "本机凭据删除失败，请在桌面版重试。";
  } finally {
    pending.value = "";
  }
}

async function test(item: AgentModel | AgentServer) {
  if (disabled.value) return;
  reset();
  pending.value = item.id;
  const running = (controller = new AbortController());
  try {
    if ("config" in item) {
      notice.value = item.name + " · " + (await testModel(props.workspace, item));
    } else {
      const client = await connectMcp(props.workspace, item, running.signal);
      client.close();
      notice.value = item.name + " · " + client.tools.size + " 个可用工具";
      if (client.tools.size) notice.value += " · " + [...client.tools.keys()].join("、");
    }
  } catch (failure) {
    if (!running.signal.aborted) error.value = failure instanceof Error ? failure.message : "连接失败，请检查服务地址和凭据。";
  } finally {
    pending.value = "";
  }
}

onBeforeUnmount(() => {
  controller?.abort();
  secret.value = "";
});
</script>

<template>
  <section class="agent-connections" aria-label="模型与 MCP 连接">
    <div class="ac-top">
      <div class="ac-switch">
        <button type="button" :aria-pressed="tab === 'models'" :disabled="!!pending" @click="switchTab('models')"><Cpu />模型 {{ models.length }}</button>
        <button type="button" :aria-pressed="tab === 'mcp'" :disabled="!!pending" @click="switchTab('mcp')"><PlugZap />MCP {{ servers.length }}</button>
      </div>
      <button v-if="!managed && !draft" type="button" class="ai-button primary" :disabled="disabled" @click="edit()"><Plus />{{ tab === "models" ? "添加模型" : "添加服务" }}</button>
    </div>
    <p v-if="managed">平台管理授权列表。{{ tab === "mcp" ? "启用后会向所选模型提供工具清单，调用前需逐次批准。" : "请联系管理员调整可用模型。" }}</p>
    <p v-else-if="tab === 'models'">个人模型属于当前空间。密钥只保存在本机，换设备时需重新填写。</p>
    <p v-else>MCP 使用 Streamable HTTP。启用后会向所选模型提供工具清单，调用前需逐次批准。</p>
    <form v-if="draft" class="ac-form" @submit.prevent="save">
      <div class="ac-row">
        <strong>{{ original ? "编辑" : "添加" }}{{ tab === "models" ? "模型" : " MCP 服务" }}</strong>
        <button type="button" aria-label="取消编辑" :disabled="!!pending" @click="reset"><X /></button>
      </div>
      <fieldset :disabled="disabled">
        <label>名称<input v-model="draft.name" maxlength="128" required :placeholder="tab === 'models' ? '例如，本地助手' : '例如，文档检索'" /></label>
        <template v-if="'provider' in draft">
          <label
            >模型提供方
            <select :value="draft.provider" @change="chooseProvider">
              <option v-for="option in agentProviders" :key="option.provider" :value="option.provider">{{ option.label }}</option>
            </select>
          </label>
          <label>服务地址<input v-model="draft.endpoint" type="url" maxlength="2048" required placeholder="https://example.com/v1" /></label>
          <label>模型标识<input v-model="draft.model" maxlength="256" required placeholder="填写服务商提供的模型 ID" /></label>
          <div v-if="['openai-compatible', 'openai', 'anthropic-compatible', 'custom'].includes(draft.provider)" class="ac-pair">
            <label
              >接口格式
              <select v-model="draft.apiStyle">
                <option value="completions">Chat Completions</option>
                <option value="responses">Responses</option>
                <option value="anthropic-messages">Messages</option>
              </select>
            </label>
            <label
              >认证方式<select v-model="draft.authMethod">
                <option value="bearer">Bearer</option>
                <option value="api-key">API Key</option>
              </select></label
            >
          </div>
        </template>
        <label v-else>服务地址<input v-model="draft.url" type="url" maxlength="2048" required placeholder="https://example.com/mcp" /></label>
        <p v-if="address(draft).startsWith('http:')" class="ac-warning">HTTP 未加密，请仅用于可信网络或本机服务。</p>
        <label
          >{{ tab === "models" ? "模型密钥" : "Bearer 令牌" }}
          <input v-model="secret" :disabled="clearSecret" type="password" autocomplete="new-password" maxlength="8192" :placeholder="original && !changed ? '留空保留本机凭据' : '无需认证时可留空'" />
        </label>
        <p v-if="changed">服务地址或认证方式已变化，保存后原凭据会清除。</p>
        <label v-else-if="original" class="ac-clear"><input v-model="clearSecret" type="checkbox" />清除此设备上的凭据</label>
        <div class="ac-buttons">
          <button type="button" @click="reset">取消</button><button type="submit" class="ai-button primary"><Check />保存</button>
        </div>
      </fieldset>
    </form>
    <div v-else class="ac-list">
      <article v-for="item in all" :key="item.id">
        <div class="ac-row">
          <strong>{{ item.name }}</strong>
          <span>{{ item.origin === "authorized" ? "平台授权" : item.origin === "local" ? "全局设置" : "个人" }}</span>
        </div>
        <p>{{ "config" in item ? item.config.model + " · " + item.config.endpoint : item.url }}</p>
        <div v-if="removeId === item.id" class="ac-actions">
          <span>同时清除本机凭据？</span>
          <button type="button" :disabled="disabled" @click="reset">取消</button>
          <button type="button" class="ac-error" :disabled="disabled" @click="remove(item)">确认删除</button>
        </div>
        <div v-else class="ac-actions">
          <label v-if="'url' in item" class="ac-clear"> <input type="checkbox" :checked="item.enabled" :disabled="disabled" :aria-label="'启用 ' + item.name" @change="enable(item)" />启用 </label>
          <button type="button" :disabled="disabled" @click="test(item)"><RefreshCw :class="{ 'animate-spin': pending === item.id }" />{{ pending === item.id ? "正在测试" : "测试连接" }}</button>
          <template v-if="item.origin === 'personal' && !managed">
            <button type="button" :disabled="disabled" :aria-label="'编辑 ' + item.name" @click="edit(item)"><Pencil /></button>
            <button type="button" :disabled="disabled" :aria-label="'删除 ' + item.name" @click="remove(item)"><Trash2 /></button>
          </template>
        </div>
      </article>
      <p v-if="!all.length" class="ac-empty">{{ managed ? "当前账号暂无授权" : "尚未添加" }}{{ tab === "models" ? "模型" : " MCP 服务" }}</p>
    </div>
    <p v-if="notice" role="status" class="ac-notice">{{ notice }}</p>
    <p v-if="error" role="alert" class="ac-error">{{ error }}</p>
    <button v-if="showSettings && !managed && tab === 'models' && !draft" type="button" :disabled="disabled" @click="emit('settings')"><Settings2 />管理全局模型</button>
  </section>
</template>

<style scoped>
.agent-connections {
  display: grid;
  min-width: 0;
  gap: 12px;
  font-size: 12px;
  align-content: start;
}
.ac-top,
.ac-row,
.ac-actions,
.ac-buttons,
.ac-switch,
button,
.ac-clear {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ac-top,
.ac-row,
.ac-actions {
  justify-content: space-between;
  flex-wrap: wrap;
}
.ac-row strong,
p {
  overflow-wrap: anywhere;
  min-width: 0;
}
.ac-row strong {
  flex: 1;
  font-size: 13px;
}
button {
  font: inherit;
  color: inherit;
  padding: 6px 8px;
  border-radius: 5px;
  justify-content: center;
}
button:hover:not(:disabled),
.ac-switch {
  background: var(--muted);
}
button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
button:focus-visible,
input:focus-visible,
select:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 1px;
}
button :deep(svg) {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.ac-switch {
  padding: 3px;
  border-radius: 7px;
  gap: 2px;
}
.ac-switch button[aria-pressed="true"] {
  background: var(--background);
  box-shadow: 0 1px 3px #0001;
}
p,
.ac-row span {
  color: var(--muted-foreground);
  line-height: 1.65;
  margin: 0;
}
.ac-form,
article {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px;
  display: grid;
  gap: 8px;
  min-width: 0;
}
fieldset,
.ac-list {
  display: grid;
  gap: 10px;
  min-width: 0;
}
label:not(.ac-clear) {
  min-width: 0;
  display: grid;
  gap: 5px;
}
input:not([type="checkbox"]),
select {
  min-width: 0;
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--background);
  padding: 7px;
  color: inherit;
}
.ac-pair {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 125px), 1fr));
  gap: 8px;
}
.ac-actions,
.ac-buttons {
  justify-content: flex-end;
}
.ac-actions label,
.ac-actions span {
  margin-right: auto;
}
.ac-warning {
  color: var(--foreground);
}
.ac-error {
  color: var(--destructive);
}
.ac-notice {
  color: var(--foreground);
  background: var(--muted);
  padding: 9px;
  border-radius: 6px;
}
.ac-empty {
  padding: 22px 4px;
  text-align: center;
}
</style>
