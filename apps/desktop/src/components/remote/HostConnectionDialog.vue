<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import {
  Activity, Check, ChevronDown, CircleAlert, CircleCheck, Eye, EyeOff, FileUp, FolderPlus,
  KeyRound, Link2, LoaderCircle, Plug, Server, Terminal, X,
} from "@lucide/vue";
import { hostProtocols, sshEnvironments, sshTerminalTypes, usesKey, usesPassword, type CredentialStatus, type HostGroup, type HostProfile, type HostProtocol } from "@/lib/remote/workspace";

const props = defineProps<{
  title: string;
  groups: HostGroup[];
  active: boolean;
  desktop: boolean;
  windowsDesktop: boolean;
  saving: boolean;
  testing: boolean;
  testStatus: string;
  error: string;
  loadingCredentials: boolean;
  credentialError: string;
  saved?: CredentialStatus;
  revealingPassword: boolean;
  revealedPassword?: string;
}>();
const emit = defineEmits<{
  protocol: [value: HostProtocol];
  authChange: [];
  group: [];
  pickKey: [];
  reveal: [];
  forget: [];
  close: [];
  test: [];
  save: [connect: boolean];
}>();
const profile = defineModel<HostProfile>({ required: true });
const password = defineModel<string>("password", { required: true });
const passphrase = defineModel<string>("passphrase", { required: true });
const remember = defineModel<boolean>("remember", { required: true });
const useSaved = defineModel<boolean>("useSaved", { required: true });
const monitor = defineModel<boolean>("monitor", { required: true });

const protocol = computed(() => profile.value.protocol ?? "ssh");
const ssh = computed(() => protocol.value === "ssh");
const rdp = computed(() => protocol.value === "rdp");
const vnc = computed(() => protocol.value === "vnc");
const busy = computed(() => props.saving || props.testing);
const hasSaved = computed(() => !!(props.saved?.password || props.saved?.passphrase));
const passwordAuth = computed(() => rdp.value || vnc.value || (ssh.value && usesPassword(profile.value.authMethod)));
const keyAuth = computed(() => ssh.value && usesKey(profile.value.authMethod));
const usernameRequired = computed(() => ssh.value || (rdp.value && !!password.value));
const passwordPlaceholder = computed(() => {
  if (useSaved.value && props.saved?.password) return "已保存，可留空";
  if (rdp.value) return "留空使用系统登录";
  if (vnc.value) return "可在连接时输入";
  return "输入登录密码";
});
const terminalType = computed({
  get: () => profile.value.terminalType ?? "xterm-256color",
  set: (type: NonNullable<HostProfile["terminalType"]>) => { profile.value.terminalType = type === "xterm-256color" ? undefined : type; },
});
const showInputPassword = ref(false);
const heading = computed(() => {
  const kind = hostProtocols[protocol.value].label;
  if (props.title === "连接主机") return "连接 " + kind + " 主机";
  if (props.title === "重新连接") return "重新连接 " + kind + " 主机";
  return (props.title === "添加主机" ? "添加 " : "编辑 ") + kind + " 连接";
});
const environmentLabels = { dev: "测试 DEV", stg: "预发 STG", prod: "生产 PROD" };
const sections = [
  { id: "basic", text: "基本信息", icon: Link2 },
  { id: "auth", text: "身份验证", icon: KeyRound },
  { id: "connection", text: "连接设置", icon: Plug },
  { id: "session", text: "会话设置", icon: Terminal },
] as const;
type Section = typeof sections[number]["id"];
const current = ref<Section>("basic");
const body = ref<HTMLElement>();
const hostInput = ref<HTMLInputElement>();
const groupButton = ref<HTMLButtonElement>();
const validation = ref("");
const invalidField = ref("");
const failure = computed(() => validation.value || props.error);
const keepalive = ref(profile.value.keepaliveIntervalMs !== 0);
let lastInterval: number | undefined;
function toggleKeepalive() {
  clearValidation();
  if (keepalive.value) {
    lastInterval = profile.value.keepaliveIntervalMs;
    profile.value.keepaliveIntervalMs = 0;
  } else {
    profile.value.keepaliveIntervalMs = lastInterval;
  }
  keepalive.value = !keepalive.value;
}
function setDefaultMonitor(event: Event) {
  const automatic = (event.target as HTMLSelectElement).value === "auto";
  profile.value.monitorOnConnect = automatic;
  monitor.value = automatic;
}
function selectProtocol(event: Event) {
  clearValidation();
  emit("protocol", (event.target as HTMLSelectElement).value as HostProtocol);
  current.value = "basic";
  if (body.value) body.value.scrollTop = 0;
}
watch([() => props.active, protocol, () => profile.value.host, () => profile.value.username,
  () => profile.value.port, () => profile.value.authMethod, () => profile.value.id], () => {
  showInputPassword.value = false;
});
watch(password, value => { if (!value) showInputPassword.value = false; });
watch(() => profile.value.keyPath, () => { if (invalidField.value === "remote-host-key") clearValidation(); });
watch(() => profile.value.id, () => {
  lastInterval = undefined;
  keepalive.value = profile.value.keepaliveIntervalMs !== 0;
  clearValidation();
  goTo("basic");
});
onMounted(() => hostInput.value?.focus({ preventScroll: true }));
defineExpose({ focusGroup: () => groupButton.value?.focus() });

function sectionTop(node: HTMLElement) {
  const pane = body.value!;
  return Math.max(0, node.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 16);
}
let targetScroll: number | undefined;
function goTo(id: Section) {
  const pane = body.value;
  const node = pane?.querySelector<HTMLElement>("#host-" + id);
  if (!pane || !node) return;
  current.value = id;
  pane.scrollTop = id === "basic" ? 0 : sectionTop(node);
  targetScroll = pane.scrollTop;
  node.focus({ preventScroll: true });
}
function syncNavigation() {
  const pane = body.value;
  if (!pane || !ssh.value || targetScroll === pane.scrollTop) return;
  targetScroll = undefined;
  if (pane.scrollTop > 0 && pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1) {
    current.value = "session";
    return;
  }
  current.value = "basic";
  for (const section of sections) {
    const node = pane.querySelector<HTMLElement>("#host-" + section.id);
    if (node && sectionTop(node) <= pane.scrollTop + 25) current.value = section.id;
  }
}
function keepFocus(event: KeyboardEvent) {
  const elements = (event.currentTarget as HTMLFormElement).querySelectorAll<HTMLElement>(
    "button:enabled, input:enabled, select:enabled, textarea:enabled",
  );
  if (!elements.length) return;
  const first = elements[0]!;
  const last = elements[elements.length - 1]!;
  if (document.activeElement === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}
function clearValidation() {
  invalidField.value = validation.value = "";
}
function invalid(id: string, message: string) {
  invalidField.value = id;
  validation.value = message;
  const field = body.value?.querySelector<HTMLInputElement>("#" + id);
  field?.focus();
  field?.scrollIntoView?.({ block: "nearest" });
}
function proceed(action: "test" | "save" | "connect") {
  if (busy.value) return;
  clearValidation();
  const p = profile.value;
  if (!p.host.trim() || /\s/.test(p.host.trim())) return invalid("remote-host-address", "请输入 IP 地址或域名，地址中不能有空格。");
  if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) return invalid("remote-host-port", "端口应为 1 到 65535 之间的整数。");
  if (action !== "test" && rdp.value && password.value && !p.username.trim()) {
    return invalid("remote-username", "填写 RDP 密码时，请同时填写用户名。");
  }
  if (ssh.value) {
    if (!p.username.trim()) return invalid("remote-username", "请填写 SSH 用户名。");
    if (keyAuth.value && !p.keyPath.trim()) return invalid("remote-host-key", "请选择私钥文件。");
    const durationValid = (value: number | undefined, max: number) =>
      value == null || String(value) === "" || (Number.isInteger(value) && value >= 1000 && value <= max);
    if (!durationValid(p.connectTimeoutMs, 120000)) return invalid("remote-timeout", "连接超时应为 1000 到 120000 毫秒。");
    if (keepalive.value && !durationValid(p.keepaliveIntervalMs, 300000)) return invalid("remote-interval", "保活间隔应为 1000 到 300000 毫秒。");
    const path = p.sftpPath;
    if (path && path !== "." && (!path.startsWith("/") || /\p{Cc}/u.test(path))) {
      return invalid("remote-directory", "请输入以 / 开头的 SFTP 绝对路径，或留空使用主目录。");
    }
  }
  if (action === "test") emit("test");
  else emit("save", action === "connect");
}
</script>

<template>
  <div class="fixed inset-0 z-[100] flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]" @keydown.esc.stop="emit('close')">
    <form class="host-dialog" :class="{ 'is-ssh': ssh }" role="dialog" aria-modal="true"
      :aria-label="hostProtocols[protocol].label + ' 主机配置'" novalidate
      @submit.prevent="proceed(desktop ? 'connect' : 'save')" @keydown.tab="keepFocus" @input="clearValidation">
      <header>
        <label class="protocol-picker">
          <Server /><select aria-label="连接协议" :value="protocol" :disabled="busy" @change="selectProtocol">
            <option v-for="(item, key) in hostProtocols" :key="key" :value="key">{{ item.label }}</option>
          </select><ChevronDown />
        </label>
        <h2>{{ heading }}</h2>
        <button type="button" class="icon close" aria-label="关闭主机配置" :disabled="busy" @click="emit('close')"><X /></button>
      </header>
      <div class="dialog-layout">
        <nav v-if="ssh" aria-label="SSH 配置分区">
          <button v-for="item in sections" :key="item.id" type="button" :aria-controls="'host-' + item.id"
            :aria-current="current === item.id ? 'location' : undefined" @click="goTo(item.id)">
            <component :is="item.icon" />{{ item.text }}
          </button>
        </nav>
        <div ref="body" class="form-scroll" @scroll.passive="syncNavigation">
          <fieldset :disabled="busy" class="min-w-0">
            <section id="host-basic" tabindex="-1" aria-label="基本信息">
              <div class="row">
                <label for="remote-name">名称</label>
                <input id="remote-name" v-model="profile.name" aria-label="显示名称" maxlength="128" placeholder="留空使用主机地址" />
              </div>
              <div v-if="ssh" class="row">
                <span id="environment-label">环境标签</span>
                <div role="group" aria-labelledby="environment-label" class="env">
                  <button type="button" :aria-pressed="!profile.environment" @click="profile.environment = undefined">无</button>
                  <button v-for="env in sshEnvironments" :key="env" type="button" :aria-pressed="profile.environment === env"
                    :data-env="env" @click="profile.environment = env">{{ environmentLabels[env] }}</button>
                </div>
              </div>
              <div class="row">
                <label for="remote-host-address">地址 / 端口</label>
                <div class="pair address">
                  <input id="remote-host-address" ref="hostInput" v-model="profile.host" aria-label="主机地址" required
                    :aria-invalid="invalidField === 'remote-host-address'" maxlength="4096" placeholder="IP 或域名" spellcheck="false" autocomplete="off" />
                  <input id="remote-host-port" v-model.number="profile.port" type="number" min="1" max="65535" required
                    :aria-invalid="invalidField === 'remote-host-port'" aria-label="端口" />
                </div>
              </div>
              <div class="row">
                <label for="remote-host-group">分组</label>
                <div class="pair">
                  <select id="remote-host-group" v-model="profile.group">
                    <option v-for="group in groups" :key="group.name" :value="group.name">{{ group.name }}</option>
                  </select>
                  <button ref="groupButton" class="icon outlined" type="button" aria-label="在主机配置中新建分组" title="新建分组" @click="emit('group')"><FolderPlus /></button>
                </div>
              </div>
            </section>
            <section v-if="protocol !== 'telnet'" id="host-auth" tabindex="-1" aria-label="身份验证">
              <div v-if="ssh" class="row">
                <label for="remote-auth">认证方式</label>
                <select id="remote-auth" v-model="profile.authMethod" @change="emit('authChange')">
                  <option value="password">密码</option>
                  <option value="key">私钥</option>
                  <option value="key+password">私钥＋密码</option>
                  <option value="agent">SSH Agent</option>
                  <option value="keyboard-interactive">键盘交互（验证码 / MFA）</option>
                  <option value="none">无凭据</option>
                </select>
              </div>
              <div class="row">
                <label for="remote-username">{{ passwordAuth ? "登录用户 / 登录密码" : "登录用户" }}</label>
                <div :class="passwordAuth ? 'pair login' : ''">
                  <input id="remote-username" v-model="profile.username" aria-label="用户名" autocomplete="username" maxlength="4096"
                    :placeholder="usernameRequired ? '用户名' : '用户名（可选）'" :aria-describedby="ssh ? undefined : 'desktop-auth-hint'"
                    :aria-invalid="invalidField === 'remote-username'" :required="usernameRequired" spellcheck="false" />
                  <div v-if="passwordAuth" class="secret">
                    <input v-model="password" aria-label="密码" :type="showInputPassword ? 'text' : 'password'" autocomplete="off"
                      :aria-describedby="ssh ? undefined : 'desktop-auth-hint'" :placeholder="passwordPlaceholder" />
                    <button type="button" class="icon" :aria-pressed="showInputPassword" :disabled="!password"
                      :title="showInputPassword ? '隐藏输入的密码' : '显示输入的密码'" @click="showInputPassword = !showInputPassword">
                      <component :is="showInputPassword ? EyeOff : Eye" />
                    </button>
                  </div>
                </div>
              </div>
              <template v-if="keyAuth">
                <div class="row">
                  <label for="remote-host-key">私钥路径</label>
                  <div class="pair">
                    <input id="remote-host-key" v-model="profile.keyPath" required placeholder="选择本机私钥文件"
                      :aria-invalid="invalidField === 'remote-host-key'" spellcheck="false" />
                    <button type="button" class="icon outlined" :disabled="!desktop" aria-label="选择私钥文件" title="选择私钥文件" @click="emit('pickKey')"><FileUp /></button>
                  </div>
                </div>
                <div class="row">
                  <label for="remote-passphrase">私钥口令</label>
                  <input id="remote-passphrase" v-model="passphrase" type="password" autocomplete="off"
                    :placeholder="useSaved && saved?.passphrase ? '已保存，可留空' : '如无口令可留空'" />
                </div>
              </template>
              <div v-if="(passwordAuth || keyAuth) && windowsDesktop" class="row">
                <span>凭据管理</span>
                <div class="grid min-w-0 gap-2">
                  <div v-if="hasSaved" class="flex flex-wrap items-center gap-2">
                    <label class="check mr-auto"><input v-model="useSaved" type="checkbox" />使用已保存的凭据</label>
                    <button v-if="saved?.password" type="button" class="link" :disabled="revealingPassword"
                      :aria-expanded="revealedPassword !== undefined" @click="emit('reveal')">{{ revealedPassword === undefined ? "查看密码" : "隐藏密码" }}</button>
                    <button type="button" class="link text-destructive" @click="emit('forget')">移除已保存的凭据</button>
                  </div>
                  <input v-if="revealedPassword !== undefined" type="text" :value="revealedPassword" autocomplete="off" spellcheck="false" readonly aria-label="已保存的密码" />
                  <label class="check"><input v-model="remember" type="checkbox" />{{ hasSaved ? "保存新输入的凭据" : "将凭据保存到 Windows 凭据管理器" }}</label>
                  <small v-if="remember && rdp">启动远程桌面前保存。选择「仅保存」会直接保存输入的凭据。</small>
                  <small v-else-if="remember">连接成功后保存。选择「仅保存」会直接保存输入的凭据。</small>
                  <small v-if="loadingCredentials" role="status">正在查询已保存的凭据…</small>
                  <small v-if="credentialError" role="status">{{ credentialError }}</small>
                </div>
              </div>
              <p v-else-if="ssh && profile.authMethod === 'agent'" class="hint">使用本机 SSH Agent 中已加载的密钥。</p>
              <p v-else-if="ssh && profile.authMethod === 'keyboard-interactive'" class="hint">连接时根据服务器提示输入密码、验证码或其他验证信息。</p>
              <p v-else-if="ssh && profile.authMethod === 'none'" class="hint">仅适用于允许无凭据认证的 SSH 服务。</p>
              <p v-if="rdp" id="desktop-auth-hint" class="hint text-muted-foreground">
                用户名支持「域名\用户名」或「用户@域名」。密码留空可在 Windows 远程桌面登录。系统策略可能要求确认服务器身份或再次验证。
                <span v-if="!windowsDesktop">请在 MilierX Windows 桌面版打开此连接。</span>
              </p>
              <p v-if="vnc" id="desktop-auth-hint" class="hint text-amber-700 dark:text-amber-300">
                使用内置 VNC 客户端。用户名可选，密码可在连接时输入。请仅在可信网络或 VPN 中使用。
              </p>
              <div v-if="ssh && desktop" class="row">
                <span>系统监控</span>
                <label class="check"><input v-model="monitor" type="checkbox" />本次连接后开启 Linux 系统监控</label>
              </div>
            </section>
            <div class="block-group">
              <div class="row">
                <label for="remote-note">主机备注<small id="remote-note-hint">仅保存在本机</small></label>
                <textarea id="remote-note" v-model="profile.note" aria-label="主机备注" aria-describedby="remote-note-hint"
                  rows="2" maxlength="1000" placeholder="可填写用途、维护窗口等，请勿填写凭据" />
              </div>
            </div>
            <template v-if="ssh">
              <section id="host-connection" tabindex="-1" aria-label="连接设置">
                <h3><Plug />连接设置</h3>
                <div class="row">
                  <label for="remote-timeout">连接超时（毫秒）<small>留空使用默认值 20000</small></label>
                  <input id="remote-timeout" v-model.number="profile.connectTimeoutMs" type="number" min="1000" max="120000"
                    :aria-invalid="invalidField === 'remote-timeout'" aria-label="连接超时（毫秒）" placeholder="20000" />
                </div>
                <div class="row">
                  <span>连接保活<small>空闲时发送 SSH 保活消息</small></span>
                  <button class="switch" type="button" role="switch" aria-label="连接保活" :aria-checked="keepalive" @click="toggleKeepalive" />
                </div>
                <div v-if="keepalive" class="row">
                  <label for="remote-interval">保活间隔（毫秒）<small>留空使用默认值 30000</small></label>
                  <input id="remote-interval" v-model.number="profile.keepaliveIntervalMs" type="number" min="1000" max="300000"
                    :aria-invalid="invalidField === 'remote-interval'" aria-label="保活间隔（毫秒）" placeholder="30000" />
                </div>
              </section>
              <section id="host-session" tabindex="-1" aria-label="会话设置">
                <h3><Terminal />会话设置</h3>
                <div class="row">
                  <label for="remote-term">终端类型<small>向服务器声明的 TERM 值</small></label>
                  <select id="remote-term" v-model="terminalType" aria-label="终端类型">
                    <option v-for="item in sshTerminalTypes" :key="item" :value="item">{{ item === "xterm-256color" ? "默认（xterm-256color）" : item }}</option>
                  </select>
                </div>
                <div v-if="desktop" class="row">
                  <label for="remote-monitor">会话监控策略<small>自动开启时，每次连接前仍可取消勾选</small></label>
                  <select id="remote-monitor" aria-label="会话监控策略" :value="profile.monitorOnConnect ? 'auto' : 'manual'" @change="setDefaultMonitor">
                    <option value="manual">手动开启</option>
                    <option value="auto">连接后自动开启</option>
                  </select>
                </div>
                <div class="row">
                  <span>始终新建独立会话<small>再次连接时保留已有会话，打开新标签</small></span>
                  <button class="switch" type="button" role="switch" aria-label="始终新建独立会话" :aria-checked="!!profile.newSession" @click="profile.newSession = !profile.newSession" />
                </div>
                <div class="row">
                  <label for="remote-directory">SFTP 初始目录<small>仅影响文件工作区，留空打开主目录</small></label>
                  <input id="remote-directory" v-model="profile.sftpPath" aria-label="SFTP 初始目录" :aria-invalid="invalidField === 'remote-directory'"
                    maxlength="4096" placeholder="例如 /srv/projects" spellcheck="false" />
                </div>
              </section>
            </template>
            <p v-else-if="protocol === 'telnet'" class="hint text-amber-700 dark:text-amber-300">Telnet 以明文传输输入和密码。仅在可信网络中使用，并按终端提示登录。</p>
          </fieldset>
        </div>
      </div>
      <div v-if="failure" class="notice text-destructive" role="alert"><CircleAlert /><span>{{ failure }}</span></div>
      <div v-else-if="testing || testStatus" class="notice result" role="status">
        <LoaderCircle v-if="testing" class="animate-spin" /><CircleCheck v-else />{{ testing ? "正在测试连接…" : testStatus }}
      </div>
      <footer>
        <button v-if="desktop" type="button" class="action outlined mr-auto" :disabled="busy || loadingCredentials" @click="proceed('test')"><Activity />测试连接</button>
        <button type="button" class="action" :disabled="busy" @click="emit('close')">取消</button>
        <button type="button" class="action" :class="desktop ? 'outlined' : 'primary'" :disabled="busy" @click="proceed('save')">仅保存</button>
        <button v-if="desktop" type="submit" class="action primary" :disabled="busy || loadingCredentials || (rdp && !windowsDesktop)">
          <component :is="saving ? LoaderCircle : title === '添加主机' ? Check : Plug" :class="{ 'animate-spin': saving }" />
          {{ saving ? "正在处理…" : title === "添加主机" ? "保存并连接" : "连接" }}
        </button>
      </footer>
    </form>
  </div>
</template>
<style scoped>
@reference "../../styles/globals.css";
.host-dialog {
  --accent-ink: var(--color-emerald-700);
  --accent-soft: color-mix(in srgb, var(--color-emerald-500) 11%, transparent);
  display: flex; flex-direction: column; overflow: hidden;
  width: min(100%, 40rem); max-height: 100%; border: 1px solid var(--border);
  border-radius: 0.85rem; color: var(--foreground); background: var(--background);
  box-shadow: 0 16px 58px rgb(10 24 35 / 18%); font-size: 0.8125rem; line-height: 1.45;
}
:global(.dark .host-dialog) { --accent-ink: var(--color-emerald-400); }
.host-dialog.is-ssh { width: min(100%, 58rem); height: min(100%, 47rem); }
header {
  display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 0.75rem;
  padding: 0.75rem 1.125rem; flex-shrink: 0; border-bottom: 1px solid var(--border);
}
h2 { font-size: 1rem; font-weight: 600; }
svg { width: 1rem; height: 1rem; flex: none; }
button, .protocol-picker { display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem; }
button { transition: background-color 120ms, color 120ms; border-radius: 0.375rem; }
button:not(:disabled) { cursor: pointer; }
button:disabled { opacity: .45; cursor: not-allowed; }
button:enabled:hover { background-color: var(--muted); }
button:focus-visible, input[type=checkbox]:focus-visible, .protocol-picker:focus-within {
  outline: 2px solid var(--accent-ink); outline-offset: 2px;
}
.protocol-picker { justify-self:start; position:relative; background:var(--muted); border-radius: 0.375rem; }
.protocol-picker svg { position: absolute; pointer-events: none; width: 0.875rem; height: 0.875rem; }
.protocol-picker svg:first-child { left: 0.6rem; color: var(--accent-ink); }
.protocol-picker svg:last-child { right: 0.5rem; color: var(--muted-foreground); }
.protocol-picker select {
  appearance:none; padding: 0.4rem 1.675rem 0.4rem 1.875rem; font-size: 0.75rem;
  font-weight: 600; cursor:pointer; background:transparent; outline:none;
}
option { background:var(--background); color:var(--foreground); }
.icon { width: 2.125rem; height: 2.125rem; color:var(--muted-foreground); }
.close { justify-self:end; }
.close svg { width:1.15rem; height:1.15rem; }
.dialog-layout { display:flex; min-height:0; flex:1 1 auto; }
nav { border-right:1px solid var(--border); padding:1rem 0.75rem; width:10.75rem; flex-shrink:0; overflow-y:auto; }
nav button {
  height:2.5rem; width:100%; justify-content:flex-start; margin-bottom:0.25rem; padding:0 0.875rem;
  color:var(--muted-foreground); gap:0.675rem; font-weight:500;
}
nav button[aria-current], nav button[aria-current]:hover { background:var(--accent-soft); color:var(--accent-ink); font-weight:600; }
.form-scroll { flex:1; min-width:0; padding:1rem 1.25rem; overflow:auto; overscroll-behavior: contain; scrollbar-width:thin; }
fieldset { display:grid; gap:0.875rem; margin:0; padding:0; }
section, .block-group {
  background:color-mix(in srgb, var(--muted) 64%, var(--background)); border-radius:0.625rem;
  padding:0 1rem; min-width:0; outline:none; border:1px solid color-mix(in srgb, var(--border) 58%, transparent);
}
h3 { display:flex; gap:0.5rem; align-items:center; padding:0.875rem 0; font-weight:600; }
h3 svg { color:var(--accent-ink); }
.row {
  min-height:3.25rem; align-items:center; display:grid; grid-template-columns:minmax(0,1fr) minmax(0,59%);
  column-gap:1.125rem; padding:0.625rem 0;
}
.row:not(:first-child), .hint:not(:first-child) { border-top:1px solid var(--border); }
.row > :first-child { font-weight: 500; }
.row > * { min-width:0; }
.row small { display:block; color:var(--muted-foreground); font-weight:400; font-size:0.72rem; line-height:1.5; margin-top:0.15rem; }
.pair { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:0.5rem; }
.address { grid-template-columns:minmax(0,1fr) 27%; }
.login { grid-template-columns:minmax(0,42%) minmax(0,1fr); }
.secret { display:flex; align-items:center; position:relative; }
.secret .icon { position:absolute; right:0; height:1.875rem; width:1.875rem; }
.row .secret input { padding-right:1.875rem; }
.row :is(input:not([type=checkbox]), select, textarea), .outlined {
  background:var(--background); border:1px solid var(--border); border-radius:0.375rem; min-width:0;
}
.row :is(input:not([type=checkbox]), select, textarea) {
  height:2.125rem; width:100%; padding:0 0.625rem; outline:none;
  font-size:0.8rem; text-overflow:ellipsis; font-variant-numeric: tabular-nums;
}
.row select { cursor:pointer; }
.row textarea { min-height: 3.875rem; max-height: 11rem; resize:vertical; padding-block:0.5rem; }
.row :is(input:not([type=checkbox]),select,textarea):focus {
  border-color:var(--accent-ink); box-shadow:0 0 0 2px var(--accent-soft);
}
.row input[aria-invalid="true"]:not([type=checkbox]) { border-color:var(--destructive); }
.check { font-size:0.775rem; display:flex; align-items:center; gap:0.5rem; cursor:pointer; }
.check input { width:0.9375rem; height:0.9375rem; flex-shrink:0; accent-color:var(--color-emerald-600); }
.link { font-size:0.75rem; text-decoration:underline; text-underline-offset:0.2rem; }
.env { display:grid; grid-template-columns:0.6fr repeat(3,1fr); border-radius:0.45rem; background:color-mix(in srgb,var(--border) 72%,transparent); padding:3px; }
.env button { font-size:0.75rem; color:var(--muted-foreground); min-height:1.8125rem; font-weight:500; white-space:nowrap; }
.env button[aria-pressed="true"] { background:var(--background); color:var(--foreground); box-shadow:0 1px 3px rgb(0 0 0 / 11%); font-weight:600; }
.env [data-env=dev][aria-pressed=true] { color:var(--accent-ink); }
.env [data-env=stg][aria-pressed=true] { @apply text-amber-700 dark:text-amber-400; }
.env [data-env=prod][aria-pressed=true] { @apply text-red-700 dark:text-red-400; }
.switch {
  width:2.375rem; height:1.375rem; border-radius:2rem; justify-self:end; justify-content:start; padding:3px;
  background:color-mix(in srgb,var(--muted-foreground) 65%, transparent);
}
.switch::before { content:""; border-radius:50%; background:white; width:1rem; height:1rem; transition:transform 140ms; }
.switch[aria-checked="true"] { background:var(--color-emerald-600); }
.switch[aria-checked="true"]::before { transform:translateX(1rem); }
button.switch:enabled:hover { background-color:var(--muted-foreground); }
button.switch[aria-checked=true]:enabled:hover { background-color:var(--color-emerald-700); }
.hint { padding-block:0.75rem; font-size:0.775rem; }
.notice { display:flex; flex:none; align-items:center; gap:0.5rem; max-height:6rem; overflow:auto; padding:0.625rem 1.375rem; font-size:0.775rem; overflow-wrap:anywhere; border-top:1px solid var(--border); }
.result { color:var(--accent-ink); }
footer { flex:none; display:flex; justify-content:flex-end; gap:0.625rem; padding:0.875rem 1.25rem; border-top:1px solid var(--border); }
.action { height:2.125rem; font-weight:500; min-width:4.75rem; padding:0 1rem; }
.action svg { width:0.9rem; height:0.9rem; }
.primary { background:var(--color-emerald-700); color:white; }
.primary:enabled:hover { background:var(--color-emerald-800); }
@media (max-width: 860px) {
  nav { width:8.5rem; padding:0.75rem 0.5rem; }
  nav button { padding:0 0.625rem; }
  .form-scroll { padding:0.875rem; }
  .row { grid-template-columns:minmax(0,1fr) minmax(0,65%); column-gap:0.75rem; }
  section, .block-group { padding:0 0.75rem; }
}
@media (max-width: 720px) {
  .dialog-layout { flex-direction:column; }
  nav { display:flex; width:100%; border-right:0; border-bottom:1px solid var(--border); padding:0.375rem; overflow-x:auto; }
  nav button { margin:0; height:2rem; justify-content:center; white-space:nowrap; }
  .row { grid-template-columns:minmax(0,1fr); gap:0.4rem; }
  .switch { grid-area: 1/1; }
  .row:has(.switch) span { grid-area:1/1; margin-right:3rem; }
  footer { padding:0.75rem; gap:0.25rem; }
  .action { padding:0 0.6rem; min-width:auto; }
}
</style>
