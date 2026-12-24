<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onBeforeUnmount, watch } from "vue";
import { uuid } from "@/lib/common/utils";
import { open } from "@tauri-apps/plugin-dialog";
import { Activity, Terminal, Server, Plus, Search, X, Pencil, Trash2, FileUp, Monitor, ChevronDown, PanelRightClose, PanelRightOpen, RotateCw, FolderPlus, Bot, PlugZap } from "@lucide/vue";
import TerminalPane from "./TerminalPane.vue";
import HostImportDialog from "./HostImportDialog.vue";
import TerminalAppearanceDialog from "./TerminalAppearanceDialog.vue";
import SftpPane from "./SftpPane.vue";
import HostMonitorPane from "./HostMonitorPane.vue";
import { addHostGroup, credentialScope, deleteHostGroup, DEFAULT_HOST_GROUP, HOST_WORKSPACE_RESTORED, hostProtocols, normalizeHostGroups, readHostGroups, readHostProfiles, renameHostGroup, sanitizeProfile, saveHostWorkspace, remoteInvoke, terminalConnectionFields, usesKey, usesPassword, type CredentialStatus, type HostProfile, type HostProtocol, type HostWorkspace, type TerminalKind } from "@/lib/remote/workspace";
import { maxHosts, planHostImport, type HostImportResult } from "@/lib/remote/hostImport";
import { readTerminalAppearance } from "@/lib/remote/terminalThemes";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { isWindows } from "@/lib/backend/platform";
import type { RemoteSessionContext } from "@/lib/remote/context";

const props = defineProps<{ active: boolean; aiOpen?: boolean; mcpOpen?: boolean }>();
const emit = defineEmits<{ ai: []; mcp: []; context: [context: RemoteSessionContext | null] }>();
interface SessionTab {
  id: string;
  name: string;
  kind: TerminalKind;
  shell?: string;
  profile?: HostProfile;
  password: string;
  passphrase: string;
  useSavedCredentials?: boolean;
  rememberOnConnect?: boolean;
  connectionFailed?: boolean;
  status: "connecting" | "connected" | "ended";
  error: string;
  sftpAvailable: boolean;
  showFiles: boolean;
  showMonitor?: boolean;
}
const desktop = isTauriRuntime();
const windowsDesktop = desktop && isWindows();
const canSaveCredentials = windowsDesktop;
const profiles = ref(readHostProfiles());
const hostGroups = ref(readHostGroups(profiles.value));
const search = ref("");
const searchInput = ref<HTMLInputElement>();
const tabs = ref<SessionTab[]>([]);
const activeId = ref("");
const activeTab = computed(() => tabs.value.find((candidate) => candidate.id === activeId.value));
watch(
  (): RemoteSessionContext | null => {
    const tab = activeTab.value;
    return tab && tab.kind !== "telnet" ? { sessionId: tab.id, name: tab.name, kind: tab.kind, shell: tab.shell, host: tab.profile?.host, username: tab.profile?.username, status: tab.status, sftpAvailable: tab.sftpAvailable } : null;
  },
  (context) => emit("context", context),
  { immediate: true },
);
const showForm = ref(false);
const reconnectingId = ref<string | null>(null);
const formError = ref("");
const testStatus = ref("");
const testing = ref(false);
const workspaceError = ref("");
const workspaceStatus = ref("");
const appearance = ref(readTerminalAppearance());
const emptyProfile = (group = DEFAULT_HOST_GROUP): HostProfile => ({ id: uuid(), name: "", group, host: "", port: 22, username: "root", authMethod: "password", keyPath: "" });
const form = ref(emptyProfile());
const protocol = computed(() => form.value.protocol ?? "ssh");
const sshForm = computed(() => protocol.value === "ssh");
const externalViewer = computed(() => protocol.value === "rdp" || protocol.value === "vnc");
const password = ref("");
const passphrase = ref("");
const remember = ref(false);
const useSaved = ref(true);
const saving = ref(false);
const saved = ref<CredentialStatus>();
const loadingCredentials = ref(false);
const credentialError = ref("");
const revealedPassword = ref<string>();
const revealingPassword = ref(false);
let revealRevision = 0;
const credentialWrites = new Map<string, Promise<unknown>>();
const needsPassword = computed(() => sshForm.value && usesPassword(form.value.authMethod));
const needsKey = computed(() => sshForm.value && usesKey(form.value.authMethod));
const hasSaved = computed(() => !!(saved.value?.password || saved.value?.passphrase));
const scopeKey = computed(() => JSON.stringify(credentialScope(form.value)));
const formTitle = ref("添加主机");
const hostInput = ref<HTMLInputElement>();
const formBusy = computed(() => saving.value || testing.value);
let returnFocus: HTMLElement | null = null;

watch([showForm, scopeKey, password, passphrase, useSaved, protocol], () => {
  testStatus.value = "";
  formError.value = "";
}, { flush: "sync" });

watch(() => [showForm.value, scopeKey.value] as const, ([visible], _, onCleanup) => {
  saved.value = undefined;
  credentialError.value = "";
  loadingCredentials.value = false;
  let current = true;
  onCleanup(() => { current = false; });
  const scope = credentialScope(form.value);
  if (!visible || !canSaveCredentials || !(needsPassword.value || needsKey.value)) return;
  const persisted = profiles.value.find((profile) => profile.id === scope.profileId);
  if (!persisted || JSON.stringify(credentialScope(persisted)) !== scopeKey.value) return;
  loadingCredentials.value = true;
  void remoteInvoke<CredentialStatus>("host_credentials_status", { scope }).then((status) => {
    if (current) saved.value = status;
  }, () => {
    if (current) credentialError.value = "无法查询已保存的凭据，仍可输入凭据连接。";
  }).finally(() => {
    if (current) loadingCredentials.value = false;
  });
});

function hideSavedPassword() {
  revealRevision++;
  revealedPassword.value = undefined;
  revealingPassword.value = false;
}

watch([() => props.active, showForm, scopeKey, () => saved.value?.password, password, useSaved], hideSavedPassword, { flush: "sync" });

async function toggleSavedPassword() {
  if (revealedPassword.value !== undefined) {
    hideSavedPassword();
    return;
  }
  if (!props.active || !showForm.value || !saved.value?.password || revealingPassword.value) return;
  const revision = ++revealRevision;
  revealingPassword.value = true;
  credentialError.value = "";
  try {
    const value = await remoteInvoke<string>("host_credentials_reveal_password", { scope: credentialScope(form.value) });
    if (revision === revealRevision) revealedPassword.value = value;
  } catch {
    if (revision === revealRevision) credentialError.value = "无法读取已保存的密码。";
  } finally {
    if (revision === revealRevision) revealingPassword.value = false;
  }
}

function authChanged() {
  password.value = passphrase.value = "";
  remember.value = false;
  useSaved.value = true;
}
function switchProtocol(event: Event) {
  const selected = (event.target as HTMLSelectElement).value as HostProtocol;
  if (form.value.port === hostProtocols[protocol.value].port) form.value.port = hostProtocols[selected].port;
  form.value.protocol = selected;
  if (selected === "ssh" && !form.value.username) {
    form.value.username = "root";
    form.value.authMethod = "password";
  }
  formError.value = "";
  authChanged();
}
function hostEndpoint(profile: HostProfile) {
  const host = profile.host.includes(":") && !profile.host.startsWith("[") ? `[${profile.host}]` : profile.host;
  return `${profile.username ? `${profile.username}@` : ""}${host}:${profile.port}`;
}

watch(showForm, (open) => {
  if (!open) {
    password.value = "";
    passphrase.value = "";
    reconnectingId.value = null;
    returnFocus?.focus();
    returnFocus = null;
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
      const hosts = profiles.value.filter((profile) => profile.group === group.name && (!query || [profile.name, profile.host, profile.username, profile.group, hostProtocols[profile.protocol ?? "ssh"].label].some((value) => value.toLowerCase().includes(query))));
      return { ...group, hosts, collapsed: !query && group.collapsed };
    })
    .filter((group) => !query || group.name.toLowerCase().includes(query) || group.hosts.length > 0);
});
function edit(profile?: HostProfile, group = DEFAULT_HOST_GROUP, title = profile ? "编辑主机" : "添加主机") {
  if (formBusy.value) return;
  if (!showForm.value && document.activeElement instanceof HTMLElement) returnFocus = document.activeElement;
  reconnectingId.value = null;
  form.value = profile ? { ...profile } : emptyProfile(group);
  authChanged();
  saved.value = undefined;
  formError.value = credentialError.value = "";
  workspaceStatus.value = "";
  formTitle.value = title;
  showForm.value = true;
  void nextTick(() => hostInput.value?.focus());
}
function dismissForm() {
  if (!formBusy.value) showForm.value = false;
}
function keepFormFocus(event: KeyboardEvent) {
  if (!(event.currentTarget instanceof HTMLFormElement)) return;
  const controls = event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, select:enabled");
  const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
  if (document.activeElement !== edge) return;
  event.preventDefault();
  (event.shiftKey ? controls[controls.length - 1] : controls[0])?.focus();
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
async function importHosts(source: HostImportResult) {
  const current = readHostProfiles();
  const { additions, passwords } = planHostImport(current, source, canSaveCredentials);
  if (current.length + additions.length > maxHosts) throw new Error(`工作台最多可保存 ${maxHosts} 条连接。`);
  if (additions.length) {
    const next = [...current, ...additions];
    applyWorkspace({ profiles: next, groups: normalizeHostGroups(readHostGroups(current), next) });
  }
  let stored = 0;
  let kept = 0;
  let failed = 0;
  for (const { profile, password } of passwords.values()) {
    await credentialWrites.get(profile.id)?.catch(() => {});
    const write = remoteInvoke<boolean>("host_credentials_import_password", { scope: credentialScope(profile), password });
    credentialWrites.set(profile.id, write);
    try {
      if (await write) stored++;
      else kept++;
    } catch {
      failed++;
    } finally {
      if (credentialWrites.get(profile.id) === write) credentialWrites.delete(profile.id);
    }
  }
  workspaceStatus.value = `已导入 ${additions.length} 条连接${stored ? `，保存了 ${stored} 个 SSH 密码` : ""}${kept ? `，保留了 ${kept} 个已有密码` : ""}。`;
  workspaceError.value = failed ? `${failed} 个 SSH 密码保存失败。可重新导入同一批连接补充密码。` : "";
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
function formConnection() {
  if (!form.value.host.trim()) throw new Error("请填写主机地址。");
  if (sshForm.value && !form.value.username.trim()) throw new Error("请填写 SSH 用户名。");
  if (!Number.isInteger(Number(form.value.port)) || Number(form.value.port) < 1 || Number(form.value.port) > 65535) throw new Error("端口应在 1–65535 之间。");
  if (needsKey.value && !form.value.keyPath.trim()) throw new Error("请选择私钥文件。");
  const profile = sanitizeProfile(form.value);
  const secret = needsPassword.value ? password.value : "";
  const phrase = needsKey.value ? passphrase.value : "";
  const previous = profiles.value.find((candidate) => candidate.id === profile.id);
  const scope = credentialScope(profile);
  const identityChanged = previous && JSON.stringify(credentialScope(previous)) !== JSON.stringify(scope);
  const useExisting = canSaveCredentials && !!previous && !identityChanged && useSaved.value &&
    !!((saved.value?.password && !secret) || (saved.value?.passphrase && !phrase));
  return { profile, secret, phrase, previous, scope, identityChanged, useExisting };
}
async function testConnection() {
  if (!desktop || formBusy.value || loadingCredentials.value) return;
  testing.value = true;
  testStatus.value = formError.value = "";
  try {
    const { profile, secret, phrase, useExisting } = formConnection();
    const outcome = await remoteInvoke<"authenticated" | "reachable">("terminal_test", { config: {
      ...terminalConnectionFields(profile, secret, phrase, useExisting),
      kind: profile.protocol ?? "ssh",
    } });
    testStatus.value = outcome === "authenticated" ? "SSH 连接成功，身份验证已通过。" : "端口可达。登录验证请在连接后完成。";
  } catch (cause) {
    formError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    testing.value = false;
  }
}
async function save(connect = false) {
  if (formBusy.value || (connect && (loadingCredentials.value || !desktop || (externalViewer.value && !windowsDesktop)))) return;
  saving.value = true;
  formError.value = "";
  try {
    const { profile, secret, phrase, previous, scope, identityChanged, useExisting } = formConnection();
    const shouldRemember = canSaveCredentials && remember.value && !!(secret || phrase);
    const nextProfiles = profiles.value.filter((candidate) => candidate.id !== profile.id);
    const previousIndex = profiles.value.findIndex((candidate) => candidate.id === profile.id);
    if (previousIndex >= 0) nextProfiles.splice(previousIndex, 0, profile);
    else nextProfiles.push(profile);
    if (previous && identityChanged && canSaveCredentials && (previous.protocol ?? "ssh") === "ssh") {
      await credentialWrites.get(profile.id);
      await remoteInvoke("host_credentials_forget", { scope: credentialScope(previous) });
    }
    applyWorkspace({ profiles: nextProfiles, groups: normalizeHostGroups(hostGroups.value, nextProfiles) });
    if (!connect && shouldRemember) {
      await remoteInvoke("host_credentials_save", { scope, credentials: { password: secret, passphrase: phrase } });
    }
    if (connect) {
      if (profile.protocol === "rdp" || profile.protocol === "vnc") {
        const client = await remoteInvoke<string>("remote_desktop_open", { protocol: profile.protocol, host: profile.host, port: profile.port });
        workspaceStatus.value = `已打开 ${client}。请在客户端窗口完成连接。`;
      } else {
        connectTerminal(profile, secret, phrase, useExisting, shouldRemember);
      }
      if (reconnectingId.value) await closeTab(reconnectingId.value);
    }
    showForm.value = false;
    password.value = passphrase.value = "";
  } catch (e) {
    formError.value = e instanceof Error ? e.message : String(e);
  } finally {
    saving.value = false;
  }
}
async function forgetCredentials() {
  if (saving.value) return;
  hideSavedPassword();
  saving.value = true;
  formError.value = "";
  try {
    await credentialWrites.get(form.value.id);
    await remoteInvoke("host_credentials_forget", { scope: credentialScope(form.value) });
    saved.value = undefined;
    remember.value = false;
  } catch (error) {
    formError.value = String(error);
  } finally {
    saving.value = false;
  }
}
function connectTerminal(profile: HostProfile, secret = "", phrase = "", useSavedCredentials = false, rememberOnConnect = false) {
  if (!desktop) return;
  const id = uuid();
  const kind = profile.protocol === "telnet" ? "telnet" : "ssh";
  tabs.value.push({ id, name: profile.name, kind, profile: { ...profile }, password: secret, passphrase: phrase, useSavedCredentials, rememberOnConnect, status: "connecting", error: "", sftpAvailable: false, showFiles: kind === "ssh" });
  activeId.value = id;
}
function promptConnect(profile: HostProfile) {
  edit(profile, profile.group, "连接主机");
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
  const profile = tab.profile;
  const current = profile && profiles.value.find((candidate) => candidate.id === profile.id);
  if (tab.rememberOnConnect && profile && current && JSON.stringify(credentialScope(current)) === JSON.stringify(credentialScope(profile))) {
    const write = remoteInvoke("host_credentials_save", {
      scope: credentialScope(profile),
      credentials: { password: tab.password, passphrase: tab.passphrase },
    }).catch((error) => { workspaceError.value = `连接成功，凭据保存失败：${error}`; });
    credentialWrites.set(profile.id, write);
    void write.finally(() => {
      if (credentialWrites.get(profile.id) === write) credentialWrites.delete(profile.id);
    });
  }
  tab.rememberOnConnect = false;
  tab.password = tab.passphrase = "";
}
function ended(tab: SessionTab) {
  tab.connectionFailed = tab.status === "connecting";
  tab.status = "ended";
  tab.sftpAvailable = false;
  tab.showMonitor = false;
  tab.rememberOnConnect = false;
  tab.password = tab.passphrase = "";
}
function toggleFiles(tab: SessionTab) {
  tab.showFiles = tab.showMonitor || !tab.showFiles;
  tab.showMonitor = false;
}
async function closeTab(id: string) {
  await remoteInvoke("terminal_close", { sessionId: id }).catch(() => {});
  const index = tabs.value.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  tabs.value.splice(index, 1);
  if (activeId.value === id) activeId.value = tabs.value[Math.min(index, tabs.value.length - 1)]?.id || "";
}
async function reconnect(tab: SessionTab) {
  if (tab.profile) {
    const profile = profiles.value.find((candidate) => candidate.id === tab.profile?.id) ?? tab.profile;
    edit(profile, profile.group, "重新连接");
    useSaved.value = !tab.connectionFailed;
    reconnectingId.value = tab.id;
  } else {
    await closeTab(tab.id);
    local(tab.shell);
  }
}
async function remove(profile: HostProfile) {
  if (!window.confirm(`删除主机配置“${profile.name}”及已保存的凭据？已打开的会话会继续保留。`)) return;
  try {
    if (canSaveCredentials && (profile.protocol ?? "ssh") === "ssh") {
      await credentialWrites.get(profile.id);
      await remoteInvoke("host_credentials_forget", { scope: credentialScope(profile) });
    }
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
function reloadSyncedHosts() {
  profiles.value = readHostProfiles();
  hostGroups.value = readHostGroups(profiles.value);
}
onMounted(() => window.addEventListener(HOST_WORKSPACE_RESTORED, reloadSyncedHosts));
onBeforeUnmount(() => {
  hideSavedPassword();
  window.removeEventListener(HOST_WORKSPACE_RESTORED, reloadSyncedHosts);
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
    <aside aria-label="终端主机" class="flex w-60 max-w-[55%] shrink-0 flex-col border-r bg-muted/15">
      <div class="flex h-14 items-center gap-2 border-b px-3">
        <Server class="h-4 w-4 text-primary" /><span class="text-sm font-semibold">主机</span><button class="ml-auto rounded p-1.5 hover:bg-muted" title="新建分组" aria-label="新建分组" @click="openGroupAction('create')"><FolderPlus class="h-4 w-4" /></button
        ><button class="rounded p-1.5 hover:bg-muted" title="添加主机" aria-label="添加主机" @click="edit()"><Plus class="h-4 w-4" /></button>
      </div>
      <div class="p-3">
        <div class="flex items-center gap-2 rounded-lg border bg-background px-2.5 py-2"><Search class="h-3.5 w-3.5 text-muted-foreground" /><input ref="searchInput" v-model="search" placeholder="搜索主机或分组" aria-label="搜索主机" class="w-full bg-transparent text-xs outline-none" /></div>
        <div class="mt-2 flex gap-2">
          <HostImportDialog :groups="allGroups" :profiles="profiles" :allow-passwords="canSaveCredentials" :commit="importHosts" />
          <TerminalAppearanceDialog :appearance="appearance" @saved="appearance = $event" />
        </div>
      </div>
      <p v-if="workspaceError" role="alert" class="px-3 pb-2 text-xs text-destructive">{{ workspaceError }}</p>
      <p v-if="workspaceStatus" role="status" class="px-3 pb-2 text-xs text-muted-foreground">{{ workspaceStatus }}</p>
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
                  ><component :is="profile.protocol === 'rdp' || profile.protocol === 'vnc' ? Monitor : Server" class="h-3.5 w-3.5 shrink-0 text-primary/80" /><span class="truncate">{{ profile.name }}</span></span
                ><span class="mt-1 block truncate pl-5.5 text-[10px] text-muted-foreground">{{ hostProtocols[profile.protocol ?? "ssh"].label }} · {{ hostEndpoint(profile) }}</span>
              </button>
              <div class="mr-1 flex opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                <button class="rounded p-1 hover:bg-background" title="编辑主机" @click="edit(profile)"><Pencil class="h-3 w-3" /></button><button class="rounded p-1 text-destructive hover:bg-background" title="删除主机" @click="remove(profile)"><Trash2 class="h-3 w-3" /></button>
              </div>
            </div>
          </div>
        </div>
        <p v-if="search && !groups.length" role="status" class="px-3 py-3 text-xs text-muted-foreground">没有匹配的主机或分组。</p>
        <p v-else-if="!profiles.length" class="px-3 py-3 text-xs leading-5 text-muted-foreground">添加 SSH、RDP、Telnet 或 VNC 主机。</p>
      </div>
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
          <button type="button" class="flex items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-muted aria-pressed:bg-muted disabled:opacity-40" :aria-pressed="!!aiOpen" :title="activeTab?.kind === 'telnet' ? 'Telnet 会话不支持 AI Agent' : '终端 AI Agent'" :disabled="activeTab?.kind === 'telnet' && !aiOpen" @click="emit('ai')"><Bot class="h-3.5 w-3.5" />AI Agent</button
          ><button type="button" class="flex items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-muted aria-pressed:bg-muted disabled:opacity-40" :aria-pressed="!!mcpOpen" :title="activeTab?.kind === 'telnet' ? 'Telnet 会话不支持 MCP' : '终端 MCP'" :disabled="activeTab?.kind === 'telnet' && !mcpOpen" @click="emit('mcp')"><PlugZap class="h-3.5 w-3.5" />MCP</button>
        </div>
      </div>
      <div v-if="!tabs.length" class="flex flex-1 items-center justify-center overflow-auto p-8">
        <div class="w-full max-w-lg">
          <Terminal class="mb-4 size-7 text-primary" aria-hidden="true" />
          <h1 class="text-xl font-semibold tracking-tight">暂无终端会话</h1>
          <p class="mt-2 text-sm leading-6 text-muted-foreground">从左侧选择主机，或打开本地终端。</p>
          <div class="mt-5 grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3">
            <button type="button" class="workspace-card" @click="edit()"><Server class="size-4 text-primary" /><strong>添加远程主机</strong><span>SSH、RDP、Telnet、VNC</span></button>
            <button type="button" class="workspace-card" :disabled="!desktop" @click="local()"><Terminal class="size-4 text-primary" /><strong>打开本地终端</strong><span>PowerShell、CMD、WSL</span></button>
          </div>
          <p v-if="!desktop" class="mt-5 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">终端与 SFTP 需要 MilierX 桌面版。当前浏览器预览可查看工作台和主机配置。</p>
        </div>
      </div>
      <div v-for="tab in tabs" v-show="activeId === tab.id" :key="tab.id" class="flex min-h-0 flex-1 flex-col">
        <div class="flex h-8 shrink-0 items-center gap-2 border-b px-3 text-[10px] text-muted-foreground">
          <span class="h-1.5 w-1.5 rounded-full" :class="tab.status === 'connected' ? 'bg-emerald-400' : tab.status === 'connecting' ? 'bg-amber-400' : 'bg-muted-foreground'" />{{ tab.connectionFailed ? "连接失败" : { connecting: "正在连接…", connected: "已连接", ended: "会话已结束" }[tab.status]
          }}<span v-if="tab.profile">{{ hostProtocols[tab.profile.protocol ?? "ssh"].label }} · {{ hostEndpoint(tab.profile) }}</span>
          <div class="ml-auto flex gap-3">
            <button v-if="tab.status === 'connecting'" type="button" class="hover:text-foreground" @click="closeTab(tab.id)">取消连接</button>
            <button v-if="tab.status === 'ended'" class="flex items-center gap-1 hover:text-foreground" @click="reconnect(tab)"><RotateCw class="h-3 w-3" />重新连接</button
            >
            <button v-if="tab.kind === 'ssh' && tab.status === 'connected'" type="button" class="flex items-center gap-1 hover:text-foreground" :class="{ 'text-foreground': tab.showMonitor }" :aria-pressed="!!tab.showMonitor" @click="tab.showMonitor = !tab.showMonitor">
              <Activity class="size-3" />系统监控
            </button>
            <button v-if="tab.sftpAvailable" type="button" class="flex items-center gap-1 hover:text-foreground" :aria-pressed="tab.showFiles && !tab.showMonitor" @click="toggleFiles(tab)"><component :is="tab.showFiles && !tab.showMonitor ? PanelRightClose : PanelRightOpen" class="size-3" />文件</button>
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
            :use-saved-credentials="tab.useSavedCredentials"
            :theme="appearance.theme"
            @ready="connected(tab, $event)"
            @ended="ended(tab)"
            @error="tab.error = $event"
          />
          <SftpPane v-if="tab.sftpAvailable" v-show="tab.showFiles && !tab.showMonitor" :session-id="tab.id" class="w-[350px] min-w-[280px] shrink-0 max-[1000px]:w-[280px]" />
          <HostMonitorPane
            v-if="tab.kind === 'ssh' && tab.status === 'connected'"
            v-show="tab.showMonitor"
            :session-id="tab.id"
            :name="tab.name"
            :host="tab.profile?.host || ''"
            :enabled="!!tab.showMonitor"
            :active="props.active && activeId === tab.id"
            class="w-[340px] shrink-0 max-[1000px]:w-[270px]"
            @stop="tab.showMonitor = false"
          />
        </div>
      </div>
    </div>
    <div v-if="showForm" class="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm" @keydown.esc.stop="dismissForm">
      <form role="dialog" aria-modal="true" :aria-label="`${hostProtocols[protocol].label} 主机配置`" class="max-h-full w-full max-w-xl overflow-y-auto rounded-xl border bg-background p-5 shadow-2xl" @submit.prevent="save(desktop)" @keydown.tab="keepFormFocus">
        <header class="mb-5 flex items-center gap-2">
          <Server class="size-4 text-primary" />
          <h2 class="text-base font-semibold">{{ formTitle }}</h2>
          <button type="button" class="ml-auto rounded p-1 hover:bg-muted" aria-label="关闭主机配置" :disabled="formBusy" @click="dismissForm"><X class="size-4" /></button>
        </header>
        <fieldset :disabled="formBusy" class="min-w-0">
          <div class="grid grid-cols-[minmax(0,1fr)_minmax(6rem,0.6fr)] gap-3 text-xs">
            <label class="form-field col-span-2">连接协议
              <select :value="protocol" @change="switchProtocol">
                <option v-for="(item, value) in hostProtocols" :key="value" :value="value">{{ item.label }}</option>
              </select>
            </label>
            <label class="form-field">主机地址<input ref="hostInput" v-model="form.host" required placeholder="IP 或域名" spellcheck="false" /></label>
            <label class="form-field">端口<input v-model.number="form.port" type="number" min="1" max="65535" required /></label>
            <label v-if="sshForm" class="form-field">用户名<input v-model="form.username" required autocomplete="username" spellcheck="false" /></label>
            <label class="form-field">显示名称<input v-model="form.name" placeholder="例如：开发服务器" /></label>
            <div class="form-field">
              <label for="remote-host-group">分组</label>
              <div class="flex gap-1">
                <select id="remote-host-group" v-model="form.group" class="min-w-0 flex-1">
                  <option v-for="group in allGroups" :key="group.name" :value="group.name">{{ group.name }}</option>
                </select>
                <button type="button" class="rounded border px-2 hover:bg-muted" aria-label="在主机配置中新建分组" @click="openGroupAction('create', '', true)"><FolderPlus class="size-4" /></button>
              </div>
            </div>
            <label v-if="sshForm" class="form-field">
              认证方式
              <select v-model="form.authMethod" @change="authChanged">
                <option value="password">密码</option>
                <option value="key">私钥</option>
                <option value="key+password">私钥＋密码</option>
                <option value="agent">SSH Agent</option>
                <option value="keyboard-interactive">键盘交互（验证码 / MFA）</option>
                <option value="none">无凭据</option>
              </select>
            </label>
          </div>
          <div v-if="needsPassword || needsKey" class="mt-4 space-y-3 rounded-lg border bg-muted/15 p-3 text-xs">
            <div v-if="needsKey" class="form-field">
              <label for="remote-host-key">私钥路径</label>
              <div class="flex gap-2">
                <input id="remote-host-key" v-model="form.keyPath" class="min-w-0 flex-1" required placeholder="选择本机私钥文件" />
                <button type="button" class="rounded border px-3" :disabled="!desktop" aria-label="选择私钥文件" @click="pickKey"><FileUp class="size-4" /></button>
              </div>
            </div>
            <label v-if="needsKey" class="form-field">私钥口令<input v-model="passphrase" type="password" autocomplete="off" :placeholder="useSaved && saved?.passphrase ? '已保存，可留空' : '如无口令可留空'" /></label>
            <label v-if="needsPassword" class="form-field">密码<input v-model="password" type="password" autocomplete="off" :placeholder="useSaved && saved?.password ? '已保存，可留空' : '输入 SSH 登录密码'" /></label>
            <div v-if="canSaveCredentials" class="space-y-2 border-t pt-2.5">
              <div v-if="hasSaved" class="flex flex-wrap items-center justify-between gap-2">
                <label class="flex items-center gap-2"><input v-model="useSaved" type="checkbox" />使用已保存的凭据</label>
                <button v-if="saved?.password" type="button" class="hover:underline" :disabled="revealingPassword" :aria-expanded="revealedPassword !== undefined" @click="toggleSavedPassword">{{ revealedPassword === undefined ? "查看密码" : "隐藏密码" }}</button>
                <button type="button" class="text-destructive hover:underline" @click="forgetCredentials">移除已保存的凭据</button>
              </div>
              <label v-if="revealedPassword !== undefined" class="form-field">已保存的密码<input type="text" :value="revealedPassword" autocomplete="off" spellcheck="false" readonly /></label>
              <label class="flex items-center gap-2">
                <input v-model="remember" type="checkbox" />
                {{ hasSaved ? "保存新输入的凭据" : "将凭据保存到 Windows 凭据管理器" }}
              </label>
              <p v-if="remember" class="text-muted-foreground">选择连接时，认证成功后保存。也可以选择「仅保存」。</p>
              <p v-if="loadingCredentials" role="status" class="text-muted-foreground">正在查询已保存的凭据…</p>
              <p v-if="credentialError" role="status" class="text-muted-foreground">{{ credentialError }}</p>
            </div>
          </div>
          <p v-else-if="protocol === 'telnet'" class="mt-3 text-xs leading-5 text-amber-700 dark:text-amber-300">Telnet 以明文传输输入和密码。仅在可信网络中使用，并按终端提示登录。</p>
          <p v-else-if="externalViewer" class="mt-3 text-xs leading-5 text-muted-foreground">{{ !windowsDesktop ? "请在 MilierX Windows 桌面版打开这项连接。" : protocol === "rdp" ? "在 Windows 远程桌面窗口中登录。" : "请安装 TigerVNC 或 TightVNC Viewer，并在客户端窗口中登录。" }}</p>
          <p v-else-if="form.authMethod === 'agent'" class="mt-3 text-xs leading-5 text-muted-foreground">使用本机 SSH Agent 中已加载的密钥。</p>
          <p v-else-if="form.authMethod === 'keyboard-interactive'" class="mt-3 text-xs leading-5 text-muted-foreground">连接时根据服务器提示输入密码、验证码或其他验证信息。</p>
          <p v-else class="mt-3 text-xs leading-5 text-muted-foreground">适用于允许无凭据认证的 SSH 服务。</p>
        </fieldset>
        <p v-if="formError" role="alert" class="mt-3 text-xs text-destructive">{{ formError }}</p>
        <p v-if="testing || testStatus" role="status" class="mt-3 text-xs text-foreground">{{ testing ? "正在测试连接…" : testStatus }}</p>
        <footer class="mt-5 flex flex-wrap items-center justify-end gap-2 border-t pt-4">
          <button v-if="desktop" type="button" class="mr-auto rounded-lg border px-3 py-2 text-xs hover:bg-muted disabled:opacity-40" :disabled="formBusy || loadingCredentials" @click="testConnection">测试连接</button>
          <button type="button" class="rounded-lg px-3 py-2 text-xs hover:bg-muted" :disabled="formBusy" @click="dismissForm">取消</button>
          <button type="button" class="rounded-lg border px-4 py-2 text-xs hover:bg-muted disabled:opacity-40" :disabled="formBusy" @click="save(false)">仅保存</button>
          <button v-if="desktop" type="submit" class="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground disabled:opacity-40" :disabled="formBusy || loadingCredentials || (externalViewer && !windowsDesktop)">
            <component :is="externalViewer ? Monitor : Terminal" class="size-3.5" />{{ saving ? "正在处理…" : formTitle === "添加主机" ? "保存并连接" : "连接" }}
          </button>
        </footer>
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
