<script setup lang="ts">
import { computed, ref } from "vue";
import { Pencil, Plus, Download, Trash2, Upload } from "@lucide/vue";
import { downloadResource } from "@/lib/aiWorkbench/library";
import { newDoc, problem, type Doc, type Resource, type Space } from "@/lib/aiWorkbench/space";
const props = defineProps<{ space: Space }>();
const emit = defineEmits<{ use: [doc: Doc<Resource>]; upload: [] }>();
const tabs = { template: "Agent 模板", prompt: "提示词", file: "上传文件" } as const;
const tab = ref<keyof typeof tabs>("template");
const items = computed(() => props.space.resources.filter((r) => r.kind === tab.value));
const draft = ref<Doc<Resource>>();
const remove = ref("");
function edit(item?: Doc<Resource>) {
  draft.value = item ? { ...item, data: { ...item.data } } : newDoc(tab.value, { name: "", text: "" });
}
async function commit(item: Doc<Resource>) {
  try {
    await props.space.save(item);
    draft.value = undefined;
    remove.value = "";
  } catch (e) {
    props.space.error = problem(e);
  }
}
</script>
<template>
  <div class="ai-panel-body">
    <div class="ai-tabs">
      <button
        v-for="(title, id) in tabs"
        :key="id"
        :aria-pressed="tab === id"
        @click="
          tab = id;
          draft = undefined;
          remove = '';
        "
      >
        {{ title }}
      </button>
    </div>
    <form v-if="draft" class="ai-stack" @submit.prevent="commit(draft)">
      <label>名称<input v-model.trim="draft.data.name" required maxlength="80" /></label>
      <label>{{ tab === "template" ? "角色与任务说明" : "提示词内容" }}<textarea v-model.trim="draft.data.text" rows="9" maxlength="10000" required /></label>
      <div class="ai-line">
        <button class="ai-button primary" type="submit" :disabled="!draft.data.name || !draft.data.text">保存</button>
        <button class="ai-button" type="button" @click="draft = undefined">取消</button>
      </div>
    </form>
    <template v-else>
      <p>{{ tab === "file" ? "单个文件上限 10 MiB。UTF-8 文本可引用前 1 MiB，其他格式只保存原件。" : tab === "template" ? "保存角色和工作要求，选择模板后应用于当前会话。" : "保存常用提问，使用前可在输入框编辑。" }}</p>
      <button v-if="tab === 'file'" class="ai-button" @click="emit('upload')"><Upload />选择文件</button>
      <button v-else class="ai-button" @click="edit()"><Plus />新建{{ tabs[tab] }}</button>
      <p v-if="!items.length">暂无{{ tabs[tab] }}</p>
      <article v-for="doc in items" :key="doc.id" class="ai-record">
        <b>{{ doc.data.name }}</b>
        <p v-if="doc.data.bytes">{{ Math.ceil(doc.data.bytes / 1024) }} KiB · {{ doc.data.text ? "可引用" : "仅原件" }}</p>
        <p class="ai-excerpt">{{ doc.data.text.slice(0, 240) }}</p>
        <div v-if="remove === doc.id" class="ai-line">
          <button class="ai-button" @click="commit({ ...doc, deleted: true })">确认删除</button>
          <button class="ai-link" @click="remove = ''">取消</button>
        </div>
        <div v-else class="ai-line">
          <button v-if="doc.data.text" class="ai-link" @click="emit('use', doc)">{{ tab === "file" ? "引用到会话" : "使用" }}</button>
          <button v-if="tab !== 'file'" class="ai-link" @click="edit(doc)"><Pencil />编辑</button>
          <button v-else class="ai-link" @click="downloadResource(doc.data)"><Download />下载</button>
          <button class="ai-link" @click="remove = doc.id"><Trash2 />删除</button>
        </div>
      </article>
    </template>
  </div>
</template>
