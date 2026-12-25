<script setup lang="ts">
import { ref, computed, defineAsyncComponent, nextTick, onMounted, onBeforeUnmount, watch } from "vue";
import { useResizeObserver } from "@vueuse/core";
import type { LibraryKind } from "@/lib/remote/terminalLibrary";
import { uuid } from "@/lib/common/utils";
import { open } from "@tauri-apps/plugin-dialog";
import { Terminal, Server, Plus, Search, X, Pencil, Trash2, Folder, Gauge, LayoutList, PanelLeftClose, PanelLeftOpen, FolderPlus, Bot, PlugZap, Star, Clock3, TrendingUp, Copy, ArrowUpDown, ArrowUp, ArrowDown } from "@lucide/vue";
import { useToast } from "@/composables/useToast";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useHostShortcuts, type HostView } from "@/lib/remote/hostShortcuts";
import HostConnectionDialog from "./HostConnectionDialog.vue";
import TerminalPane from "./TerminalPane.vue";
import HostImportDialog from "./HostImportDialog.vue";
import TerminalAppearanceDialog from "./TerminalAppearanceDialog.vue";
import SessionLayout from "./SessionLayout.vue";
import { addHostGroup, credentialScope, deleteHostGroup, DEFAULT_HOST_GROUP, HOST_WORKSPACE_RESTORED, hostProtocols, normalizeHostGroups, readHostGroups, readHostProfiles, renameHostGroup, sanitizeProfile, saveHostWorkspace, remoteInvoke, terminalConnectionFields, usesKey, usesPassword, type CredentialStatus, type HostProfile, type HostProtocol, type HostWorkspace, type TerminalKind } from "@/lib/remote/workspace";
import { maxHosts, planHostImport, type HostImportResult } from "@/lib/remote/hostImport";
import { hostProbeLabel, useHostProbe } from "@/lib/remote/hostProbe";
import { readTerminalAppearance } from "@/lib/remote/terminalThemes";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { isWindows } from "@/lib/backend/platform";
import type { RemoteSessionContext } from "@/lib/remote/context";

const props = defineProps<{ active: boolean; aiOpen?: boolean; mcpOpen?: boolean }>();
const TerminalLibraryPanel = defineAsyncComponent(() => import("./TerminalLibraryPanel.vue"));
const library = defineModel<LibraryKind>("library");
const libraryPanel = ref<InstanceType<typeof TerminalLibraryPanel>>();
const workArea = ref<HTMLElement>();
const workWidth = ref(1280);
const libraryExpanded = ref(false);
const sendingCommand = ref(false);
useResizeObserver(workArea, ([entry]) => {
  if (entry && entry.contentRect.width > 0) workWidth.value = entry.contentRect.width;
});
watch(library, () => { libraryExpanded.value = false; });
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
  startMonitor?: boolean;
}
const desktop = isTauriRuntime();
const windowsDesktop = desktop && isWindows();
const canSaveCredentials = windowsDesktop;
const profiles = ref(readHostProfiles());
const { mode: probeMode, state: probeState, running: runningProbes, batch: probeBatch, testOne, testBatch, stopBatch, parallelLimit } = useHostProbe(profiles, windowsDesktop);
const probeSummary = ref("");
const probeDescription = computed(() => probeMode.value === "icmp" ? "ICMP Ping 往返时间，不验证服务端口" : "TCP 端口连接耗时，不验证登录");
const hostGroups = ref(readHostGroups(profiles.value));
const search = ref("");
const searchInput = ref<HTMLInputElement>();
const protocolFilter = ref<HostProtocol | "all">("all");
const groupFilter = ref<string>();
const groupsOpen = ref(true);
const tabs = ref<SessionTab[]>([]);
type SessionHandle = Pick<InstanceType<typeof SessionLayout>, "openSearch" | "sendCommand">;
const panes = new Map<string, SessionHandle>();
function registerPane(id: string, instance: unknown) {
  if (instance && typeof instance === "object" && "openSearch" in instance && typeof instance.openSearch === "function") {
    panes.set(id, instance as SessionHandle);
  } else panes.delete(id);
}
const activeId = ref("");
const activeTab = computed(() => tabs.value.find((candidate) => candidate.id === activeId.value));
const libraryNarrow = computed(() => workWidth.value < (activeId.value ? 680 : 1080));
const libraryFull = computed(() => !!library.value && !sendingCommand.value && (libraryExpanded.value || libraryNarrow.value));
const commandTarget = computed(() => {
  const tab = activeTab.value;
  if (!props.active || tab?.status !== "connected" || showForm.value || groupAction.value) return undefined;
  return { id: tab.id, name: tab.profile ? tab.name + " · " + hostEndpoint(tab.profile) : tab.name };
});
function selectSession(id: string) {
  activeId.value = id;
  if (libraryFull.value) library.value = undefined;
}
async function sendCommand(id: string, text: string, execute: boolean) {
  if (sendingCommand.value || commandTarget.value?.id !== id) throw new Error("目标会话已变更，请重新预览。");
  sendingCommand.value = true;
  try {
    await nextTick();
    const pane = panes.get(id);
    if (!pane || commandTarget.value?.id !== id) throw new Error("当前终端不可用，请重新预览。");
    await pane.sendCommand(text, execute);
    libraryExpanded.value = false;
    if (libraryNarrow.value) library.value = undefined;
  } finally {
    sendingCommand.value = false;
  }
}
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
const emptyProfile = (group = DEFAULT_HOST_GROUP, protocol: HostProtocol = "ssh"): HostProfile => ({
  id: uuid(), name: "", group, host: "", port: hostProtocols[protocol].port,
  username: protocol === "ssh" ? "root" : "", authMethod: protocol === "ssh" ? "password" : "none", keyPath: "", protocol,
});
const form = ref(emptyProfile());
const protocol = computed(() => form.value.protocol ?? "ssh");
const sshForm = computed(() => protocol.value === "ssh");
const externalViewer = computed(() => protocol.value === "rdp" || protocol.value === "vnc");
const password = ref("");
const passphrase = ref("");
const remember = ref(false);
const monitorOnConnect = ref(false);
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
const scopeKey = computed(() => JSON.stringify(credentialScope(form.value)));
const formTitle = ref("添加主机");
const editor = ref<InstanceType<typeof HostConnectionDialog>>();
const formBusy = computed(() => saving.value || testing.value);
let returnFocus: HTMLElement | null = null;

watch([showForm, scopeKey, password, passphrase, useSaved, protocol, () => form.value.connectTimeoutMs,
  () => form.value.keepaliveIntervalMs, () => form.value.terminalType, () => form.value.sftpPath], () => {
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
function switchProtocol(selected: HostProtocol) {
  if (form.value.port === hostProtocols[protocol.value].port) form.value.port = hostProtocols[selected].port;
  form.value.protocol = selected;
  monitorOnConnect.value = selected === "ssh" && !!form.value.monitorOnConnect;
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
watch(groupAction, (action) => {
  if (!action && groupForHostForm.value) void nextTick(() => editor.value?.focusGroup());
});
const allGroups = computed(() => normalizeHostGroups(hostGroups.value, profiles.value));
const protocolHosts = computed(() => profiles.value.filter((profile) => protocolFilter.value === "all" || (profile.protocol ?? "ssh") === protocolFilter.value));
const { toast } = useToast();
const shortcuts = useHostShortcuts(profiles, protocolHosts, () => toast("无法保存快捷访问记录，当前更改仅在本次使用期间有效。"));
const hostView = ref<HostView>("all");
const viewOptions = {
  all: { text: "全部主机", icon: LayoutList, hint: "查看当前协议下的所有主机" },
  favorites: { text: "收藏", icon: Star, hint: "点击主机名称旁的星标加入收藏" },
  recent: { text: "最近使用", icon: Clock3, hint: "按最近使用时间排列，包含已打开外部客户端的主机" },
  frequent: { text: "常用主机", icon: TrendingUp, hint: "近 10 天使用至少 2 次的主机，按次数排序" },
};
const historyView = computed(() => hostView.value === "recent" || hostView.value === "frequent");
const viewTitle = computed(() => groupFilter.value ?? viewOptions[hostView.value].text);
const lastUsedFormatter = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
function selectView(view: HostView, group?: string) {
  shortcuts.refreshDay();
  hostView.value = view;
  groupFilter.value = group;
  sortKey.value = undefined;
}
function clearHistory() {
  if (window.confirm("清空本机所有协议的最近使用记录和常用次数？主机、收藏和已打开的会话都会保留。")) shortcuts.clearHistory();
}
async function copyHostAddress(profile: HostProfile) {
  try {
    await copyToClipboard(profile.host);
    toast("已复制主机地址");
  } catch {
    toast("无法写入剪贴板，请手动复制主机地址。");
  }
}
type SortKey = "name" | "host" | "latency";
const sortKey = ref<SortKey>();
const ascending = ref(true);
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
function toggleSort(column: SortKey) {
  if (sortKey.value !== column) {
    sortKey.value = column;
    ascending.value = true;
  } else if (ascending.value) ascending.value = false;
  else sortKey.value = undefined;
}
function sortDirection(column: SortKey) {
  return sortKey.value !== column ? "none" : ascending.value ? "ascending" : "descending";
}
function sortIcon(column: SortKey) {
  return sortKey.value !== column ? ArrowUpDown : ascending.value ? ArrowUp : ArrowDown;
}
const groupCounts = computed(() => {
  const counts = new Map<string, number>();
  for (const profile of protocolHosts.value) counts.set(profile.group, (counts.get(profile.group) ?? 0) + 1);
  return counts;
});
const visibleHosts = computed(() => {
  const query = search.value.trim().toLowerCase();
  return shortcuts.views.value[hostView.value].filter((profile) =>
    (!groupFilter.value || profile.group === groupFilter.value) &&
    (!query || [profile.name, hostEndpoint(profile), profile.group, profile.note ?? "", profile.environment ?? "", hostProtocols[profile.protocol ?? "ssh"].label].some((value) => value.toLowerCase().includes(query))),
  );
});
const sortedHosts = computed(() => {
  const key = sortKey.value;
  if (!key) return visibleHosts.value;
  const sign = ascending.value ? 1 : -1;
  return [...visibleHosts.value].sort((a, b) => {
    if (key === "latency") {
      const left = probeState(a);
      const right = probeState(b);
      if (left?.status !== "reachable") return right?.status === "reachable" ? 1 : 0;
      if (right?.status !== "reachable") return -1;
      return sign * (left.ms - right.ms);
    }
    return sign * (collator.compare(a[key], b[key]) || (key === "host" ? a.port - b.port : 0));
  });
});
watch([visibleHosts, probeMode], () => { probeSummary.value = ""; });
const pingTimedOut = computed(() => probeMode.value === "icmp" && visibleHosts.value.some(profile => probeState(profile)?.status === "timeout"));
async function testVisibleHosts() {
  const targets = visibleHosts.value;
  probeSummary.value = "";
  const done = await testBatch(targets);
  if (done !== undefined && targets === visibleHosts.value) probeSummary.value = `已处理 ${done} / ${targets.length} 台`;
}
function probeTitle(profile: HostProfile) {
  if (!desktop) return "请在 MilierX 桌面版测试延迟";
  const state = probeState(profile);
  const detail = state && "detail" in state ? state.detail : probeDescription.value;
  return state && state.status !== "testing" ? `${detail} · 点击重测` : detail;
}
const liveSessions = computed(() => {
  const sessions = new Map<string, SessionTab>();
  const current = new Map(profiles.value.map((profile) => [profile.id, profile]));
  for (const tab of tabs.value) {
    if (!tab.profile || tab.status === "ended") continue;
    const profile = current.get(tab.profile.id);
    if (!profile || profile.protocol !== tab.profile.protocol || JSON.stringify(credentialScope(profile)) !== JSON.stringify(credentialScope(tab.profile))) continue;
    if (sessions.get(profile.id)?.status !== "connected") sessions.set(profile.id, tab);
  }
  return sessions;
});
watch(allGroups, (next) => {
  if (groupFilter.value && !next.some((item) => item.name === groupFilter.value)) groupFilter.value = undefined;
});
function edit(profile?: HostProfile, group = groupFilter.value ?? DEFAULT_HOST_GROUP, title = profile ? "编辑主机" : "添加主机") {
  if (formBusy.value) return;
  if (!showForm.value && document.activeElement instanceof HTMLElement) returnFocus = document.activeElement;
  reconnectingId.value = null;
  monitorOnConnect.value = !!profile?.monitorOnConnect;
  form.value = profile ? { ...profile } : emptyProfile(group, protocolFilter.value === "all" ? "ssh" : protocolFilter.value);
  authChanged();
  saved.value = undefined;
  formError.value = credentialError.value = "";
  workspaceStatus.value = "";
  formTitle.value = title;
  showForm.value = true;
}
function dismissForm() {
  if (!formBusy.value) showForm.value = false;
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
    protocolFilter.value = "all";
    selectView("all");
    search.value = "";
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
    if (action === "create" && !groupForHostForm.value) selectView("all", name);
    if (action === "rename" && groupFilter.value === previous) groupFilter.value = name;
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
    if (!previous) {
      selectView("all", groupFilter.value ? profile.group : undefined);
      search.value = "";
      if (protocolFilter.value !== "all") protocolFilter.value = profile.protocol ?? "ssh";
    }
    if (!connect && shouldRemember) {
      await remoteInvoke("host_credentials_save", { scope, credentials: { password: secret, passphrase: phrase } });
    }
    if (connect) {
      if (profile.protocol === "rdp" || profile.protocol === "vnc") {
        const client = await remoteInvoke<string>("remote_desktop_open", { protocol: profile.protocol, host: profile.host, port: profile.port });
        shortcuts.recordUse(profile.id);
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
  const replacing = tabs.value.find(tab => tab.id === reconnectingId.value);
  let label = replacing?.profile?.name === profile.name ? replacing.name : profile.name;
  const labels = new Set(tabs.value.filter(tab => tab !== replacing).map(tab => tab.name));
  for (let index = 2; labels.has(label); index++) label = profile.name + " #" + index;
  tabs.value.push({
    id, name: label, kind, profile: { ...profile }, password: secret, passphrase: phrase, useSavedCredentials,
    rememberOnConnect, status: "connecting", error: "", sftpAvailable: false, startMonitor: kind === "ssh" && monitorOnConnect.value,
  });
  selectSession(id);
}
function promptConnect(profile: HostProfile) {
  const existing = liveSessions.value.get(profile.id);
  if (existing && !profile.newSession) {
    selectSession(existing.id);
    return;
  }
  edit(profile, profile.group, "连接主机");
}
function local(shell = "powershell") {
  if (!desktop) return;
  const id = uuid();
  tabs.value.push({ id, name: { powershell: "PowerShell", cmd: "CMD", wsl: "WSL" }[shell] || shell, kind: "local", shell, password: "", passphrase: "", status: "connecting", error: "", sftpAvailable: false });
  selectSession(id);
}
function connected(tab: SessionTab, sftpAvailable: boolean) {
  if (tab.status !== "connecting") return;
  tab.status = "connected";
  tab.sftpAvailable = sftpAvailable;
  const profile = tab.profile;
  const current = profile && profiles.value.find((candidate) => candidate.id === profile.id);
  const sameProfile = profile && current && current.protocol === profile.protocol && JSON.stringify(credentialScope(current)) === JSON.stringify(credentialScope(profile));
  if (sameProfile) shortcuts.recordUse(profile.id);
  if (tab.rememberOnConnect && sameProfile) {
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
  tab.rememberOnConnect = false;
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
onMounted(() => {
  window.addEventListener(HOST_WORKSPACE_RESTORED, reloadSyncedHosts);
  window.addEventListener("focus", shortcuts.refreshDay);
});
watch([() => props.active, activeId], () => { if (props.active && !activeId.value) shortcuts.refreshDay(); });
onBeforeUnmount(() => {
  stopBatch();
  hideSavedPassword();
  window.removeEventListener(HOST_WORKSPACE_RESTORED, reloadSyncedHosts);
  window.removeEventListener("focus", shortcuts.refreshDay);
  for (const tab of tabs.value) remoteInvoke("terminal_close", { sessionId: tab.id }).catch(() => {});
});
defineExpose({
  newHost: () => edit(),
  newTerminal: local,
  focusSearch: async () => {
    if (libraryFull.value || libraryPanel.value?.$el.contains(document.activeElement)) {
      libraryPanel.value?.focusSearch();
      return;
    }
    if (activeId.value) {
      panes.get(activeId.value)?.openSearch();
      return;
    }
    await nextTick();
    searchInput.value?.focus();
  },
  closeActiveSession: () => (activeId.value ? closeTab(activeId.value) : Promise.resolve()),
  reconnectActiveSession: () => {
    const tab = tabs.value.find((candidate) => candidate.id === activeId.value);
    if (tab) return reconnect(tab);
  },
});
</script>

<template>
  <div class="remote-workspace flex h-full min-h-0 flex-col bg-background text-foreground">
    <div class="session-tabs flex h-10 shrink-0 items-stretch border-b bg-muted/30">
      <button type="button" class="workspace-tab shrink-0 border-r px-3" title="主机列表" :aria-pressed="!activeId && !libraryFull" @click="selectSession('')"><LayoutList class="size-3.5" /><span class="session-action-text">主机列表</span></button>
      <div class="flex min-w-0 flex-1 items-center overflow-x-auto" role="tablist" aria-label="终端会话">
        <div v-for="tab in tabs" :key="tab.id" class="flex h-full max-w-[min(13rem,100%)] shrink-0 items-center border-r" :class="activeId === tab.id ? 'bg-background shadow-[inset_0_2px_0_var(--primary)]' : 'text-muted-foreground'">
          <button role="tab" :title="tab.name" :aria-selected="activeId === tab.id" class="flex h-full min-w-0 items-center gap-2 px-3 text-xs" @click="selectSession(tab.id)">
            <component :is="tab.kind === 'local' ? Terminal : Server" class="h-3.5 w-3.5 shrink-0" /><span class="truncate">{{ tab.name }}</span
            ><span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="tab.status === 'connected' ? 'bg-emerald-400' : tab.status === 'connecting' ? 'animate-pulse bg-amber-400' : 'bg-muted-foreground'" />
          </button>
          <button class="mr-1 rounded p-1 hover:bg-muted" :title="`关闭 ${tab.name}`" @click="closeTab(tab.id)"><X class="h-3 w-3" /></button>
        </div>
        <button class="mx-2 shrink-0 rounded p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-40" title="新建本地终端" aria-label="新建本地终端" :disabled="!desktop" @click="local()"><Plus class="h-4 w-4" /></button>
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-1 px-2">
          <TerminalAppearanceDialog v-if="activeId" :appearance="appearance" @saved="appearance = $event" />
          <button type="button" class="flex items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-muted aria-pressed:bg-muted disabled:opacity-40" :aria-pressed="!!aiOpen" :title="activeTab?.kind === 'telnet' ? 'Telnet 会话不支持 AI Agent' : '终端 AI Agent'" :disabled="activeTab?.kind === 'telnet' && !aiOpen" @click="emit('ai')"><Bot class="h-3.5 w-3.5" /><span class="session-action-text">AI Agent</span></button>
          <button type="button" class="flex items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-muted aria-pressed:bg-muted disabled:opacity-40" :aria-pressed="!!mcpOpen" :title="activeTab?.kind === 'telnet' ? 'Telnet 会话不支持 MCP' : '终端 MCP'" :disabled="activeTab?.kind === 'telnet' && !mcpOpen" @click="emit('mcp')"><PlugZap class="h-3.5 w-3.5" /><span class="session-action-text">MCP</span></button>
      </div>
    </div>

    <p v-if="workspaceError" role="alert" class="border-b bg-destructive/5 px-3 py-2 text-xs text-destructive">{{ workspaceError }}</p>
    <p v-if="workspaceStatus" role="status" class="border-b bg-muted/20 px-3 py-2 text-xs text-muted-foreground">{{ workspaceStatus }}</p>
    <div ref="workArea" class="flex min-h-0 min-w-0 flex-1">
    <TerminalLibraryPanel v-if="library" ref="libraryPanel" :key="library" :kind="library" :target="commandTarget"
      :on-send="sendCommand" :expanded="libraryExpanded" :narrow="libraryNarrow"
      :class="libraryFull ? 'flex-1' : 'library-dock'" @expand="libraryExpanded = !libraryExpanded" @close="library = undefined" />
    <section v-show="!activeId && !libraryFull" aria-label="主机清单" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-x-3 border-b px-2">
        <nav aria-label="连接协议" class="flex min-w-0 items-stretch gap-0.5 overflow-x-auto">
          <button type="button" class="protocol-filter" :aria-pressed="protocolFilter === 'all'" @click="protocolFilter = 'all'">全部协议</button>
          <button v-for="(item, value) in hostProtocols" :key="value" type="button" class="protocol-filter" :aria-pressed="protocolFilter === value" @click="protocolFilter = value">{{ item.label }}</button>
        </nav>
        <div class="flex shrink-0 items-center gap-1.5 py-1.5">
          <HostImportDialog :groups="allGroups" :profiles="profiles" :allow-passwords="canSaveCredentials" :commit="importHosts" />
          <TerminalAppearanceDialog v-if="!activeId" :appearance="appearance" @saved="appearance = $event" />
        </div>
      </div>
      <div class="flex min-h-0 min-w-0 flex-1">
        <aside v-show="groupsOpen" aria-label="主机分组" class="flex w-48 max-w-[38%] shrink-0 flex-col border-r bg-muted/25">
          <div class="flex h-11 shrink-0 items-center gap-1 border-b px-3">
            <h2 class="mr-auto truncate text-xs font-semibold">主机分组</h2>
            <button type="button" class="icon-action" title="新建分组" aria-label="新建分组" @click="openGroupAction('create')"><FolderPlus class="size-4" /></button>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto p-2">
            <nav aria-label="快捷访问" class="mb-2 space-y-0.5 border-b pb-2">
              <button v-for="(item, key) in viewOptions" :key="key" type="button" class="group-filter" :aria-pressed="!groupFilter && hostView === key" :title="item.hint" :aria-label="item.text" @click="selectView(key)">
                <component :is="item.icon" class="size-3.5 shrink-0" /><span class="truncate">{{ item.text }}</span><span class="group-count">{{ shortcuts.views.value[key].length }}</span>
              </button>
            </nav>
            <div v-for="group in allGroups" :key="group.name" :data-host-group="group.name" class="flex min-w-0 items-center">
              <button type="button" class="group-filter" :aria-pressed="groupFilter === group.name" :aria-label="'筛选分组 ' + group.name" :title="group.name" @click="selectView('all', group.name)">
                <Folder class="size-3.5 shrink-0" /><span class="truncate">{{ group.name }}</span><span class="group-count">{{ groupCounts.get(group.name) ?? 0 }}</span>
              </button>
              <template v-if="group.name !== DEFAULT_HOST_GROUP">
                <button type="button" class="icon-action" :aria-label="'重命名分组 ' + group.name" title="重命名分组" @click="openGroupAction('rename', group.name)"><Pencil class="size-3" /></button>
                <button type="button" class="icon-action" :aria-label="'删除分组 ' + group.name" title="删除分组" @click="openGroupAction('delete', group.name)"><Trash2 class="size-3" /></button>
              </template>
            </div>
            <div class="mt-3 space-y-0.5 border-t pt-2">
              <h2 class="px-2 py-1 text-[11px] font-medium text-muted-foreground">本地终端</h2>
              <button v-for="shell in ['powershell', 'cmd', 'wsl']" :key="shell" type="button" :disabled="!desktop" class="group-filter disabled:opacity-40" @click="local(shell)">
                <Terminal class="size-3.5 shrink-0" />{{ { powershell: "PowerShell", cmd: "命令提示符", wsl: "WSL" }[shell] }}
              </button>
            </div>
          </div>
        </aside>
        <div class="host-content flex min-h-0 min-w-0 flex-1 flex-col">
          <div class="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
            <button type="button" class="icon-action" :aria-expanded="groupsOpen" :aria-label="groupsOpen ? '收起分组栏' : '展开分组栏'" :title="groupsOpen ? '收起分组栏' : '展开分组栏'" @click="groupsOpen = !groupsOpen">
              <component :is="groupsOpen ? PanelLeftClose : PanelLeftOpen" class="size-4" />
            </button>
            <h2 class="max-w-40 truncate text-sm font-semibold" :title="viewTitle">{{ viewTitle }}</h2>
            <span class="text-xs tabular-nums text-muted-foreground">{{ visibleHosts.length }} 台</span>
            <div class="ml-auto flex h-8 min-w-32 max-w-64 flex-1 items-center gap-2 rounded-md border bg-background px-2.5 focus-within:border-primary">
              <Search class="size-3.5 shrink-0 text-muted-foreground" /><input ref="searchInput" v-model="search" placeholder="搜索名称、地址或分组" aria-label="搜索主机" class="min-w-0 flex-1 bg-transparent text-xs outline-none" />
              <button v-if="search" type="button" class="icon-action -mr-1" aria-label="清除搜索" @click="search = ''; searchInput?.focus()"><X class="size-3" /></button>
            </div>
            <div class="inline-flex shrink-0 items-center rounded-md border">
              <select v-if="windowsDesktop" v-model="probeMode" aria-label="延迟检测协议" :title="probeDescription" :disabled="!!probeBatch || runningProbes > 0" class="h-8 rounded-l-md border-r bg-background px-1.5 text-xs disabled:opacity-60">
                <option value="tcp">TCP</option>
                <option value="icmp">ICMP</option>
              </select>
              <button v-if="!probeBatch" type="button" class="probe-toolbar-action" :title="desktop ? '测试当前筛选结果的' + probeDescription : '请在 MilierX 桌面版测试延迟'" :disabled="!desktop || !visibleHosts.length || runningProbes > 0" @click="testVisibleHosts"><Gauge class="size-3.5" />测试延迟</button>
              <button v-else type="button" class="probe-toolbar-action" :disabled="probeBatch.stopping" @click="stopBatch">停止剩余测试</button>
            </div>
            <button type="button" class="flex h-8 shrink-0 items-center gap-1 rounded-md border px-2.5 text-xs font-medium hover:bg-muted" @click="edit()"><Plus class="size-3.5" />添加主机</button>
          </div>
          <div v-if="historyView" class="flex flex-wrap items-center justify-between gap-x-2 border-b px-3 py-1.5 text-xs text-muted-foreground">
            <span>{{ hostView === "frequent" ? "近 10 天使用至少 2 次的主机" : "仅记录本机使用情况，RDP 和 VNC 按客户端启动计入" }}</span>
            <button type="button" class="hover:text-foreground hover:underline" @click="clearHistory">清空使用记录</button>
          </div>
          <p v-if="probeBatch || probeSummary || pingTimedOut" role="status" class="flex flex-wrap gap-x-3 border-b px-3 py-1.5 text-xs tabular-nums text-muted-foreground">
            <span v-if="probeBatch || probeSummary">{{ probeBatch ? `${probeBatch.stopping ? '正在停止' : '正在测试'} ${probeBatch.done} / ${probeBatch.total} 台` : probeSummary }}</span>
            <span v-if="pingTimedOut">Ping 超时可能是 ICMP 被拦截，可切换到 TCP 测试服务端口。</span>
          </p>
          <div class="min-h-0 flex-1 overflow-auto">
            <table class="host-table" aria-label="主机表格">
              <thead>
                <tr>
                  <th scope="col" class="protocol-column">协议</th>
                  <th scope="col" :aria-sort="sortDirection('name')">
                    <button type="button" class="sort-action" aria-label="按名称排序" @click="toggleSort('name')">名称<component :is="sortIcon('name')" class="size-3" /></button>
                  </th>
                  <th scope="col" class="address-column" :aria-sort="sortDirection('host')">
                    <button type="button" class="sort-action" aria-label="按地址排序" @click="toggleSort('host')">地址<component :is="sortIcon('host')" class="size-3" /></button>
                  </th>
                  <th scope="col" class="group-column">分组</th>
                  <th scope="col" class="probe-column" :aria-sort="sortDirection('latency')" :title="probeDescription">
                    <button type="button" class="sort-action" aria-label="按延迟排序" @click="toggleSort('latency')">{{ probeMode === "icmp" ? "Ping 延迟" : "TCP 延迟" }}<component :is="sortIcon('latency')" class="size-3" /></button>
                  </th>
                  <th scope="col" class="status-column">会话</th>
                  <th scope="col" class="actions-column">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="profile in sortedHosts" :key="profile.id" :data-host-id="profile.id" :data-profile-group="profile.group">
                  <td class="protocol-column"><span class="protocol-chip">{{ hostProtocols[profile.protocol ?? "ssh"].label }}</span></td>
                  <th scope="row">
                    <span class="flex min-w-0 items-center gap-1.5">
                      <button type="button" class="icon-action favorite-action" :aria-label="'收藏主机 ' + profile.name" :aria-pressed="shortcuts.isFavorite(profile.id)" :title="shortcuts.isFavorite(profile.id) ? '取消收藏' : '加入收藏'" @click="shortcuts.toggleFavorite(profile.id)">
                        <Star class="size-3.5" :fill="shortcuts.isFavorite(profile.id) ? 'currentColor' : 'none'" />
                      </button>
                      <span class="truncate" :title="profile.note ? profile.name + '\n' + profile.note : profile.name">{{ profile.name }}</span>
                      <span v-if="profile.environment" class="shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold uppercase"
                        :class="{ dev: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400', stg: 'bg-amber-500/10 text-amber-700 dark:text-amber-400', prod: 'bg-red-500/10 text-red-700 dark:text-red-400' }[profile.environment]">{{ profile.environment }}</span>
                    </span>
                    <span v-if="historyView" class="block truncate pl-7 text-[11px] font-normal tabular-nums text-muted-foreground">{{ hostView === "recent" ? lastUsedFormatter.format(shortcuts.lastUsed(profile.id)) : "近 10 天 " + shortcuts.count(profile.id) + " 次" }}</span>
                    <span class="compact-endpoint mt-1 truncate font-mono text-[11px] font-normal text-muted-foreground" :title="hostEndpoint(profile)">{{ hostProtocols[profile.protocol ?? "ssh"].label }} · {{ hostEndpoint(profile) }}</span>
                  </th>
                  <td class="address-column"><span class="block truncate font-mono text-[11px] tabular-nums" :title="hostEndpoint(profile)">{{ hostEndpoint(profile) }}</span></td>
                  <td class="group-column"><span class="block truncate text-muted-foreground" :title="profile.group">{{ profile.group }}</span></td>
                  <td class="probe-column">
                    <button type="button" class="host-probe" :data-probe-status="probeState(profile)?.status" :title="probeTitle(profile)" :aria-label="`测试 ${profile.name} 延迟，${hostProbeLabel(probeState(profile))}`" :disabled="!desktop || !!probeBatch || runningProbes >= parallelLimit || probeState(profile)?.status === 'testing'" @click="testOne(profile)">
                      <span class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />{{ hostProbeLabel(probeState(profile)) }}
                    </button>
                  </td>
                  <td class="status-column">
                    <span class="flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
                      <span class="size-1.5 rounded-full" :class="liveSessions.get(profile.id)?.status === 'connected' ? 'bg-emerald-500' : liveSessions.has(profile.id) ? 'bg-amber-500' : 'bg-muted-foreground/45'" />
                      {{ liveSessions.get(profile.id)?.status === "connected" ? "已连接" : liveSessions.has(profile.id) ? "连接中" : "—" }}
                    </span>
                  </td>
                  <td class="actions-column">
                    <div class="flex items-center gap-1.5">
                      <button type="button" class="connect-action" :aria-label="(!profile.newSession && liveSessions.has(profile.id) ? '打开会话 ' : '连接主机 ') + profile.name" @click="promptConnect(profile)">{{ !profile.newSession && liveSessions.has(profile.id) ? "打开会话" : "连接" }}</button>
                      <button type="button" class="icon-action" :aria-label="'复制地址 ' + profile.name" title="复制主机地址，不含用户名和端口" @click="copyHostAddress(profile)"><Copy class="size-3.5" /></button>
                      <button type="button" class="icon-action" :aria-label="'编辑主机 ' + profile.name" title="编辑主机" @click="edit(profile)"><Pencil class="size-3.5" /></button>
                      <button type="button" class="icon-action hover:text-destructive" :aria-label="'删除主机 ' + profile.name" title="删除主机" @click="remove(profile)"><Trash2 class="size-3.5" /></button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-if="!visibleHosts.length" class="grid justify-items-center gap-2 px-3 py-14 text-center">
              <Server class="mb-1 size-7 text-muted-foreground" />
              <p class="text-sm font-medium">{{ profiles.length ? "没有匹配的主机" : "暂无主机" }}</p>
              <p v-if="!profiles.length" class="text-xs text-muted-foreground">添加连接或导入已有会话。</p>
              <template v-else>
                <p v-if="hostView !== 'all' && !search" class="text-xs text-muted-foreground">{{ viewOptions[hostView].hint }}</p>
                <button type="button" class="rounded-md px-2.5 py-1.5 text-xs text-primary hover:bg-muted" @click="search = ''; selectView('all'); protocolFilter = 'all'">清除筛选</button>
              </template>
            </div>
          </div>
          <p v-if="!desktop" class="shrink-0 border-t px-3 py-2 text-xs text-muted-foreground">终端与 SFTP 需要 MilierX 桌面版。</p>
        </div>
      </div>
    </section>

    <div v-show="activeId && !libraryFull" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <SessionLayout v-for="tab in tabs" v-show="activeId === tab.id" :key="tab.id"
        :ref="instance => registerPane(tab.id, instance)" v-slot="{ visible, register }"
        :active="props.active && activeId === tab.id && !libraryFull"
        :library-open="!!library" @show-files="library = undefined"
        :session-id="tab.id" :name="tab.name" :ssh="tab.kind === 'ssh'"
        :host="tab.profile?.host" :endpoint="tab.profile ? hostProtocols[tab.profile.protocol ?? 'ssh'].label + ' · ' + hostEndpoint(tab.profile) : undefined"
        :sftp-available="tab.sftpAvailable" :sftp-path="tab.profile?.sftpPath" :start-monitor="!!tab.startMonitor"
        :status="tab.status" :connection-failed="tab.connectionFailed" :error="tab.error"
        @cancel="closeTab(tab.id)" @reconnect="reconnect(tab)">
        <TerminalPane
          :ref="register"
          class="min-w-0 flex-1"
          :session-id="tab.id"
          :active="props.active && activeId === tab.id && !libraryFull && visible"
          :kind="tab.kind"
          :shell="tab.shell"
          :profile="tab.profile"
          :password="tab.password"
          :passphrase="tab.passphrase"
          :use-saved-credentials="tab.useSavedCredentials"
          :theme="appearance.theme"
          :display="appearance.display"
          @ready="connected(tab, $event)"
          @ended="ended(tab)"
          @error="tab.error = $event"
        />
      </SessionLayout>
    </div>
    </div>
    <HostConnectionDialog v-if="showForm" ref="editor" v-model="form"
      v-model:password="password" v-model:passphrase="passphrase" v-model:remember="remember"
      v-model:monitor="monitorOnConnect" v-model:use-saved="useSaved"
      :title="formTitle" :groups="allGroups" :active="props.active" :inert="!!groupAction"
      :desktop="desktop" :windows-desktop="windowsDesktop" :saving="saving" :testing="testing"
      :test-status="testStatus" :error="formError" :loading-credentials="loadingCredentials"
      :credential-error="credentialError" :saved="saved" :revealed-password="revealedPassword"
      :revealing-password="revealingPassword"
      @protocol="switchProtocol" @auth-change="authChanged" @pick-key="pickKey" @group="openGroupAction('create', '', true)"
      @forget="forgetCredentials" @reveal="toggleSavedPassword" @close="dismissForm" @test="testConnection" @save="save"
    />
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
@reference "../../styles/globals.css";

.session-tabs { container-type: inline-size; }
.library-dock { width:clamp(17rem, 24%, 25rem); flex-shrink:0; }
@container (max-width: 34rem) {
  .session-action-text { @apply sr-only; }
}
.workspace-tab,
.protocol-filter {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.75rem;
  font-weight: 500;
  white-space: nowrap;
}
.workspace-tab[aria-pressed="true"] {
  background: var(--background);
  box-shadow: inset 0 -2px var(--primary);
}
.protocol-filter {
  min-height: 2.625rem;
  padding-inline: 0.75rem;
  border-bottom: 2px solid transparent;
  color: var(--muted-foreground);
}
.protocol-filter[aria-pressed="true"] {
  border-color: var(--primary);
  color: var(--foreground);
}
.icon-action {
  display: inline-grid;
  place-items: center;
  min-width: 1.5rem;
  height: 1.625rem;
  flex-shrink: 0;
  border-radius: 0.25rem;
  color: var(--muted-foreground);
}
.group-filter {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 0.375rem;
  width: 100%;
  min-width: 0;
  border-radius: 0.25rem;
  padding: 0.375rem 0.5rem;
  text-align: left;
  font-size: 0.75rem;
}
.group-filter[aria-pressed="true"] {
  background: color-mix(in srgb, var(--primary) 10%, var(--background));
  color: var(--foreground);
  font-weight: 600;
}
.group-count {
  margin-inline-start: auto;
  color: var(--muted-foreground);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
}
.icon-action:hover,
.group-filter:hover,
.protocol-filter:hover,
.workspace-tab:hover {
  background-color: var(--muted);
}
.host-content {
  container-type: inline-size;
}
.host-table {
  width: 100%;
  min-width: 16rem;
  table-layout: fixed;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 0.75rem;
}
.host-table :is(th, td) {
  padding: 0.625rem 0.75rem;
  border-bottom: 1px solid var(--border);
  text-align: left;
}
.host-table thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: 0.6875rem;
  font-weight: 600;
}
.host-table tbody th {
  font-weight: 600;
}
.host-table tbody tr:hover {
  background: color-mix(in srgb, var(--muted) 55%, transparent);
}
.protocol-column { width: 4.75rem; }
.address-column { width: 26%; }
.group-column { width: 15%; }
.status-column { width: 5.5rem; }
.probe-column { width: 6.125rem; }
.actions-column { width: 11rem; }
.favorite-action[aria-pressed="true"] {
  @apply text-amber-600 dark:text-amber-400;
}
.sort-action {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  white-space: nowrap;
}
.sort-action:hover,
[aria-sort="ascending"] .sort-action,
[aria-sort="descending"] .sort-action { color: var(--foreground); }
.probe-toolbar-action {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  height: 2rem;
  flex-shrink: 0;
  border-radius: 0.375rem;
  padding-inline: 0.625rem;
  font-size: 0.75rem;
  font-weight: 500;
}
.host-probe {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border-radius: 0.25rem;
  padding: 0.22rem 0.35rem;
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.host-probe[data-probe-status="reachable"] {
  @apply bg-emerald-500/10 text-emerald-700 dark:text-emerald-300;
}
.host-probe[data-probe-status="testing"] {
  @apply bg-amber-500/10 text-amber-700 dark:text-amber-300;
}
.host-probe[data-probe-status="timeout"],
.host-probe[data-probe-status="refused"],
.host-probe[data-probe-status="unreachable"],
.host-probe[data-probe-status="invalid"],
.host-probe[data-probe-status="failed"] {
  @apply bg-destructive/10 text-destructive;
}
.probe-toolbar-action:enabled:hover { background: var(--muted); }
.probe-toolbar-action:disabled { opacity: 0.45; }
.host-probe:enabled:hover { box-shadow: inset 0 0 0 1px currentColor; }
.protocol-chip {
  display: inline-block;
  border-radius: 0.25rem;
  padding: 0.125rem 0.375rem;
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: 0.6875rem;
  font-weight: 600;
}
.connect-action {
  min-width: 3.625rem;
  border: 1px solid var(--border);
  border-radius: 0.25rem;
  padding: 0.25rem 0.375rem;
  background: color-mix(in srgb, var(--primary) 8%, var(--background));
  font-weight: 600;
  white-space: nowrap;
}
.connect-action:hover {
  background: var(--primary);
  color: var(--primary-foreground);
}
.compact-endpoint { display: none; }
@container (max-width: 50rem) {
  .group-column { display: none; }
}
@container (max-width: 43rem) {
  .address-column,
  .protocol-column { display: none; }
  .compact-endpoint { display: block; }
}
@container (max-width: 30rem) {
  .status-column { display: none; }
}
@container (max-width: 26rem) {
  .host-table { min-width: 24rem; }
  .host-table :is(th, td) { padding-inline: 0.375rem; }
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
