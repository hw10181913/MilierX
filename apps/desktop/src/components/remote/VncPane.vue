<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Monitor, Maximize, Eye, Unplug, RefreshCw } from "@lucide/vue";
import RFB, { type Credentials } from "@novnc/novnc";
import { credentialScope, remoteInvoke, type HostProfile } from "@/lib/remote/workspace";
import { VncTransport } from "@/lib/remote/vncTransport";

const props = defineProps<{
  sessionId: string;
  profile: HostProfile;
  active: boolean;
  password?: string;
  useSavedCredentials?: boolean;
}>();
const emit = defineEmits<{ ready: []; ended: []; reconnect: [] }>();
const surface = ref<HTMLElement>();
const state = ref<"connecting" | "connected" | "ended">("connecting");
const issue = ref("");
const fit = ref(true);
const viewOnly = ref(false);
const fingerprint = ref("");
const fields = ref<(keyof Credentials)[]>([]);
const username = ref(props.profile.username);
const password = ref("");
const target = ref("");
const login = ref<HTMLFormElement>();
let rfb: RFB | undefined;
let transport: VncTransport | undefined;
const credentials: Credentials = {};
let timeout: ReturnType<typeof setTimeout> | undefined;
let requesting = false;

function armTimeout() {
  clearTimeout(timeout);
  timeout = setTimeout(() => finish("VNC 握手超时，请检查地址、端口和服务状态。"), 20000);
}

function finish(message = "", notify = true) {
  if (state.value === "ended") return;
  state.value = "ended";
  clearTimeout(timeout);
  issue.value = message;
  delete credentials.password;
  password.value = fingerprint.value = "";
  fields.value = [];
  const client = rfb;
  rfb = undefined;
  client?.disconnect();
  transport?.close();
  transport = undefined;
  if (notify) emit("ended");
}

function submit() {
  if (!rfb || !requesting) return;
  requesting = false;
  Object.assign(credentials, { username: username.value, password: password.value, target: target.value });
  fields.value = [];
  password.value = "";
  armTimeout();
  rfb.sendCredentials(credentials);
}

async function requestCredentials(event: Event) {
  if (!rfb || requesting) return;
  requesting = true;
  clearTimeout(timeout);
  const required: (keyof Credentials)[] = (event as CustomEvent).detail.types;
  if (!required.length || required.some(key => !["username", "password", "target"].includes(key))) {
    finish("此服务器要求的 VNC 身份验证方式暂不支持。");
    return;
  }
  let secret = props.password;
  if (required.includes("password") && !secret && props.useSavedCredentials) {
    try {
      secret = await remoteInvoke<string>("host_credentials_reveal_password", { scope: credentialScope(props.profile) });
    } catch {
      // The saved password may be unavailable on this device. Prompt locally.
    }
    if (!rfb) return;
  }
  password.value = secret || "";
  const values = { username: username.value, password: password.value, target: target.value };
  if (required.every(key => values[key])) {
    submit();
    return;
  }
  fields.value = required;
  await nextTick();
  if (props.active) login.value?.querySelector<HTMLInputElement>("input:placeholder-shown")?.focus();
}

async function verifyServer(event: Event) {
  clearTimeout(timeout);
  const detail = (event as CustomEvent).detail;
  if (detail.type !== "RSA" || !detail.publickey?.length) return finish("无法验证此 VNC 服务器的身份。");
  try {
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(detail.publickey));
    if (rfb) fingerprint.value = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join(":");
  } catch {
    finish("无法计算 VNC 服务器指纹，已停止连接。");
  }
}

function approve() {
  if (!fingerprint.value || !rfb) return;
  fingerprint.value = "";
  armTimeout();
  rfb.approveServer();
}

onMounted(() => {
  try {
    transport = new VncTransport(props.sessionId, reason => { if (!issue.value) issue.value = reason; });
    const client = new RFB(surface.value!, transport, { credentials: {}, shared: true });
    rfb = client;
    client.scaleViewport = fit.value;
    client.showDotCursor = true;
    client.addEventListener("credentialsrequired", requestCredentials);
    client.addEventListener("serververification", verifyServer);
    client.addEventListener("securityfailure", () => { issue.value = "VNC 身份验证失败，请检查密码、账号和服务器认证方式。"; });
    client.addEventListener("connect", () => {
      if (!rfb) return;
      clearTimeout(timeout);
      delete credentials.password;
      state.value = "connected";
      emit("ready");
      if (props.active) client.focus();
    });
    client.addEventListener("disconnect", event => {
      if (!rfb) return;
      rfb = undefined;
      finish(issue.value || ((event as CustomEvent).detail.clean ? "" : "VNC 连接中断，请检查服务器端口、协议和认证方式。"));
    });
    armTimeout();
    void transport.connect(props.profile.host, props.profile.port);
  } catch {
    finish("内置 VNC 客户端初始化失败。");
  }
});
watch(() => props.active, active => { if (!active) rfb?.blur(); });
watch(fit, value => { if (rfb) rfb.scaleViewport = value; });
watch(viewOnly, value => { if (rfb) rfb.viewOnly = value; });
onBeforeUnmount(() => finish("", false));
</script>

<template>
  <section data-pane="vnc" aria-label="VNC 远程桌面" class="flex min-h-0 min-w-0 flex-1 flex-col" @keydown.stop @keyup.stop>
    <div class="tools flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5 text-xs">
      <Monitor class="mx-1 size-4 shrink-0 text-muted-foreground" />
      <span class="max-w-56 truncate font-mono" :title="profile.host">{{ profile.host }}:{{ profile.port }}</span>
      <span role="status" class="mr-auto px-2" :class="state === 'connected' ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'">
        {{ state === "connected" ? "已连接" : state === "connecting" ? "连接中" : "已断开" }}
      </span>
      <template v-if="state === 'connected'">
        <button type="button" :aria-pressed="fit" @click="fit = !fit"><Maximize />适应窗口</button>
        <button type="button" :aria-pressed="viewOnly" @click="viewOnly = !viewOnly"><Eye />仅查看</button>
        <button type="button" :disabled="viewOnly" @click="rfb?.sendCtrlAltDel()">Ctrl+Alt+Del</button>
      </template>
      <button v-if="state !== 'ended'" type="button" @click="finish()"><Unplug />断开连接</button>
      <button v-else type="button" @click="emit('reconnect')"><RefreshCw />重新连接</button>
    </div>
    <div class="relative min-h-0 flex-1">
      <div ref="surface" class="absolute inset-0 overflow-hidden bg-black" />
      <div v-if="state !== 'connected'" class="absolute inset-0 grid place-items-center overflow-auto bg-muted/95 p-4 text-sm">
        <form v-if="fields.length" ref="login" class="grid w-full max-w-sm gap-3 rounded-lg border bg-background p-5" autocomplete="off" @submit.prevent="submit">
          <strong>登录 VNC 服务器</strong>
          <label v-if="fields.includes('username')">用户名<input v-model="username" required autocomplete="off" placeholder="请输入用户名" /></label>
          <label v-if="fields.includes('target')">目标<input v-model="target" required placeholder="请输入目标" /></label>
          <label v-if="fields.includes('password')">密码<input v-model="password" type="password" autocomplete="off" placeholder="请输入密码" /></label>
          <p class="text-xs text-muted-foreground">普通 VNC 可能未加密，请仅在可信网络或 VPN 中连接。</p>
          <button type="submit" class="rounded bg-primary px-3 py-2 text-primary-foreground">登录</button>
        </form>
        <div v-else-if="fingerprint" class="grid max-w-md gap-3 rounded-lg border bg-background p-5">
          <strong>确认 VNC 服务器身份</strong>
          <p>请与管理员核对 RSA 公钥的 SHA-256 指纹。</p>
          <code class="break-all text-xs">{{ fingerprint }}</code>
          <div class="flex justify-end gap-2">
            <button type="button" class="rounded border px-3 py-1.5" @click="finish()">取消</button>
            <button type="button" class="rounded bg-primary px-3 py-1.5 text-primary-foreground" @click="approve">指纹一致，继续</button>
          </div>
        </div>
        <p v-else-if="issue" role="alert" class="max-w-md break-words text-destructive">{{ issue }}</p>
        <p v-else class="text-muted-foreground">{{ state === "ended" ? "VNC 连接已断开" : "正在连接 VNC 服务器…" }}</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference "../../styles/globals.css";
.tools button { @apply flex items-center gap-1 rounded px-2 py-1 hover:bg-muted aria-pressed:bg-primary/10 aria-pressed:text-primary disabled:opacity-40; }
.tools svg { @apply size-3.5; }
label { @apply grid gap-1 text-xs; }
input { @apply h-9 rounded border bg-background px-2 text-sm; }
</style>
