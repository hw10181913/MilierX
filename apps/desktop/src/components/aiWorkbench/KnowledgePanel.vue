<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RefreshCw, Search, Square, BookOpen } from "@lucide/vue";
import { formatDate, problem, type Space } from "@/lib/aiWorkbench/space";
import { readingLabel, referenceText } from "@/lib/aiWorkbench/library";
import type { AgentSource } from "@/lib/aiWorkbench/agent";
const props = defineProps<{ space: Space }>();
const emit = defineEmits<{ cite: [source: AgentSource]; read: [source: AgentSource] }>();
const kb = computed(() => props.space.kb);
const url = ref("");
const username = ref("");
const password = ref("");
const query = ref("");
const hits = ref<AgentSource[]>([]);
const busy = ref(false);
const searched = ref(false);
const confirming = ref(false);
const rebinding = ref(false);
watch(
  () => props.space.knowledgeScope,
  () => {
    hits.value = [];
    searched.value = false;
  },
);
watch(
  kb,
  (value) => {
    if (!value || rebinding.value || !value.bound) return;
    url.value = value.url;
    username.value = value.username;
  },
  { immediate: true },
);
async function attempt(fn: () => Promise<unknown>) {
  if (busy.value) return;
  busy.value = true;
  try {
    await fn();
  } catch (e) {
    props.space.error = problem(e);
  } finally {
    busy.value = false;
  }
}
async function start() {
  const source = { url: url.value.trim(), username: username.value.trim(), password: password.value };
  password.value = "";
  await attempt(async () => {
    await props.space.control("start", source);
    rebinding.value = false;
  });
}
async function search() {
  await attempt(async () => {
    hits.value = await props.space.search(query.value, 12);
    searched.value = true;
  });
}
</script>
<template>
  <div class="ai-panel-body">
    <h3>业务记忆</h3>
    <p v-if="kb?.productOnly">此知识源仅收录 FAQ、产品介绍、使用手册和操作指南等产品资料。</p>
    <div class="ai-metrics">
      <div>
        <b>{{ (kb?.documents ?? 0).toLocaleString() }}</b
        >知识条目
      </div>
      <div>
        <b>{{ (kb?.chunks ?? 0).toLocaleString() }}</b
        >索引分片
      </div>
      <div>
        <b>{{ (kb?.metadataOnly ?? 0).toLocaleString() }}</b
        >仅元数据
      </div>
    </div>
    <form class="ai-line" @submit.prevent="search">
      <input v-model="query" :placeholder="kb?.productOnly ? '搜索 FAQ、产品功能或操作步骤' : '搜索业务规则、接口或案例'" aria-label="搜索业务知识" maxlength="500" />
      <button class="ai-button" :disabled="!query.trim() || busy || !kb?.chunks"><Search />搜索</button>
    </form>
    <p v-if="searched && !hits.length">没有找到匹配资料，试试更短的关键词。</p>
    <article v-for="(hit, i) in hits" :key="i" class="ai-record">
      <b>{{ hit.title }}</b>
      <p class="ai-excerpt">{{ referenceText(hit) }}</p>
      <div class="ai-line">
        <button v-if="hit.id || hit.url" class="ai-link" @click="emit('read', hit)"><BookOpen />{{ readingLabel(hit) }}</button>
        <button class="ai-link" @click="emit('cite', hit)">引用到会话</button>
      </div>
    </article>
    <h3>Confluence 知识源</h3>
    <p v-if="!space.native">请在 Windows 桌面版绑定内网知识源。</p>
    <template v-else>
      <div v-if="kb?.running || kb?.bound" class="ai-stack">
        <strong class="ai-break">{{ kb.url }}</strong>
        <p>{{ kb.username }} · {{ kb.phase }} · 已扫描 {{ kb.scanned }}</p>
        <p>更新 {{ kb.updated }}　跳过 {{ kb.skipped }}　失败 {{ kb.failed }}</p>
        <p>最近完成　{{ formatDate(kb.lastSuccess) }}</p>
        <p v-if="kb.ocrPending || kb.ocrPages || kb.ocrSkipped">文字识别 · 待处理 {{ kb.ocrPending }}，本批 {{ kb.ocrPages }} 页，未识别 {{ kb.ocrSkipped }} 项</p>
        <div class="ai-line">
          <button v-if="kb.running" class="ai-button" :disabled="busy" @click="attempt(() => space.control('cancel'))"><Square />停止学习</button>
          <template v-else>
            <button class="ai-button primary" :disabled="busy || space.syncing" @click="attempt(() => space.control('start'))"><RefreshCw />增量学习</button>
            <button class="ai-link" @click="rebinding = !rebinding">{{ rebinding ? "取消" : "重新验证" }}</button>
            <button class="ai-link" @click="confirming = !confirming">解绑</button>
          </template>
        </div>
        <p>在有权访问知识源的设备上运行「增量学习」，可为旧资料补齐配图，无需另行打开源站。{{ space.status.mode === "local" ? "当前为本地空间，图片只保存在本机。" : "原图将同步至同一账号的其他设备。" }}</p>
        <button v-if="kb.ocrPending && !kb.running" class="ai-button" :disabled="busy || space.syncing" @click="attempt(() => space.control('ocr'))">识别图片与 PDF · 下一批</button>
        <label v-if="kb.ocrPending || space.preferences.autoOcr"
          >本机文字识别
          <select :value="space.preferences.autoOcr ? 'auto' : 'manual'" @change="attempt(() => space.prefs({ autoOcr: ($event.target as HTMLSelectElement).value === 'auto' }))">
            <option value="manual">仅手动</option>
            <option value="auto">空闲时分批识别</option>
          </select>
        </label>
        <div v-if="confirming" class="ai-stack">
          <p>解绑会清除本机知识源凭据，已学内容会保留。</p>
          <div class="ai-line">
            <button
              class="ai-button"
              @click="
                attempt(async () => {
                  await space.control('unbind');
                  confirming = false;
                })
              "
            >
              确认解绑
            </button>
            <button class="ai-link" @click="confirming = false">取消</button>
          </div>
        </div>
      </div>
      <p v-if="kb?.error" role="alert">{{ kb.error }}</p>
      <form v-if="!kb?.running && (!kb?.bound || rebinding)" class="ai-stack" @submit.prevent="start">
        <label>服务地址<input v-model="url" required type="url" placeholder="https://wiki.example.com" autocomplete="off" /></label>
        <label>账号<input v-model="username" required autocomplete="off" /></label>
        <label>密码<input v-model="password" type="password" required autocomplete="new-password" /></label>
        <p v-if="url.startsWith('http:')" role="alert">HTTP 不加密传输，请仅在可信内网使用。</p>
        <p>按知识源的收录范围，在本机为当前账号可见的内容生成索引。{{ space.status.mode === "local" ? "本地空间不上传云端。" : "本空间的知识分片将同步至个人 Nextcloud。" }}</p>
        <button type="submit" class="ai-button primary" :disabled="busy || space.syncing || !password">验证并开始学习</button>
      </form>
      <label
        >自动学习
        <select :value="space.preferences.interval ?? 360" @change="attempt(() => space.prefs({ interval: Number(($event.target as HTMLSelectElement).value) }))">
          <option :value="0">仅手动</option>
          <option :value="60">每小时</option>
          <option :value="360">每 6 小时</option>
          <option :value="1440">每天</option>
        </select>
      </label>
      <p>MilierX 运行期间自动检查变更。未提取正文的附件仅能检索文件名和来源。</p>
    </template>
  </div>
</template>
