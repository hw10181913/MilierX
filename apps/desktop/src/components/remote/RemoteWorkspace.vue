<script setup lang="ts">
import { ref, computed, nextTick, onBeforeUnmount, watch } from "vue";
import { uuid } from "@/lib/common/utils";
import { open } from "@tauri-apps/plugin-dialog";
import { Terminal, Server, Plus, Search, X, KeyRound, Pencil, Trash2, FileUp, Monitor, ChevronDown, PanelRightClose, PanelRightOpen, RotateCw, FolderPlus, Bot, PlugZap } from "@lucide/vue";
import TerminalPane from "./TerminalPane.vue";
import SftpPane from "./SftpPane.vue";
import AppLogo from "@/components/icons/AppLogo.vue";
import { addHostGroup, deleteHostGroup, DEFAULT_HOST_GROUP, normalizeHostGroups, readHostGroups, readHostProfiles, renameHostGroup, sanitizeProfile, saveHostWorkspace, remoteInvoke, type HostProfile, type HostWorkspace } from "@/lib/remote/workspace";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import type { SshTunnelConfig } from "@/types/database";
import { useConnectionStore } from "@/stores/connectionStore";
import type { RemoteSessionContext } from "@/lib/remote/context";

const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ database: []; ai: []; mcp: []; context: [context: RemoteSessionContext | null] }>();
interface SessionTab {
  id: string;
  name: string;
  kind: "local" | "ssh";
  shell?: string;
  profile?: HostProfile;
  password: string;
  passphrase: string;
  status: "connecting" | "connected" | "ended";
  error: string;
  sftpAvailable: boolean;
  showFiles: boolean;
}
const desktop = isTauriRuntime();
const connections = useConnectionStore();
const profiles = ref(readHostProfiles());
const hostGroups = ref(readHostGroups(profiles.value));
const search = ref("");
const searchInput = ref<HTMLInputElement>();
const tabs = ref<SessionTab[]>([]);
const activeId = ref("");
watch(
  (): RemoteSessionContext | null => {
    const tab = tabs.value.find((candidate) => candidate.id === activeId.value);
    return tab ? { sessionId: tab.id, name: tab.name, kind: tab.kind, shell: tab.shell, host: tab.profile?.host, username: tab.profile?.username, status: tab.status, sftpAvailable: tab.sftpAvailable } : null;
  },
  (context) => emit("context", context),
  { immediate: true },
);
const showForm = ref(false);
const editingId = ref<string | null>(null);
const reconnectingId = ref<string | null>(null);
const formError = ref("");
const workspaceError = ref("");
const emptyProfile = (group = DEFAULT_HOST_GROUP): HostProfile => ({ id: uuid(), name: "", group, host: "", port: 22, username: "root", authMethod: "password", keyPath: "" });
const form = ref(emptyProfile());
const password = ref("");
const passphrase = ref("");
watch(showForm, (open) => {
  if (!open) {
    password.value = "";
    passphrase.value = "";
    reconnectingId.value = null;
  }
});
const groupAction = ref<"create" | "rename" | "delete" | null>(null);
const groupTarget = ref("");
const groupDraft = ref("");
const groupError = ref("");
const groupInput = ref<HTMLInputElement>();
const groupForHostForm = ref(false);
const allGroups = computed(() => normalizeHostGroups(hostGroups.value, profiles.value));
const groups = computed(() => {
  const query = search.value.trim().toLowerCase();
  return allGroups.value
    .map((group) => {
      const hosts = profiles.value.filter((profile) => profile.group === group.name && (!query || [profile.name, profile.host, profile.username, profile.group].some((value) => value.toLowerCase().includes(query))));
      return { ...group, hosts, collapsed: !query && group.collapsed };
    })
    .filter((group) => !query || group.name.toLowerCase().includes(query) || group.hosts.length > 0);
});
const databaseHosts = computed(() =>
  connections.connections
    .flatMap((c) =>
      (c.transport_layers || [])
        .filter((layer): layer is SshTunnelConfig & { type: "ssh" } => layer.type === "ssh" && layer.enabled !== false && Boolean(layer.host))
        .map(
          (layer) =>
            ({
              id: `db-${c.id}-${layer.id}`,
              name: `${c.name} · SSH`,
              group: "数据库关联主机",
              host: layer.host,
              port: layer.port || 22,
              username: layer.user || "root",
              authMethod: layer.auth_method === "key" ? "key" : layer.auth_method === "agent" ? "agent" : "password",
              keyPath: layer.key_path || "",
            }) as HostProfile,
        ),
    )
    .filter((profile) => [profile.name, profile.host, profile.username, profile.group].some((value) => value.toLowerCase().includes(search.value.trim().toLowerCase()))),
);
function edit(profile?: HostProfile, group = DEFAULT_HOST_GROUP) {
  reconnectingId.value = null;
  editingId.value = profile?.id || null;
  form.value = profile ? { ...profile } : emptyProfile(group);
  password.value = passphrase.value = formError.value = "";
  showForm.value = true;
}
function applyWorkspace(next: HostWorkspace) {
  saveHostWorkspace(next);
  profiles.value = next.profiles;
  hostGroups.value = next.groups;
  workspaceError.value = "";
}
function workspaceState(): HostWorkspace {
  return { profiles: profiles.value, groups: allGroups.value };
}
function toggleGroup(name: string) {
  try {
    applyWorkspace({ profiles: profiles.value, groups: allGroups.value.map((group) => (group.name === name ? { ...group, collapsed: !group.collapsed } : group)) });
  } catch (error) {
    workspaceError.value = String(error);
  }
}
async function openGroupAction(action: "create" | "rename" | "delete", name = "", forHostForm = false) {
  groupAction.value = action;
  groupTarget.value = name;
  groupDraft.value = action === "rename" ? name : "";
  groupError.value = "";
  groupForHostForm.value = forHostForm;
  await nextTick();
  groupInput.value?.focus();
  groupInput.value?.select();
}
function saveGroup() {
  try {
    const action = groupAction.value;
    const name = groupDraft.value.trim();
    const previous = groupTarget.value;
    const next = action === "create" ? addHostGroup(workspaceState(), name) : action === "rename" ? renameHostGroup(workspaceState(), previous, name) : deleteHostGroup(workspaceState(), previous);
    applyWorkspace(next);
    if (action === "create" && groupForHostForm.value) form.value.group = name;
    if (action === "rename" && form.value.group === previous) form.value.group = name;
    if (action === "delete" && form.value.group === previous) form.value.group = DEFAULT_HOST_GROUP;
    groupAction.value = null;
  } catch (error) {
    groupError.value = String(error);
  }
}
async function save(connect = false) {
  try {
    if (!form.value.host.trim() || !form.value.username.trim()) throw new Error("请填写主机地址和用户名。");
    if (!Number.isInteger(Number(form.value.port)) || Number(form.value.port) < 1 || Number(form.value.port) > 65535) throw new Error("端口应在 1–65535 之间。");
    if (form.value.authMethod === "key" && !form.value.keyPath.trim()) throw new Error("请选择私钥文件。");
    const profile = sanitizeProfile(form.value);
    const nextProfiles = profiles.value.filter((candidate) => candidate.id !== profile.id);
    const previousIndex = profiles.value.findIndex((candidate) => candidate.id === profile.id);
    if (previousIndex >= 0) nextProfiles.splice(previousIndex, 0, profile);
    else nextProfiles.push(profile);
    applyWorkspace({ profiles: nextProfiles, groups: normalizeHostGroups(hostGroups.value, nextProfiles) });
    if (connect) {
      if (reconnectingId.value) await closeTab(reconnectingId.value);
      connectSsh(profile, password.value, passphrase.value);
    }
    showForm.value = false;
    password.value = passphrase.value = "";
  } catch (e) {
    formError.value = String(e);
  }
}
function connectSsh(profile: HostProfile, secret = "", phrase = "") {
  if (!desktop) return;
  const id = uuid();
  tabs.value.push({ id, name: profile.name, kind: "ssh", profile: { ...profile }, password: secret, passphrase: phrase, status: "connecting", error: "", sftpAvailable: false, showFiles: true });
  activeId.value = id;
}
function promptConnect(profile: HostProfile) {
  edit(profile);
}
function copyDatabaseHost(profile: HostProfile) {
  edit({ ...profile, id: uuid() });
}
function local(shell = "powershell") {
  if (!desktop) return;
  const id = uuid();
  tabs.value.push({ id, name: { powershell: "PowerShell", cmd: "CMD", wsl: "WSL" }[shell] || shell, kind: "local", shell, password: "", passphrase: "", status: "connecting", error: "", sftpAvailable: false, showFiles: false });
  activeId.value = id;
}
function connected(tab: SessionTab, sftpAvailable: boolean) {
  tab.status = "connected";
  tab.sftpAvailable = sftpAvailable;
  tab.password = tab.passphrase = "";
}
function ended(tab: SessionTab) {
  tab.status = "ended";
  tab.sftpAvailable = false;
  tab.password = tab.passphrase = "";
}
async function closeTab(id: string) {
  await remoteInvoke("terminal_close", { sessionId: id }).catch(() => {});
  const index = tabs.value.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  tabs.value.splice(index, 1);
  if (activeId.value === id) activeId.value = tabs.value[Math.min(index, tabs.value.length - 1)]?.id || "";
}
async function reconnect(tab: SessionTab) {
  if (tab.kind === "ssh" && tab.profile) {
    edit(tab.profile);
    reconnectingId.value = tab.id;
  } else {
    await closeTab(tab.id);
    local(tab.shell);
  }
}
function remove(profile: HostProfile) {
  if (!window.confirm(`删除主机配置“${profile.name}”？已打开的会话会继续保留。`)) return;
  try {
    applyWorkspace({ profiles: profiles.value.filter((p) => p.id !== profile.id), groups: allGroups.value });
  } catch (error) {
    workspaceError.value = String(error);
  }
}
async function pickKey() {
  try {
    const path = await open({ title: "选择 SSH 私钥", multiple: false, directory: false });
    if (path && !Array.isArray(path)) form.value.keyPath = path;
  } catch (e) {
    formError.value = String(e);
  }
}
onBeforeUnmount(() => {
  for (const tab of tabs.value) remoteInvoke("terminal_close", { sessionId: tab.id }).catch(() => {});
});
defineExpose({
  newHost: () => edit(),
  newTerminal: local,
  focusSearch: () => searchInput.value?.focus(),
  closeActiveSession: () => (activeId.value ? closeTab(activeId.value) : Promise.resolve()),
  reconnectActiveSession: () => {
    const tab = tabs.value.find((candidate) => candidate.id === activeId.value);
    if (tab) return reconnect(tab);
  },
});
</script>

<template>
  <div class="remote-workspace flex h-full min-h-0 bg-background text-foreground">
    <aside class="flex w-60 shrink-0 flex-col border-r bg-muted/15">
      <div class="flex h-14 items-center gap-2 border-b px-3">
        <Server class="h-4 w-4 text-primary" /><span class="text-sm font-semibold">主机与终端</span><button class="ml-auto rounded p-1.5 hover:bg-muted" title="新建分组" aria-label="新建分组" @click="openGroupAction('create')"><FolderPlus class="h-4 w-4" /></button
        ><button class="rounded p-1.5 hover:bg-muted" title="添加主机" aria-label="添加主机" @click="edit()"><Plus class="h-4 w-4" /></button>
      </div>
      <div class="p-3">
        <div class="flex items-center gap-2 rounded-lg border bg-background px-2.5 py-2"><Search class="h-3.5 w-3.5 text-muted-foreground" /><input ref="searchInput" v-model="search" placeholder="搜索主机或分组" aria-label="搜索主机" class="w-full bg-transparent text-xs outline-none" /></div>
      </div>
      <p v-if="workspaceError" role="alert" class="px-3 pb-2 text-xs text-destructive">{{ workspaceError }}</p>
      <div class="min-h-0 flex-1 overflow-y-auto px-2">
        <div class="mb-4 px-1">
          <p class="px-2 py-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">本地环境</p>
          <button v-for="shell in ['powershell', 'cmd', 'wsl']" :key="shell" :disabled="!desktop" class="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs hover:bg-muted disabled:opacity-40" @click="local(shell)">
            <Terminal class="h-3.5 w-3.5 text-muted-foreground" />{{ { powershell: "PowerShell", cmd: "命令提示符", wsl: "WSL" }[shell] }}<Plus class="ml-auto h-3 w-3 text-muted-foreground" />
          </button>
        </div>
        <div v-for="group in groups" :key="group.name" class="mb-3" :data-host-group="group.name">
          <div class="group flex items-center gap-0.5 rounded-lg text-muted-foreground hover:bg-muted/50">
            <button type="button" class="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-2 text-left text-xs font-medium" :aria-expanded="!group.collapsed" :aria-label="`${group.collapsed ? '展开' : '折叠'}分组 ${group.name}`" @click="toggleGroup(group.name)">
              <ChevronDown class="h-3 w-3 shrink-0 transition-transform" :class="{ '-rotate-90': group.collapsed }" /><span class="truncate">{{ group.name }}</span
              ><span class="ml-auto text-[10px]">{{ group.hosts.length }}</span>
            </button>
            <button type="button" class="rounded p-1.5 hover:bg-background hover:text-foreground" :aria-label="`在 ${group.name} 添加主机`" :title="`在 ${group.name} 添加主机`" @click="edit(undefined, group.name)"><Plus class="h-3 w-3" /></button>
            <template v-if="group.name !== DEFAULT_HOST_GROUP"
              ><button type="button" class="rounded p-1.5 hover:bg-background hover:text-foreground" :aria-label="`重命名分组 ${group.name}`" :title="`重命名分组 ${group.name}`" @click="openGroupAction('rename', group.name)"><Pencil class="h-3 w-3" /></button
              ><button type="button" class="rounded p-1.5 hover:bg-background hover:text-destructive" :aria-label="`删除分组 ${group.name}`" :title="`删除分组 ${group.name}`" @click="openGroupAction('delete', group.name)"><Trash2 class="h-3 w-3" /></button
            ></template>
          </div>
          <div v-if="!group.collapsed" :aria-label="`${group.name} 主机列表`">
            <p v-if="!group.hosts.length" class="px-7 py-2 text-[10px] text-muted-foreground">暂无主机，可点击 + 添加</p>
            <div v-for="profile in group.hosts" :key="profile.id" class="group flex items-center rounded-lg hover:bg-muted">
              <button class="min-w-0 flex-1 px-3 py-2 text-left" :aria-label="`连接主机 ${profile.name}`" @click="promptConnect(profile)">
                <span class="flex items-center gap-2 text-xs font-medium"
                  ><Server class="h-3.5 w-3.5 shrink-0 text-primary/80" /><span class="truncate">{{ profile.name }}</span></span
                ><span class="mt-1 block truncate pl-5.5 text-[10px] text-muted-foreground">{{ profile.username }}@{{ profile.host }}:{{ profile.port }}</span>
              </button>
              <div class="mr-1 flex opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                <button class="rounded p-1 hover:bg-background" title="编辑主机" @click="edit(profile)"><Pencil class="h-3 w-3" /></button><button class="rounded p-1 text-destructive hover:bg-background" title="删除主机" @click="remove(profile)"><Trash2 class="h-3 w-3" /></button>
              </div>
            </div>
          </div>
        </div>
        <div v-if="databaseHosts.length" class="mb-4">
          <p class="px-3 py-1.5 text-[10px] text-muted-foreground">数据库关联主机</p>
          <button v-for="host in databaseHosts" :key="host.id" class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs hover:bg-muted" @click="copyDatabaseHost(host)">
            <Server class="h-3.5 w-3.5 text-muted-foreground" /><span class="truncate">{{ host.name }}</span>
          </button>
        </div>
        <p v-if="search && !groups.length" role="status" class="px-3 py-3 text-xs text-muted-foreground">没有匹配的主机或分组。</p>
        <p v-else-if="!profiles.length" class="px-3 py-3 text-xs leading-5 text-muted-foreground">添加 SSH 主机后，即可在同一会话使用终端和 SFTP 文件管理。</p>
      </div>
      <div class="border-t p-3 text-[10px] leading-4 text-muted-foreground"><KeyRound class="mb-1 h-3.5 w-3.5" />主机配置保存在本机。密码与私钥口令仅用于本次连接。</div>
    </aside>
    <div class="flex min-w-0 flex-1 flex-col">
      <div class="flex h-10 shrink-0 items-center overflow-x-auto border-b bg-muted/20" role="tablist" aria-label="终端会话">
        <div v-for="tab in tabs" :key="tab.id" class="flex h-full max-w-52 shrink-0 items-center border-r" :class="activeId === tab.id ? 'bg-background shadow-[inset_0_2px_0_var(--primary)]' : 'text-muted-foreground'">
          <button role="tab" :aria-selected="activeId === tab.id" class="flex h-full min-w-0 items-center gap-2 px-3 text-xs" @click="activeId = tab.id">
            <component :is="tab.kind === 'local' ? Terminal : Server" class="h-3.5 w-3.5 shrink-0" /><span class="truncate">{{ tab.name }}</span
            ><span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="tab.status === 'connected' ? 'bg-emerald-400' : tab.status === 'connecting' ? 'animate-pulse bg-amber-400' : 'bg-muted-foreground'" />
          </button>
          <button class="mr-1 rounded p-1 hover:bg-muted" :title="`关闭 ${tab.name}`" @click="closeTab(tab.id)"><X class="h-3 w-3" /></button>
        </div>
        <button class="mx-2 shrink-0 rounded p-1.5 text-muted-foreground hover:bg-muted" title="新建本地终端" :disabled="!desktop" @click="local()"><Plus class="h-4 w-4" /></button>
        <div class="ml-auto flex shrink-0 items-center gap-1 px-2">
          <button type="button" class="flex items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-muted" title="终端 AI Agent" @click="emit('ai')"><Bot class="h-3.5 w-3.5" />AI Agent</button
          ><button type="button" class="flex items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-muted" title="终端 MCP" @click="emit('mcp')"><PlugZap class="h-3.5 w-3.5" />MCP</button>
        </div>
      </div>
      <div v-if="!tabs.length" class="flex flex-1 items-center justify-center overflow-auto p-8">
        <div class="max-w-2xl">
          <div class="mb-8 flex items-center gap-4">
            <AppLogo class="h-16 w-16 drop-shadow-lg" />
            <div>
              <p class="mb-1 text-[10px] uppercase tracking-[0.25em] text-muted-foreground">MILIERX WORKSPACE</p>
              <h1 class="text-3xl font-semibold tracking-tight">数据与主机，在一处工作。</h1>
            </div>
          </div>
          <p class="max-w-lg text-sm leading-7 text-muted-foreground">从数据库查询到远程终端，再到文件传输。选择一个主机，或打开本地 Shell，继续你的工作。</p>
          <div class="mt-8 grid grid-cols-3 gap-3">
            <button class="workspace-card" @click="emit('database')"><Monitor class="h-5 w-5 text-primary" /><strong>数据库工作台</strong><span>连接、查询与管理数据</span></button
            ><button class="workspace-card" @click="edit()"><Server class="h-5 w-5 text-primary" /><strong>连接 SSH 主机</strong><span>终端与 SFTP 协同操作</span></button
            ><button class="workspace-card" :disabled="!desktop" @click="local()"><Terminal class="h-5 w-5 text-primary" /><strong>打开本地终端</strong><span>PowerShell、CMD、WSL</span></button>
          </div>
          <p v-if="!desktop" class="mt-5 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">终端与 SFTP 需要 MilierX 桌面版。当前浏览器预览可查看工作台和主机配置。</p>
        </div>
      </div>
      <div v-for="tab in tabs" v-show="activeId === tab.id" :key="tab.id" class="flex min-h-0 flex-1 flex-col">
        <div class="flex h-8 shrink-0 items-center gap-2 border-b px-3 text-[10px] text-muted-foreground">
          <span class="h-1.5 w-1.5 rounded-full" :class="tab.status === 'connected' ? 'bg-emerald-400' : 'bg-amber-400'" />{{ { connecting: "正在连接…", connected: "已连接", ended: "会话已结束" }[tab.status]
          }}<span v-if="tab.profile">{{ tab.profile.username }}@{{ tab.profile.host }}:{{ tab.profile.port }}</span>
          <div class="ml-auto flex gap-3">
            <button v-if="tab.status === 'ended'" class="flex items-center gap-1 hover:text-foreground" @click="reconnect(tab)"><RotateCw class="h-3 w-3" />重新连接</button
            ><button v-if="tab.sftpAvailable" class="flex items-center gap-1 hover:text-foreground" @click="tab.showFiles = !tab.showFiles"><component :is="tab.showFiles ? PanelRightClose : PanelRightOpen" class="h-3 w-3" />文件</button>
          </div>
        </div>
        <p v-if="tab.error" role="alert" class="shrink-0 break-all border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">{{ tab.error }}</p>
        <div class="flex min-h-0 flex-1">
          <TerminalPane
            class="min-w-0 flex-1"
            :session-id="tab.id"
            :active="props.active && activeId === tab.id"
            :kind="tab.kind"
            :shell="tab.shell"
            :profile="tab.profile"
            :password="tab.password"
            :passphrase="tab.passphrase"
            @ready="connected(tab, $event)"
            @ended="ended(tab)"
            @error="tab.error = $event"
          /><SftpPane v-if="tab.sftpAvailable" v-show="tab.showFiles" :session-id="tab.id" class="w-[350px] min-w-[280px] shrink-0 max-[1000px]:w-[280px]" />
        </div>
      </div>
    </div>
    <div v-if="showForm" class="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-6 backdrop-blur-sm" @keydown.esc="showForm = false">
      <form role="dialog" aria-modal="true" aria-label="SSH 主机配置" class="w-full max-w-lg rounded-2xl border bg-background p-6 shadow-2xl" @submit.prevent="save(true)">
        <div class="mb-5 flex items-center">
          <div>
            <p class="mb-1 text-[10px] uppercase tracking-widest text-muted-foreground">SSH CONNECTION</p>
            <h2 class="text-lg font-semibold">{{ editingId ? "连接主机" : "添加主机" }}</h2>
          </div>
          <button type="button" class="ml-auto rounded p-1 hover:bg-muted" aria-label="关闭主机配置" @click="showForm = false"><X class="h-4 w-4" /></button>
        </div>
        <div class="grid grid-cols-2 gap-3 text-xs">
          <label class="form-field">显示名称<input v-model="form.name" placeholder="例如：开发服务器" /></label>
          <div class="form-field">
            <label for="remote-host-group">分组</label>
            <div class="flex gap-1">
              <select id="remote-host-group" v-model="form.group" class="min-w-0 flex-1">
                <option v-for="group in allGroups" :key="group.name" :value="group.name">{{ group.name }}</option></select
              ><button type="button" class="rounded border px-2 hover:bg-muted" aria-label="在主机配置中新建分组" @click="openGroupAction('create', '', true)"><FolderPlus class="h-4 w-4" /></button>
            </div>
          </div>
          <label class="form-field">主机地址<input v-model="form.host" required placeholder="IP 或域名" spellcheck="false" /></label><label class="form-field">端口<input v-model.number="form.port" type="number" min="1" max="65535" required /></label
          ><label class="form-field">用户名<input v-model="form.username" required autocomplete="username" spellcheck="false" /></label
          ><label class="form-field"
            >认证方式<select v-model="form.authMethod">
              <option value="password">密码</option>
              <option value="key">私钥</option>
              <option value="agent">SSH Agent</option>
            </select></label
          >
        </div>
        <label v-if="form.authMethod === 'password'" class="form-field mt-3 text-xs">密码<input v-model="password" type="password" autocomplete="off" placeholder="仅用于本次连接" /></label>
        <template v-if="form.authMethod === 'key'"
          ><label class="form-field mt-3 text-xs"
            >私钥路径
            <div class="flex gap-2">
              <input v-model="form.keyPath" class="min-w-0 flex-1" required placeholder="选择本机私钥文件" /><button type="button" class="rounded border px-3" :disabled="!desktop" @click="pickKey"><FileUp class="h-4 w-4" /></button></div></label
          ><label class="form-field mt-3 text-xs">私钥口令<input v-model="passphrase" type="password" autocomplete="off" placeholder="如无口令可留空" /></label
        ></template>
        <p v-if="form.authMethod === 'agent'" class="mt-3 text-xs leading-5 text-muted-foreground">使用本机已运行的 SSH Agent。首次连接仍需确认主机指纹。</p>
        <p v-if="formError" role="alert" class="mt-3 text-xs text-destructive">{{ formError }}</p>
        <p class="mt-4 text-[10px] leading-5 text-muted-foreground">保存主机地址与认证方式。密码及口令不写入主机配置。</p>
        <div class="mt-5 flex items-center gap-2">
          <button type="button" class="rounded-lg border px-4 py-2 text-xs hover:bg-muted" @click="save(false)">仅保存</button
          ><button type="submit" class="ml-auto flex items-center gap-2 rounded-lg bg-primary px-5 py-2 text-xs font-medium text-primary-foreground disabled:opacity-40" :disabled="!desktop"><Terminal class="h-3.5 w-3.5" />保存并连接</button>
        </div>
      </form>
    </div>
    <div v-if="groupAction" class="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-6" @click.self="groupAction = null" @keydown.esc.stop="groupAction = null">
      <form role="dialog" aria-modal="true" :aria-label="groupAction === 'create' ? '新建主机分组' : groupAction === 'rename' ? '重命名主机分组' : '删除主机分组'" class="w-full max-w-sm rounded-xl border bg-background p-5 shadow-xl" @submit.prevent="saveGroup">
        <div class="mb-4 flex items-center">
          <h2 class="text-sm font-semibold">{{ groupAction === "create" ? "新建分组" : groupAction === "rename" ? "重命名分组" : "删除分组" }}</h2>
          <button type="button" class="ml-auto rounded p-1 hover:bg-muted" aria-label="关闭分组管理" @click="groupAction = null"><X class="h-4 w-4" /></button>
        </div>
        <label v-if="groupAction !== 'delete'" class="form-field text-xs">分组名称<input ref="groupInput" v-model="groupDraft" required maxlength="128" placeholder="例如：开发环境" /></label>
        <p v-else class="text-sm leading-6 text-muted-foreground">删除分组“{{ groupTarget }}”？其中的 {{ profiles.filter((profile) => profile.group === groupTarget).length }} 台主机会移到默认分组，已连接的会话继续保留。</p>
        <p v-if="groupError" role="alert" class="mt-3 text-xs text-destructive">{{ groupError }}</p>
        <div class="mt-5 flex justify-end gap-2">
          <button type="button" class="rounded border px-3 py-2 text-xs hover:bg-muted" @click="groupAction = null">取消</button
          ><button type="submit" class="rounded px-3 py-2 text-xs font-medium" :class="groupAction === 'delete' ? 'bg-destructive text-destructive-foreground' : 'bg-primary text-primary-foreground'">{{ groupAction === "delete" ? "删除分组" : "保存分组" }}</button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.workspace-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 20px;
  text-align: left;
  background: color-mix(in srgb, var(--muted) 15%, transparent);
  transition: background 0.15s;
}
.workspace-card:hover {
  background: var(--muted);
}
.workspace-card strong {
  font-size: 12px;
  font-weight: 600;
}
.workspace-card span {
  font-size: 10px;
  color: var(--muted-foreground);
}
.workspace-card:disabled {
  opacity: 0.5;
}
.form-field {
  display: flex;
  flex-direction: column;
  gap: 7px;
  color: var(--muted-foreground);
}
.form-field input,
.form-field select {
  height: 36px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--background);
  padding: 0 10px;
  color: var(--foreground);
  outline: none;
}
.form-field input:focus,
.form-field select:focus {
  border-color: var(--primary);
}
</style>
