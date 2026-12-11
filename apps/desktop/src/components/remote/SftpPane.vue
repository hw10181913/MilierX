<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, computed } from "vue";
import { uuid } from "@/lib/common/utils";
import { open, save } from "@tauri-apps/plugin-dialog";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ArrowUp, RefreshCw, Upload, Download, FolderPlus, Folder, File, Pencil, Trash2, X, Search } from "@lucide/vue";
import { remoteInvoke, remoteJoin, remoteParent, type RemoteEntry, type TransferEvent, type DirectoryListing } from "@/lib/remote/workspace";

const props = defineProps<{ sessionId: string }>();
const path = ref(".");
const pathInput = ref(".");
const entries = ref<RemoteEntry[]>([]);
const selected = ref<string | null>(null);
const search = ref("");
const loading = ref(false);
const error = ref("");
const transfers = ref<(TransferEvent & { name: string })[]>([]);
const action = ref<{ operation: "mkdir" | "rename" | "remove"; entry?: RemoteEntry } | null>(null);
const actionValue = ref("");
const actionBusy = ref(false);
let unlisten: UnlistenFn | undefined;
let disposed = false;
let requestSequence = 0;
const filtered = computed(() => entries.value.filter(e => e.name.toLowerCase().includes(search.value.toLowerCase())));
const current = computed(() => entries.value.find(e => e.name === selected.value));
function bytes(size: number) { if (size < 1024) return `${size} B`; if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`; return `${(size / 1048576).toFixed(1)} MB`; }
function date(value: number | null) { return value ? new Date(value * 1000).toLocaleString() : "—"; }
async function load(target = path.value) {
  const seq = ++requestSequence; loading.value = true; error.value = "";
  try {
    const result = await remoteInvoke<DirectoryListing>("sftp_list", { sessionId: props.sessionId, path: target });
    if (disposed || seq !== requestSequence) return;
    path.value = pathInput.value = result.path; entries.value = result.entries; selected.value = null;
  } catch (e) { if (!disposed && seq === requestSequence) error.value = String(e); }
  finally { if (seq === requestSequence) loading.value = false; }
}
async function transfer(direction: "upload" | "download", entry?: RemoteEntry) {
  error.value = "";
  try {
    let localPath: string | null;
    let name: string;
    if (direction === "upload") {
      const picked = await open({ title: "选择上传文件", multiple: false, directory: false });
      if (!picked || Array.isArray(picked)) return;
      localPath = picked; name = picked.split(/[\\/]/).pop()!;
    } else {
      if (!entry || entry.isDir) return;
      name = entry.name; localPath = await save({ title: "保存下载文件", defaultPath: entry.name });
      if (!localPath) return;
    }
    let overwrite = direction === "download";
    if (direction === "upload" && entries.value.some(e => e.name === name)) {
      if (!window.confirm(`远程文件“${name}”已存在，确定覆盖？`)) return;
      overwrite = true;
    }
    const transferId = uuid();
    transfers.value.unshift({ sessionId: props.sessionId, transferId, transferred: 0, total: entry?.size || 0, state: "running", name });
    try {
      await remoteInvoke("sftp_transfer", { sessionId: props.sessionId, transferId, direction, remotePath: remoteJoin(path.value, name), localPath, overwrite });
      await load();
    } catch (e) {
      const task = transfers.value.find(t => t.transferId === transferId);
      if (task && task.state === "running") { task.state = "failed"; task.message = String(e); }
      error.value = String(e);
    }
  } catch (e) { error.value = String(e); }
}
function startAction(operation: "mkdir" | "rename" | "remove") {
  if (operation !== "mkdir" && !current.value) return;
  action.value = { operation, entry: current.value }; actionValue.value = operation === "rename" ? current.value!.name : "";
}
async function submitAction() {
  const intent = action.value; if (!intent) return;
  actionBusy.value = true; error.value = "";
  try {
    const operation = intent.operation === "remove" ? (intent.entry!.isDir ? "removeDir" : "removeFile") : intent.operation;
    const source = intent.operation === "mkdir" ? remoteJoin(path.value, actionValue.value) : remoteJoin(path.value, intent.entry!.name);
    await remoteInvoke("sftp_mutate", { sessionId: props.sessionId, operation, path: source, target: intent.operation === "rename" ? remoteJoin(path.value, actionValue.value) : null });
    action.value = null; await load();
  } catch (e) { error.value = String(e); }
  finally { actionBusy.value = false; }
}
async function cancel(id: string) { try { await remoteInvoke("transfer_cancel", { transferId: id }); } catch (e) { error.value = String(e); } }
onMounted(async () => {
  try {
    unlisten = await listen<TransferEvent>("milierx-transfer", ({ payload }) => {
      if (payload.sessionId !== props.sessionId || disposed) return;
      const task = transfers.value.find(t => t.transferId === payload.transferId);
      if (task) Object.assign(task, payload);
    });
    if (disposed) { unlisten(); return; }
    await load(".");
  } catch (e) { if (!disposed) error.value = String(e); }
});
onBeforeUnmount(() => { disposed = true; unlisten?.(); });
</script>

<template>
  <section class="relative flex h-full min-h-0 flex-col border-l bg-background" aria-label="SFTP 文件管理">
    <div class="flex h-10 shrink-0 items-center gap-2 border-b px-3"><Folder class="h-4 w-4 text-primary" /><strong class="text-xs">SFTP 文件</strong><span class="ml-auto text-[10px] text-muted-foreground">{{ entries.length }} 项</span></div>
    <form class="flex gap-1 border-b p-2" @submit.prevent="load(pathInput)">
      <button type="button" title="上级目录" class="sftp-icon" :disabled="loading" @click="load(remoteParent(path))"><ArrowUp class="h-4 w-4" /></button>
      <input v-model="pathInput" aria-label="远程路径" class="min-w-0 flex-1 rounded border bg-muted/30 px-2 text-xs" />
      <button type="submit" title="刷新目录" class="sftp-icon" :disabled="loading"><RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': loading }" /></button>
    </form>
    <div class="flex flex-wrap items-center gap-1 border-b px-2 py-1.5">
      <button class="sftp-icon" title="上传文件" @click="transfer('upload')"><Upload class="h-3.5 w-3.5" /></button>
      <button class="sftp-icon" title="下载文件" :disabled="!current || current.isDir" @click="transfer('download', current)"><Download class="h-3.5 w-3.5" /></button>
      <button class="sftp-icon" title="新建文件夹" @click="startAction('mkdir')"><FolderPlus class="h-3.5 w-3.5" /></button>
      <button class="sftp-icon" title="重命名" :disabled="!current" @click="startAction('rename')"><Pencil class="h-3.5 w-3.5" /></button>
      <button class="sftp-icon text-destructive" title="删除选中项" :disabled="!current" @click="startAction('remove')"><Trash2 class="h-3.5 w-3.5" /></button>
      <div class="ml-auto flex w-28 items-center gap-1 text-muted-foreground"><Search class="h-3 w-3" /><input v-model="search" aria-label="筛选文件" placeholder="筛选文件" class="w-full bg-transparent text-xs outline-none" /></div>
    </div>
    <p v-if="error" role="alert" class="break-all border-b border-destructive/20 bg-destructive/5 p-2 text-xs text-destructive">{{ error }}</p>
    <div class="min-h-0 flex-1 overflow-auto">
      <table class="w-full text-xs"><thead class="sticky top-0 bg-muted"><tr class="text-left text-muted-foreground"><th class="px-3 py-2 font-normal">名称</th><th class="py-2 pr-3 text-right font-normal">大小</th></tr></thead>
        <tbody><tr v-for="entry in filtered" :key="entry.name" class="cursor-pointer border-b border-border/30 hover:bg-muted/60" :class="selected === entry.name ? 'bg-primary/10' : ''" :title="date(entry.modified)" tabindex="0" @click="selected = entry.name" @dblclick="entry.isDir ? load(remoteJoin(path, entry.name)) : transfer('download', entry)" @keydown.enter.prevent="entry.isDir ? load(remoteJoin(path, entry.name)) : (selected = entry.name)">
          <td class="max-w-0 px-3 py-2"><span class="flex items-center gap-2"><component :is="entry.isDir ? Folder : File" class="h-3.5 w-3.5 shrink-0" :class="entry.isDir ? 'text-amber-500' : 'text-muted-foreground'" /><span class="truncate">{{ entry.name }}{{ entry.isSymlink ? ' ↗' : '' }}</span></span></td><td class="whitespace-nowrap pr-3 text-right text-muted-foreground">{{ entry.isDir ? '—' : bytes(entry.size) }}</td>
        </tr></tbody>
      </table>
      <p v-if="!loading && !filtered.length" class="p-8 text-center text-xs text-muted-foreground">{{ search ? '没有匹配的文件' : '目录为空' }}</p>
    </div>
    <div v-if="transfers.length" class="max-h-40 shrink-0 overflow-auto border-t bg-muted/20">
      <div v-for="task in transfers.slice(0, 8)" :key="task.transferId" class="border-b border-border/40 px-3 py-2 text-[11px]">
        <div class="flex items-center gap-2"><span class="min-w-0 flex-1 truncate">{{ task.name }}</span><span :class="task.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'">{{ { running: '传输中', completed: '已完成', canceled: '已取消', failed: '失败' }[task.state] }}</span><button v-if="task.state === 'running'" title="取消传输" @click="cancel(task.transferId)"><X class="h-3 w-3" /></button></div>
        <progress class="mt-1 h-1 w-full accent-primary" :value="task.transferred" :max="task.total || 1" /><span class="text-muted-foreground">{{ bytes(task.transferred) }} / {{ bytes(task.total) }}</span>
        <p v-if="task.message" class="break-all text-destructive">{{ task.message }}</p>
      </div>
    </div>
    <div v-if="action" class="absolute inset-0 z-10 flex items-center justify-center bg-background/90 p-5">
      <form role="dialog" aria-modal="true" aria-label="远程文件操作" class="w-full rounded-xl border bg-background p-4 shadow-xl" @submit.prevent="submitAction">
        <h3 class="mb-3 text-sm font-semibold">{{ { mkdir: '新建文件夹', rename: '重命名', remove: '确认删除' }[action.operation] }}</h3>
        <p v-if="action.operation === 'remove'" class="mb-4 break-all text-xs text-muted-foreground">删除 {{ action.entry?.name }}？{{ action.entry?.isDir ? '仅支持删除空目录。' : '此操作不可撤销。' }}</p>
        <input v-else v-model="actionValue" aria-label="新名称" required autofocus class="mb-4 h-9 w-full rounded border bg-muted/30 px-2 text-xs" />
        <p v-if="error" role="alert" class="mb-3 break-all text-xs text-destructive">{{ error }}</p>
        <div class="flex justify-end gap-2"><button type="button" class="rounded border px-3 py-1.5 text-xs" :disabled="actionBusy" @click="action = null">取消</button><button class="rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground" :disabled="actionBusy">{{ actionBusy ? '处理中…' : '确认' }}</button></div>
      </form>
    </div>
  </section>
</template>

<style scoped>.sftp-icon { display:flex; align-items:center; justify-content:center; width:28px; height:28px; border-radius:5px; }.sftp-icon:hover { background:var(--muted); }.sftp-icon:disabled { opacity:.35; cursor:default; }</style>
