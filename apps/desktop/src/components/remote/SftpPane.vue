<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, computed, nextTick, shallowReactive, shallowRef, watch } from "vue";
import { uuid } from "@/lib/common/utils";
import { open, save } from "@tauri-apps/plugin-dialog";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ArrowUp, RefreshCw, Upload, Download, FolderPlus, Folder, FolderOpen, File, Pencil, Trash2, X, Search, List, FolderTree, ChevronRight, House, LoaderCircle, Link2, Unlink2 } from "@lucide/vue";
import { remoteInvoke, remoteJoin, remoteParent, type RemoteEntry, type TransferEvent, type DirectoryListing } from "@/lib/remote/workspace";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useToast } from "@/composables/useToast";
import { duplicateName, fileDestination, fileShortcut, localFileName, shellPath, type FileRow, type SftpCommand } from "@/lib/remote/sftpActions";
import SftpContextMenu from "./SftpContextMenu.vue";

const props = withDefaults(defineProps<{
  sessionId: string; sftpPath?: string; terminalDirectory?: string; terminalDirectoryRevision?: number;
  active?: boolean; sendCommand?: (text: string, execute: boolean) => Promise<void>;
}>(), { active: true });
const emit = defineEmits<{ homeDirectory: [path: string] }>();
const { toast } = useToast();
const initialPath = props.sftpPath?.trim() || ".";
const followTerminal = ref(true);
const editingPath = ref(false);
const pickingFile = ref(false);
let homeDirectory = "";
let queuedFollow = false;
let listedTarget = "";
const pendingLoad = ref<{ target: string; automatic: boolean }>();
// Only a successfully listed directory can be a target for file operations.
const path = ref("");
const pathInput = ref(initialPath);
const entries = ref<RemoteEntry[]>([]);
const tree = ref(true);
const expanded = shallowReactive(new Map<string, { entries?: RemoteEntry[] }>());
const selected = ref<string | null>(null);
const search = ref("");
const loading = computed(() => !!pendingLoad.value);
const error = ref("");
const transfers = ref<(TransferEvent & { name: string })[]>([]);
const titles = { mkdir: "新建文件夹", createFile: "新建文件", rename: "重命名", remove: "确认删除", chmod: "修改权限", compress: "压缩为 ZIP", copy: "创建副本" };
type Operation = keyof typeof titles;
const action = ref<{ operation: Operation; parent: string; entry?: FileRow } | null>(null);
const actionValue = ref("");
const dialog = ref<HTMLFormElement>();
const actionBusy = ref(false);
const menu = shallowRef<{ anchor: { getBoundingClientRect: () => DOMRect }; entry?: FileRow; trigger: HTMLElement }>();
const clipboard = shallowRef<{ entry: FileRow; cut: boolean }>();
const busy = computed(() => loading.value || pickingFile.value || actionBusy.value || !!action.value || !path.value);
let unlisten: UnlistenFn | undefined;
let disposed = false;
let requestSequence = 0;
const rows = computed(() => {
  const visible: FileRow[] = [];
  function append(parent: string, children: RemoteEntry[], depth: number) {
    for (const entry of children) {
      if (!entry.name || entry.name === "." || entry.name === ".." || /[/\0]/.test(entry.name)) continue;
      const childPath = parent.replace(/\/$/, "") + "/" + entry.name;
      visible.push({ ...entry, path: childPath, parent, depth });
      const branch = tree.value && entry.isDir && expanded.get(childPath);
      if (branch && branch.entries) append(childPath, branch.entries, depth + 1);
    }
  }
  append(path.value, entries.value, 0);
  return visible;
});
const filtered = computed(() => {
  const query = search.value.toLowerCase();
  if (!query) return rows.value;
  // Keep the ancestors of matches visible without reading any more directories.
  const matches = new Set<string>();
  for (const row of [...rows.value].reverse()) {
    if (matches.has(row.path) || row.name.toLowerCase().includes(query)) {
      matches.add(row.path);
      matches.add(row.parent);
    }
  }
  return rows.value.filter(row => matches.has(row.path));
});
const current = computed(() => filtered.value.find(e => e.path === selected.value));
const destination = computed(() => fileDestination(path.value, current.value));
watch([tree, search], () => { selected.value = null; menu.value = undefined; });
watch(() => props.active, active => { if (!active) menu.value = undefined; });
function collapse(folder: string) {
  for (const key of expanded.keys()) if (key === folder || key.startsWith(folder + "/")) expanded.delete(key);
  if (selected.value?.startsWith(folder + "/")) selected.value = null;
}
async function expand(folder: string) {
  const branch = {};
  expanded.set(folder, branch);
  error.value = "";
  try {
    const result = await remoteInvoke<DirectoryListing>("sftp_list", { sessionId: props.sessionId, path: folder });
    if (disposed || expanded.get(folder) !== branch) return;
    expanded.set(folder, { entries: result.entries });
  } catch (e) {
    if (disposed || expanded.get(folder) !== branch) return;
    collapse(folder);
    error.value = String(e);
  }
}
function toggle(folder: string) {
  if (expanded.has(folder)) collapse(folder);
  else void expand(folder);
}
function refreshParent(parent: string, sequence: number) {
  if (disposed || loading.value || editingPath.value || pickingFile.value || action.value || queuedFollow || sequence !== requestSequence) return;
  if (parent === path.value) return load();
  if (tree.value && (expanded.has(parent) || selected.value === parent)) {
    collapse(parent);
    return expand(parent);
  }
}
function bytes(size: number) { if (size < 1024) return `${size} B`; if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`; return `${(size / 1048576).toFixed(1)} MB`; }
function date(value: number | null) { return value ? new Date(value * 1000).toLocaleString() : "—"; }
function stopListing() {
  requestSequence++;
  pendingLoad.value = undefined;
}
function leavePathBar(event: FocusEvent) {
  if (!(event.currentTarget as HTMLFormElement).contains(event.relatedTarget as Node | null)) editingPath.value = false;
}
function followDirectory() {
  queuedFollow = false;
  const target = props.terminalDirectory;
  if (!followTerminal.value || !target || /\p{Cc}/u.test(target)) return false;
  if (target !== "." && !target.startsWith("./") && !target.startsWith("/")) return false;
  // Defer only the newest terminal location until a file operation has its own fixed target.
  if (action.value || actionBusy.value || menu.value || editingPath.value || pickingFile.value) {
    queuedFollow = true;
    return true;
  }
  if (pendingLoad.value?.target === target) return true;
  if (path.value && (listedTarget === target || (target === "." ? homeDirectory : target) === path.value)) {
    if (pendingLoad.value) stopListing();
    pathInput.value = path.value;
    return true;
  }
  void load(target, true);
  return true;
}
watch([() => props.terminalDirectory, () => props.terminalDirectoryRevision, followTerminal], () => {
  if (!followDirectory() && pendingLoad.value?.automatic) {
    stopListing();
    if (!path.value) void loadInitialDirectory();
  }
});
watch([action, actionBusy, menu, editingPath, pickingFile], () => {
  if (queuedFollow) followDirectory();
}, { flush: "sync" });
async function load(target = path.value, automatic = false) {
  if (!automatic) {
    queuedFollow = false;
    menu.value = undefined;
    editingPath.value = false;
  }
  pendingLoad.value = { target, automatic };
  const seq = ++requestSequence; error.value = "";
  try {
    const result = await remoteInvoke<DirectoryListing>("sftp_list", { sessionId: props.sessionId, path: target });
    if (disposed || seq !== requestSequence) return;
    if (path.value !== result.path) search.value = "";
    expanded.clear();
    listedTarget = target;
    path.value = result.path; entries.value = result.entries; selected.value = null;
    if (!editingPath.value) pathInput.value = result.path;
    if (target === "." && result.path.startsWith("/")) {
      homeDirectory = result.path;
      emit("homeDirectory", result.path);
    }
  } catch (e) {
    if (!disposed && seq === requestSequence) {
      if (!editingPath.value) pathInput.value = path.value || target;
      error.value = `无法打开 ${target} · ${String(e)}`;
    }
  }
  finally { if (seq === requestSequence) pendingLoad.value = undefined; }
}
async function transfer(direction: "upload" | "uploadDir" | "download" | "desktop", entry?: FileRow) {
  if (busy.value) return;
  const seq = requestSequence;
  const upload = direction === "upload" || direction === "uploadDir";
  const parent = upload ? fileDestination(path.value, entry) : entry?.parent;
  if (!parent) return;
  error.value = "";
  let localPath: string;
  let name: string;
  let remotePath: string;
  let overwrite = false;
  let mode: string = direction;
  pickingFile.value = true;
  try {
    if (upload) {
      const folder = direction === "uploadDir";
      const picked = await open({ title: folder ? "选择上传文件夹" : "选择上传文件", multiple: false, directory: folder });
      if (!picked || Array.isArray(picked)) return;
      localPath = picked;
      name = picked.split(/[\\/]/).pop()!;
      remotePath = remoteJoin(parent, name);
      const siblings = parent === path.value ? entries.value : expanded.get(parent)?.entries ??
        (await remoteInvoke<DirectoryListing>("sftp_list", { sessionId: props.sessionId, path: parent })).entries;
      if (disposed || seq !== requestSequence) return;
      const collision = siblings.find(e => e.name === name);
      if (collision) {
        if (folder || collision.isDir || collision.isSymlink) throw new Error("远端存在同名项目，请更改名称后再上传。");
        if (!window.confirm("远程文件“" + remotePath + "”已存在，确定覆盖？")) return;
        overwrite = true;
      }
    } else {
      if (!entry) return;
      name = localFileName(entry.name);
      remotePath = entry.path;
      mode = entry.isDir ? "downloadDir" : "download";
      if (direction === "desktop" || entry.isDir) {
        const { join, desktopDir } = await import("@tauri-apps/api/path");
        const dir = direction === "desktop" ? await desktopDir() :
          await open({ title: "选择下载目标文件夹", multiple: false, directory: true });
        if (!dir || Array.isArray(dir)) return;
        localPath = await join(dir, name);
      } else {
        const picked = await save({ title: "保存下载文件", defaultPath: name });
        if (!picked) return;
        localPath = picked;
        overwrite = true; // The native Save dialog confirms replacement.
      }
    }
    if (disposed || seq !== requestSequence) return;
  } catch (e) { error.value = String(e); return; }
  finally { pickingFile.value = false; }
  const transferId = uuid();
  transfers.value.unshift({ sessionId: props.sessionId, transferId, transferred: 0, total: !upload && !entry?.isDir ? entry?.size ?? 0 : 0, state: "running", name });
  try {
    await remoteInvoke("sftp_transfer", { sessionId: props.sessionId, transferId, direction: mode, remotePath, localPath, overwrite });
    if (upload) await refreshParent(parent, seq);
    if (!disposed && direction === "desktop") toast("已下载到桌面：" + name);
  } catch (e) {
    const task = transfers.value.find(t => t.transferId === transferId);
    if (task && task.state === "running") { task.state = "failed"; task.message = String(e); }
    error.value = String(e);
  }
}

function startAction(operation: Operation, entry = current.value, parent = fileDestination(path.value, entry)) {
  if (busy.value) return;
  const create = operation === "mkdir" || operation === "createFile";
  if (!create && !entry) return;
  error.value = "";
  action.value = { operation, entry, parent: create || operation === "copy" ? parent : entry!.parent };
  actionValue.value = operation === "rename" ? entry!.name : operation === "copy" ? duplicateName(entry!) :
    operation === "compress" ? entry!.name + ".zip" :
    operation === "chmod" && entry!.mode != null ? (entry!.mode & 0o7777).toString(8).padStart(3, "0") : "";
  void nextTick(() => {
    const field = dialog.value?.querySelector("input");
    if (field) { field.focus(); field.select(); }
    else dialog.value?.querySelector("button")?.focus();
  });
}

function mutate(operation: string, path: string, target: string | null = null) {
  return remoteInvoke<void>("sftp_mutate", { sessionId: props.sessionId, operation, path, target });
}

async function submitAction() {
  const intent = action.value;
  if (!intent || actionBusy.value || !props.active) return;
  const { operation, parent, entry } = intent;
  const value = actionValue.value;
  const seq = requestSequence;
  actionBusy.value = true;
  error.value = "";
  try {
    if (operation === "remove") {
      await mutate(entry!.isDir && !entry!.isSymlink ? "removeDir" : "removeFile", entry!.path);
    } else if (operation === "chmod") {
      if (!/^[0-7]{3,4}$/.test(value)) throw new Error("请输入 3 或 4 位八进制权限，例如 644 或 0755。");
      await mutate("chmod", entry!.path, value);
    } else {
      if (!value.trim() || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) throw new Error("请输入有效的名称。");
      const name = operation === "compress" && !/\.zip$/i.test(value) ? value + ".zip" : value;
      const output = remoteJoin(parent, name);
      if (operation === "mkdir" || operation === "createFile") await mutate(operation, output);
      else {
        if (output === entry!.path) throw new Error("请使用新的名称。");
        await mutate(operation, entry!.path, output);
      }
    }
    if (entry && (operation === "remove" || operation === "rename")) invalidateSource(entry.path);
    actionBusy.value = false;
    action.value = null;
    await refreshParent(parent, seq);
  } catch (e) { error.value = String(e); }
  finally { actionBusy.value = false; }
}

function invalidateSource(source: string) {
  const saved = clipboard.value?.entry.path;
  if (saved === source || saved?.startsWith(source + "/")) clipboard.value = undefined;
}

async function paste(parent: string) {
  const saved = clipboard.value;
  if (!saved) return;
  const { entry, cut } = saved;
  const target = remoteJoin(parent, entry.name);
  if (target === entry.path) {
    if (cut) { clipboard.value = undefined; return; }
    return startAction("copy", entry, parent);
  }
  if (entry.isDir && (parent === entry.path || parent.startsWith(entry.path + "/"))) {
    throw new Error("不能将文件夹粘贴到自身或其子目录。");
  }
  const seq = requestSequence;
  actionBusy.value = true;
  try {
    await mutate(cut ? "rename" : "copy", entry.path, target);
    if (cut && saved === clipboard.value) clipboard.value = undefined;
    // A move can change two visible branches. Re-read the root if either
    // endpoint belongs to it, otherwise refresh only the affected branches.
    if (cut && entry.parent === path.value) await refreshParent(path.value, seq);
    else {
      await refreshParent(parent, seq);
      if (cut) await refreshParent(entry.parent, seq);
    }
    if (!disposed) toast((cut ? "已移动至 " : "已复制至 ") + parent);
  } finally { actionBusy.value = false; }
}

function showMenu(event: MouseEvent | KeyboardEvent, entry?: FileRow) {
  if (busy.value || !props.active) return;
  const element = event.currentTarget as HTMLElement;
  const trigger = entry ? element.querySelector<HTMLElement>("button:last-child") ?? element : element;
  const box = trigger.getBoundingClientRect();
  const pointer = "clientX" in event && (event.clientX !== 0 || event.clientY !== 0);
  const rect = new DOMRect(pointer ? event.clientX : box.left + 12, pointer ? event.clientY : box.top + 18, 0, 0);
  selected.value = entry?.path ?? null;
  trigger.focus({ preventScroll: true });
  menu.value = { anchor: { getBoundingClientRect: () => rect }, entry, trigger };
}

function fileKeys(event: KeyboardEvent, entry?: FileRow) {
  if (busy.value || !props.active || event.defaultPrevented) return;
  const context = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
  const shortcut = fileShortcut(event);
  if (!context && !shortcut) return;
  event.preventDefault();
  event.stopPropagation();
  if (context) showMenu(event, entry);
  else if (shortcut) void run(shortcut, entry);
}

async function run(command: SftpCommand, entry?: FileRow) {
  if (busy.value || !props.active) return;
  error.value = "";
  const parent = fileDestination(path.value, entry);
  const source = entry?.path ?? path.value;
  // Take the target from the menu snapshot before releasing deferred follows.
  try {
    if (command === "refresh") {
      if (tree.value && entry?.isDir) { collapse(entry.path); return await expand(entry.path); }
      return await refreshParent(entry?.parent ?? path.value, requestSequence);
    }
    if (command === "upload" || command === "uploadDir" || command === "download" || command === "desktop") {
      return await transfer(command, entry);
    }
    if (command === "copyName" || command === "copyPath") {
      await copyToClipboard(command === "copyName" ? entry!.name : source);
      toast(command === "copyName" ? "已复制文件名" : "已复制路径");
      return;
    }
    if (command === "fillCd" || command === "fillPath") {
      const text = command === "fillCd" ? "cd -- " + shellPath(parent) : shellPath(source);
      await props.sendCommand?.(text, false);
      return;
    }
    if (command === "paste") return await paste(parent);
    if (command === "createFile" || command === "mkdir") return startAction(command, entry, parent);
    if (!entry) return;
    if (command === "copy" || command === "cut") {
      if (entry.isSymlink && command === "copy") throw new Error("不支持复制符号链接。");
      clipboard.value = { entry, cut: command === "cut" };
      toast((command === "cut" ? "已剪切 " : "已复制 ") + entry.name + "，可在当前会话粘贴");
      return;
    }
    startAction(command, entry);
  } catch (e) { error.value = String(e); }
}

function choose(command: SftpCommand) {
  const target = menu.value;
  if (!target) return;
  void run(command, target.entry);
  menu.value = undefined;
}
async function cancel(id: string) { try { await remoteInvoke("transfer_cancel", { transferId: id }); } catch (e) { error.value = String(e); } }
async function loadInitialDirectory() {
  if (initialPath !== "." && !initialPath.startsWith("/")) {
    error.value = "默认 SFTP 目录应为以 / 开头的绝对路径。";
    return;
  }
  await load(initialPath);
}
onMounted(async () => {
  try {
    unlisten = await listen<TransferEvent>("milierx-transfer", ({ payload }) => {
      if (payload.sessionId !== props.sessionId || disposed) return;
      const task = transfers.value.find(t => t.transferId === payload.transferId);
      if (task) Object.assign(task, payload);
    });
    if (disposed) { unlisten(); return; }
    if (requestSequence === 0 && !followDirectory()) await loadInitialDirectory();
  } catch (e) { if (!disposed) error.value = String(e); }
});
onBeforeUnmount(() => { disposed = true; unlisten?.(); });
</script>

<template>
  <section class="sftp-pane relative flex h-full min-h-0 min-w-0 flex-col text-xs" aria-label="SFTP 文件管理">
    <div class="sftp-toolbar flex shrink-0 items-center gap-0.5 border-b px-2 py-1.5">
      <button class="sftp-icon" aria-label="目录树" title="目录树" :aria-pressed="tree" @click="tree = true"><FolderTree /></button>
      <button class="sftp-icon" aria-label="列表视图" title="列表视图" :aria-pressed="!tree" @click="tree = false"><List /></button>
      <span class="mx-auto h-4 border-r"></span>
      <button class="sftp-icon" title="上传文件" :disabled="busy" @click="transfer('upload', current)"><Upload /></button>
      <button class="sftp-icon" :title="current?.isDir ? '下载文件夹' : '下载文件'" :disabled="busy || !current" @click="transfer('download', current)"><Download /></button>
      <button class="sftp-icon" title="新建文件夹" :disabled="busy" @click="startAction('mkdir')"><FolderPlus /></button>
      <button class="sftp-icon" title="重命名" :disabled="busy || !current" @click="startAction('rename')"><Pencil /></button>
      <button class="sftp-icon hover:text-destructive" title="删除选中项" :disabled="busy || !current" @click="startAction('remove')"><Trash2 /></button>
    </div>
    <form class="flex shrink-0 items-center gap-0.5 px-2 pt-2" @submit.prevent="load(pathInput)" @focusout="leavePathBar">
      <button type="button" title="主目录" class="sftp-icon" @click="load('.')"><House /></button>
      <button type="button" title="上级目录" class="sftp-icon" :disabled="!path || path === '/'" @click="load(remoteParent(path))"><ArrowUp /></button>
      <input v-model="pathInput" aria-label="远程路径" title="输入路径后按 Enter 跳转" class="sftp-field h-7 min-w-0 flex-1 rounded border bg-muted/30 px-2 font-mono"
        @input="editingPath = true" @keydown.esc="pathInput = path || initialPath; editingPath = false" />
      <button type="button" class="sftp-icon" aria-label="跟随终端目录" :aria-pressed="followTerminal"
        :title="followTerminal ? '正在跟随终端目录，点击暂停' : '点击跟随终端目录'" @click="followTerminal = !followTerminal">
        <Link2 v-if="followTerminal" /><Unlink2 v-else />
      </button>
      <button type="submit" title="刷新目录" class="sftp-icon"><RefreshCw :class="{ 'animate-spin': loading }" /></button>
    </form>
    <label class="sftp-field mx-2 my-1.5 flex h-7 shrink-0 items-center gap-1.5 rounded border bg-muted/20 px-2 text-muted-foreground">
      <Search class="size-3.5 shrink-0" /><input v-model="search" type="search" aria-label="筛选文件" :placeholder="tree ? '筛选已展开的文件' : '筛选文件'" class="min-w-0 flex-1 bg-transparent text-foreground outline-none" />
      <span class="shrink-0 text-[10px] tabular-nums">{{ filtered.length }} 项</span>
    </label>
    <div v-if="error && !action" role="alert" class="max-h-[45%] overflow-y-auto break-all border-b border-destructive/20 bg-destructive/5 p-2 text-xs text-destructive">
      {{ error }}
      <button v-if="!path" type="button" class="mt-2 block rounded border bg-background px-2 py-1 text-foreground hover:bg-muted" @click="load('.')">打开主目录</button>
    </div>
    <div class="min-h-0 flex-1 overflow-auto border-t py-1" :aria-busy="loading || actionBusy" tabindex="0" role="group" aria-label="远程文件列表"
      @click.self="selected = null" @contextmenu.prevent.stop="showMenu($event)" @keydown.self="fileKeys($event)" @scroll="menu = undefined">
      <div v-if="!tree" class="sticky top-0 flex justify-between bg-muted px-3 py-1.5 text-muted-foreground"><span>名称</span><span>大小</span></div>
      <div v-for="row in filtered" :key="row.path" :data-file-path="row.path" class="file-row"
        :class="{ 'is-selected': selected === row.path, 'opacity-50': clipboard?.cut && clipboard.entry.path === row.path }"
        :style="{ paddingLeft: (tree ? 4 + Math.min(7, row.depth) * 14 : 10) + 'px' }"
        @contextmenu.stop.prevent="showMenu($event, row)" @keydown="fileKeys($event, row)">
        <template v-if="tree">
          <button v-if="row.isDir" class="grid size-5 shrink-0 place-items-center rounded hover:bg-muted" :aria-expanded="expanded.has(row.path)" :aria-label="(expanded.has(row.path) ? '折叠 ' : '展开 ') + row.name" @click="toggle(row.path)">
            <LoaderCircle v-if="expanded.has(row.path) && !expanded.get(row.path)?.entries" class="size-3 animate-spin" />
            <ChevronRight v-else class="size-3.5" :class="{ 'rotate-90': expanded.has(row.path) }" />
          </button>
          <span v-else class="w-5 shrink-0"></span>
        </template>
        <button type="button" class="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-1 pr-2 text-left" :title="row.path + ' · ' + date(row.modified)" :aria-pressed="selected === row.path" aria-haspopup="menu"
          @click="selected = selected === row.path ? null : row.path"
          @dblclick="row.isDir ? load(row.path) : transfer('download', row)"
          @keydown.enter.prevent="row.isDir ? load(row.path) : (selected = row.path)"
          @keydown.right.prevent="tree && row.isDir && !expanded.has(row.path) && expand(row.path)"
          @keydown.left.prevent="tree && row.isDir && collapse(row.path)">
          <component :is="row.isDir ? tree && expanded.has(row.path) ? FolderOpen : Folder : File" class="size-4 shrink-0" :class="row.isDir ? 'fill-amber-300/75 text-amber-500 dark:text-amber-400' : 'text-muted-foreground'" />
          <span class="truncate">{{ row.name }}{{ row.isSymlink ? ' ↗' : '' }}</span>
          <span v-if="!tree" class="ml-auto whitespace-nowrap text-[11px] text-muted-foreground">{{ row.isDir ? '—' : bytes(row.size) }}</span>
          <span v-else-if="expanded.get(row.path)?.entries?.length === 0" class="ml-auto text-[11px] text-muted-foreground">空</span>
        </button>
      </div>
      <p v-if="!loading && !filtered.length && !error" class="pointer-events-none p-8 text-center text-xs text-muted-foreground">{{ search ? '没有匹配的文件' : '目录为空' }}</p>
    </div>
    <SftpContextMenu v-if="menu" :anchor="menu.anchor" :entry="menu.entry" :can-paste="!!clipboard" :terminal="!!sendCommand"
      @command="choose" @close="menu = undefined" @escape="menu?.trigger.focus({ preventScroll: true })" />
    <p v-if="actionBusy && !action" role="status" class="flex shrink-0 items-center gap-2 border-t px-2 py-1 text-muted-foreground"><LoaderCircle class="size-3 animate-spin" />正在粘贴…</p>
    <p v-else-if="current" class="shrink-0 truncate border-t px-2 py-1 text-[11px] text-muted-foreground" :title="destination">上传和新建至 {{ destination }}</p>
    <div v-if="transfers.length" class="max-h-40 shrink-0 overflow-auto border-t bg-muted/20">
      <div v-for="task in transfers.slice(0, 8)" :key="task.transferId" class="border-b border-border/40 px-3 py-2 text-[11px]">
        <div class="flex items-center gap-2"><span class="min-w-0 flex-1 truncate">{{ task.name }}</span><span :class="task.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'">{{ { running: '传输中', completed: '已完成', canceled: '已取消', failed: '失败' }[task.state] }}</span><button v-if="task.state === 'running'" title="取消传输" @click="cancel(task.transferId)"><X class="h-3 w-3" /></button></div>
        <progress class="mt-1 h-1 w-full" :value="task.transferred" :max="task.total || 1" /><span class="text-muted-foreground">{{ bytes(task.transferred) }} / {{ bytes(task.total) }}</span>
        <p v-if="task.message" class="break-all text-destructive">{{ task.message }}</p>
      </div>
    </div>
    <div v-if="action" class="absolute inset-0 z-10 flex items-center justify-center bg-background/90 p-5">
      <form ref="dialog" role="dialog" aria-modal="true" aria-label="远程文件操作" class="max-h-full w-full max-w-sm overflow-auto rounded-xl border bg-background p-4 shadow-xl"
        @keydown.esc.stop.prevent="!actionBusy && (action = null)" @submit.prevent="submitAction">
        <h3 class="mb-3 text-sm font-semibold">{{ titles[action.operation] }}</h3>
        <p v-if="action.operation === 'remove'" class="mb-4 break-all text-xs text-muted-foreground">删除 {{ action.entry?.path }}？{{ action.entry?.isDir ? '仅支持删除空目录。' : '此操作不可撤销。' }}</p>
        <template v-else-if="action.operation === 'chmod'">
          <p class="mb-2 break-all text-xs text-muted-foreground">{{ action.entry?.path }}</p>
          <label>权限（八进制）<input v-model="actionValue" aria-label="权限" required maxlength="4" inputmode="numeric" :disabled="actionBusy" class="mt-1 h-9 w-full rounded border bg-muted/30 px-2 font-mono" /></label>
          <p class="my-2 text-xs text-muted-foreground">例如文件 644、目录 755。仅修改当前项。</p>
        </template>
        <template v-else>
          <p class="mb-2 break-all text-xs text-muted-foreground">{{ action.parent }}</p>
          <input v-model="actionValue" aria-label="新名称" required :disabled="actionBusy" class="mb-4 h-9 w-full rounded border bg-muted/30 px-2 text-xs" />
        </template>
        <p v-if="error" role="alert" class="mb-3 break-all text-xs text-destructive">{{ error }}</p>
        <div class="flex justify-end gap-2"><button type="button" class="rounded border px-3 py-1.5 text-xs" :disabled="actionBusy" @click="action = null">取消</button><button class="rounded px-3 py-1.5 text-xs" :class="action.operation === 'remove' ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground'" :disabled="actionBusy">{{ actionBusy ? '处理中…' : '确认' }}</button></div>
      </form>
    </div>
  </section>
</template>

<style scoped>
@reference "../../styles/globals.css";
.sftp-pane { --file-accent: var(--twb-blue, #2563eb); background: var(--twb-surface, var(--background)); }
.sftp-toolbar, .sftp-field { border-color: var(--twb-border, var(--border)); }
.sftp-field:focus-within { border-color: var(--file-accent); outline-color: var(--file-accent); }
.sftp-pane progress { accent-color: var(--file-accent); }
.sftp-icon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 5px; }
.sftp-icon svg { width: 15px; height: 15px; }
.sftp-icon:enabled:hover, .file-row:hover { background: color-mix(in srgb, var(--file-accent) 6%, transparent); }
.sftp-icon[aria-pressed="true"], .file-row.is-selected {
  color: var(--file-accent);
  background: color-mix(in srgb, var(--file-accent) 11%, transparent);
}
.sftp-icon[aria-pressed="true"]:hover, .file-row.is-selected:hover {
  background: color-mix(in srgb, var(--file-accent) 15%, transparent);
}
.file-row.is-selected { box-shadow: inset 2px 0 var(--file-accent); }
.sftp-icon:disabled { opacity: .35; cursor: default; }
.file-row { display: flex; align-items: center; min-width: 0; margin: 0 4px; border-radius: 4px; }
</style>
