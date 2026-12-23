<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { hostWorkspaceForSync, restoreSyncedHostWorkspace, type HostWorkspace } from "@/lib/remote/workspace";
import type { DesktopSettings } from "@/lib/backend/tauri";

interface Account {
  serverUrl: string;
  username: string;
}
interface Binding {
  account: Account;
  revision?: string;
  syncedAt?: string;
}
interface SnapshotInfo {
  revision: string;
  exportedAt: string;
  connections: number;
  hasHosts: boolean;
}
interface RestoreResult {
  revision: string;
  editorSettings?: unknown;
  desktopSettings: DesktopSettings;
  hosts?: HostWorkspace | null;
}

const props = defineProps<{
  editorSettings: unknown;
  applySettings: (settings: { editorSettings?: unknown; desktopSettings: DesktopSettings }) => Promise<void>;
}>();
const bindingKey = "milierx.nextcloud-account.v1";
function readBinding(): Binding | null {
  try {
    const saved = JSON.parse(localStorage.getItem(bindingKey) || "null") as Binding | null;
    return saved?.account && typeof saved.account.serverUrl === "string" && typeof saved.account.username === "string" ? saved : null;
  } catch {
    return null;
  }
}
const binding = ref(readBinding());
const serverUrl = ref(binding.value?.account.serverUrl ?? "");
const username = ref(binding.value?.account.username ?? "");
const appPassword = ref("");
const replacingPassword = ref(false);
const busy = ref(false);
const message = ref("");
const error = ref("");
const preview = ref<SnapshotInfo | null>();
const confirmRestore = ref(false);
const lastSync = computed(() => binding.value?.syncedAt ? new Date(binding.value.syncedAt).toLocaleString() : "尚未同步");
watch(appPassword, () => { if (!busy.value) error.value = ""; });

function storeBinding(next: Binding | null) {
  if (next) localStorage.setItem(bindingKey, JSON.stringify(next));
  else localStorage.removeItem(bindingKey);
  binding.value = next;
}

async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = message.value = "";
  try {
    await action();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    busy.value = false;
  }
}

async function bind() {
  if (!serverUrl.value.trim() || !username.value.trim() || !appPassword.value.trim()) return;
  await run(async () => {
    const previous = binding.value;
    const requested = previous?.account ?? { serverUrl: serverUrl.value, username: username.value };
    const account = await invoke<Account>("milierx_nextcloud_bind", { account: requested, appPassword: appPassword.value });
    appPassword.value = "";
    storeBinding({ ...previous, account });
    replacingPassword.value = false;
    serverUrl.value = account.serverUrl;
    username.value = account.username;
    message.value = "Nextcloud 账号已绑定。";
  });
}

async function unbind() {
  const current = binding.value;
  if (!current) return;
  await run(async () => {
    await invoke("milierx_nextcloud_unbind", { account: current.account });
    storeBinding(null);
    appPassword.value = "";
    replacingPassword.value = false;
    preview.value = undefined;
    confirmRestore.value = false;
    message.value = "已解除本机绑定。";
  });
}

async function upload() {
  const current = binding.value;
  if (!current) return;
  await run(async () => {
    preview.value = undefined;
    confirmRestore.value = false;
    const result = await invoke<SnapshotInfo>("milierx_nextcloud_upload", {
      account: current.account, revision: current.revision, editorSettings: props.editorSettings, hosts: hostWorkspaceForSync(),
    });
    storeBinding({ account: current.account, revision: result.revision, syncedAt: new Date().toISOString() });
    message.value = "配置已上传到 Nextcloud。";
  });
}

async function previewRemote() {
  const current = binding.value;
  if (!current) return;
  await run(async () => {
    preview.value = undefined;
    confirmRestore.value = false;
    preview.value = await invoke<SnapshotInfo | null>("milierx_nextcloud_preview", { account: current.account });
    if (!preview.value) {
      if (current.revision) storeBinding({ ...current, revision: undefined });
      message.value = "Nextcloud 尚无快照。可以从此设备首次上传。";
    }
  });
}

async function restore() {
  const current = binding.value;
  const selected = preview.value;
  if (!current || !selected || !confirmRestore.value) return;
  await run(async () => {
    preview.value = undefined;
    confirmRestore.value = false;
    const result = await invoke<RestoreResult>("milierx_nextcloud_restore", { account: current.account, revision: selected.revision });
    if (result.hosts && Array.isArray(result.hosts.profiles) && Array.isArray(result.hosts.groups)) restoreSyncedHostWorkspace(result.hosts);
    await props.applySettings(result);
    storeBinding({ account: current.account, revision: result.revision, syncedAt: new Date().toISOString() });
    message.value = "已从 Nextcloud 恢复配置。";
  });
}
</script>

<template>
  <section class="space-y-4" aria-label="Nextcloud 账号同步" :aria-busy="busy">
    <div class="space-y-1">
      <h3 class="text-sm font-medium">Nextcloud 账号同步</h3>
      <p class="text-xs leading-relaxed text-muted-foreground">同步数据库连接配置、保存的 SQL、应用设置及主机分组。登录凭据、私钥路径和业务数据留在本机。</p>
    </div>
    <template v-if="!binding || replacingPassword">
      <div class="grid gap-3 md:grid-cols-2">
        <div class="space-y-1.5 md:col-span-2">
          <Label for="nextcloud-server">服务器地址</Label>
          <Input id="nextcloud-server" v-model="serverUrl" placeholder="https://cloud.example.com/nextcloud" :disabled="busy || !!binding" autocomplete="url" />
        </div>
        <div class="space-y-1.5">
          <Label for="nextcloud-user">用户 ID</Label>
          <Input id="nextcloud-user" v-model="username" :disabled="busy || !!binding" autocomplete="username" />
        </div>
        <div class="space-y-1.5">
          <Label for="nextcloud-password">应用密码</Label>
          <Input id="nextcloud-password" v-model="appPassword" type="password" :disabled="busy" autocomplete="off" @keydown.enter.prevent="bind" />
        </div>
      </div>
      <p class="text-xs leading-relaxed text-muted-foreground">在 Nextcloud 的「个人设置 → 安全」创建应用密码。每台设备单独绑定。</p>
      <div class="flex gap-2">
        <Button type="button" size="sm" :disabled="busy || !serverUrl.trim() || !username.trim() || !appPassword.trim()" @click="bind">{{ busy ? "正在验证…" : "验证并绑定" }}</Button>
        <Button v-if="replacingPassword" type="button" size="sm" variant="outline" :disabled="busy" @click="replacingPassword = false; appPassword = ''">取消</Button>
      </div>
    </template>
    <template v-else-if="binding">
      <div class="rounded-md border p-3">
        <p class="break-all text-sm font-medium">{{ binding.account.username }}</p>
        <p class="break-all text-xs text-muted-foreground">{{ binding.account.serverUrl }}</p>
        <p class="mt-2 text-xs text-muted-foreground">最近同步 · {{ lastSync }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button type="button" size="sm" :disabled="busy" @click="upload">上传本机配置</Button>
        <Button type="button" size="sm" variant="outline" :disabled="busy" @click="previewRemote">查看云端快照</Button>
        <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="replacingPassword = true; preview = undefined; error = ''; message = ''">更换应用密码</Button>
        <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="unbind">解除本机绑定</Button>
      </div>
      <div v-if="preview" class="space-y-3 rounded-md border p-3">
        <p class="text-sm font-medium">云端快照</p>
        <p class="text-xs text-muted-foreground">{{ new Date(preview.exportedAt).toLocaleString() }} · {{ preview.connections }} 个数据库连接{{ preview.hasHosts ? " · 包含主机配置" : "" }}</p>
        <label class="flex items-start gap-2 text-xs leading-relaxed">
          <input v-model="confirmRestore" type="checkbox" :disabled="busy" class="mt-0.5" />
          确认以云端快照恢复本机数据库连接、SQL 库和设置，并按标识合并主机配置。
        </label>
        <Button type="button" size="sm" :disabled="busy || !confirmRestore" @click="restore">恢复到本机</Button>
      </div>
    </template>
    <p v-if="busy && binding && !replacingPassword" role="status" class="text-xs text-muted-foreground">正在与 Nextcloud 通信…</p>
    <p v-if="message" role="status" class="text-xs text-muted-foreground">{{ message }}</p>
    <p v-if="error" role="alert" class="break-words text-xs text-destructive">{{ error }}</p>
  </section>
</template>
