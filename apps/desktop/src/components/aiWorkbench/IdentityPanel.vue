<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Cloud, HardDrive, RefreshCw } from "@lucide/vue";
import { formatDate, type Login, type Space, type Conflict } from "@/lib/aiWorkbench/space";
const props = defineProps<{ space: Space }>();
const mode = ref<Login["mode"]>("milierx");
const serverUrl = ref("");
const username = ref("");
const password = ref("");
const status = computed(() => props.space.status);
const blocked = computed(() => props.space.syncing || props.space.switching || props.space.working || props.space.kb?.running);
watch(mode, (v) => {
  password.value = serverUrl.value = username.value = "";
  if (v === "nextcloud") {
    try {
      const account = JSON.parse(localStorage.getItem("milierx.nextcloud-account.v1") || "null")?.account;
      if (typeof account?.serverUrl === "string" && typeof account?.username === "string") {
        serverUrl.value = account.serverUrl;
        username.value = account.username;
      }
    } catch {
      /* A damaged optional hint must never block manual login. */
    }
  }
});
function login() {
  const request = { mode: mode.value, serverUrl: serverUrl.value.trim(), username: username.value.trim(), password: password.value };
  password.value = "";
  void props.space.open(request);
}
function name(c: Conflict) {
  return props.space.sessions.find((d) => d.id === c.id)?.data.title || props.space.resources.find((d) => d.id === c.id)?.data.name || ({ knowledge: "知识分片", preferences: "工作台设置", usage: "使用记录", session: "会话" } as Record<string, string>)[c.kind] || "空间项目";
}
</script>
<template>
  <div class="ai-panel-body">
    <div class="ai-identity">
      <component :is="status.mode === 'local' ? HardDrive : Cloud" />
      <div>
        <strong>{{ status.displayName || "本地空间" }}</strong>
        <p>{{ space.label }}</p>
      </div>
    </div>
    <template v-if="!space.native"><p>浏览器预览仅在当前页面保留会话。请在桌面版登录和同步。</p></template>
    <template v-else-if="status.mode === 'local'">
      <p>当前会话、文件和知识库只保存在此电脑。登录将切换到独立的个人空间，不会把本地空间自动上传。</p>
      <form class="ai-stack" @submit.prevent="login">
        <h3>登录个人空间</h3>
        <select v-model="mode" aria-label="登录方式">
          <option value="milierx">MilierX 统一登录</option>
          <option value="nextcloud">使用 Nextcloud 账号</option>
        </select>
        <label
          >{{ mode === "milierx" ? "MilierX 身份服务地址" : "Nextcloud 站点地址" }}
          <input v-model="serverUrl" required type="url" placeholder="https://cloud.example.com" autocomplete="off" />
        </label>
        <label>用户 ID<input v-model="username" required autocomplete="username" /></label>
        <label
          >{{ mode === "milierx" ? "密码" : "应用密码" }}
          <input v-model="password" type="password" :required="mode === 'milierx'" :placeholder="mode === 'nextcloud' ? '已绑定的账号可留空' : ''" autocomplete="current-password" />
        </label>
        <p v-if="mode === 'milierx'">请使用组织的身份服务地址。使用随附的身份适配器时，填写 Nextcloud 用户 ID 和应用密码。</p>
        <p>登录后会自动同步会话、使用记录、Agent、个人资料和知识库。请先确认云端存储已获授权。</p>
        <button class="ai-button primary" type="submit" :disabled="blocked">{{ space.switching ? "正在验证…" : "登录并同步" }}</button>
      </form>
    </template>
    <template v-else>
      <strong class="ai-break">{{ status.account?.serverUrl }}</strong>
      <p>Nextcloud · {{ status.account?.username }}</p>
      <p>最近同步　{{ formatDate(status.lastSync) }}<br />待处理　{{ status.pending }} 项</p>
      <p v-if="status.error" role="alert">{{ status.error }} 离线更改已保留。</p>
      <div class="ai-line">
        <button class="ai-button primary" :disabled="blocked" @click="space.sync([], true)"><RefreshCw />{{ space.syncing ? "同步中…" : "立即同步" }}</button>
        <button class="ai-button" :disabled="blocked" @click="space.open('logout')">退出登录</button>
      </div>
      <p>退出后回到本地空间。未同步的内容将在下次登录此账号时继续同步。</p>
      <h3 v-if="status.conflicts.length">请选择要保留的版本</h3>
      <article v-for="c in status.conflicts" :key="c.id" class="ai-record">
        <b>{{ name(c) }} · {{ c.id.slice(-8) }}</b>
        <p>本机与云端均有修改，另一版本将被覆盖。</p>
        <div class="ai-line">
          <button class="ai-button" :disabled="blocked" @click="space.sync([{ ...c, choice: 'local' }], true)">保留本机</button>
          <button class="ai-button" :disabled="blocked" @click="space.sync([{ ...c, choice: 'cloud' }], true)">保留云端</button>
        </div>
      </article>
      <h3>同步日志</h3>
      <p v-if="!status.logs.length">暂无记录</p>
      <p v-for="(log, i) in status.logs.slice(0, 30)" :key="i">{{ formatDate(log.at) }}<br />{{ log.message }}</p>
    </template>
    <details>
      <summary>使用记录 · {{ space.usage.length }} 次</summary>
      <p v-for="u in space.usage.slice(0, 50)" :key="u.id">{{ formatDate(u.updatedAt) }} · {{ u.data.model }} · {{ u.data.status }} · {{ u.data.tools }} 次工具调用</p>
    </details>
  </div>
</template>
