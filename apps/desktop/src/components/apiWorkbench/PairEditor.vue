<script setup lang="ts">
import { computed } from "vue";
import { LockKeyhole, LockKeyholeOpen, Plus, Trash2 } from "@lucide/vue";
import { commonHeaders } from "@/lib/apiWorkbench/hoppscotch/headers";
import { sensitive } from "@/lib/apiWorkbench/library";
import type { Pair } from "@/lib/apiWorkbench/model";

const rows = defineModel<Pair[]>({ required: true });
const props = defineProps<{ label: string; headers?: boolean; environment?: boolean }>();
const blank = () => ({ key: "", value: "", active: true });
const items = computed<Pair[]>(() => (rows.value.length ? rows.value : [blank()]));
function change(index: number, patch: Partial<Pair>) {
  const next = items.value.slice();
  next[index] = { ...next[index], ...patch };
  rows.value = next;
}
function privateValue(row: Pair) {
  return row.secret || ((props.environment || props.headers) && sensitive(row.key));
}
</script>

<template>
  <div class="pairs">
    <div class="line headings">
      <span></span><span>{{ environment ? "变量名" : "名称" }}</span
      ><span>{{ environment ? "变量值" : "值" }}</span>
      <span>{{ environment ? "私密" : "说明" }}</span>
      <button type="button" :title="'添加' + label" :aria-label="'添加' + label" @click="rows = [...items, blank()]"><Plus /></button>
    </div>
    <div v-for="(row, i) in items" :key="i" class="line" :class="{ inactive: !row.active }">
      <input type="checkbox" :aria-label="'启用' + label + (i + 1)" :checked="row.active" @change="change(i, { active: !row.active })" />
      <input :list="headers ? 'api-common-headers' : undefined" :aria-label="label + '名称' + (i + 1)" :placeholder="headers ? '请求头名称' : environment ? '例如 baseUrl' : '参数名'" :value="row.key" @input="change(i, { key: ($event.target as HTMLInputElement).value })" />
      <input :type="privateValue(row) ? 'password' : 'text'" autocomplete="off" :aria-label="label + '值' + (i + 1)" :value="row.value" :placeholder="privateValue(row) ? '仅本次会话' : '输入值'" @input="change(i, { value: ($event.target as HTMLInputElement).value })" />
      <button v-if="environment" type="button" :disabled="sensitive(row.key)" :aria-pressed="!!privateValue(row)" :title="privateValue(row) ? '私密值仅本次会话可用' : '设为私密，仅本次会话可用'" @click="change(i, { secret: !row.secret })">
        <LockKeyhole v-if="privateValue(row)" /><LockKeyholeOpen v-else />
      </button>
      <input v-else :aria-label="label + '说明' + (i + 1)" :value="row.description" placeholder="可选" @input="change(i, { description: ($event.target as HTMLInputElement).value })" />
      <button type="button" :disabled="!rows.length" :title="'删除' + label + (i + 1)" @click="rows = rows.filter((_, j) => i !== j)"><Trash2 /></button>
    </div>
    <button type="button" class="add" @click="rows = [...items, blank()]"><Plus />添加{{ label }}</button>
    <datalist v-if="headers" id="api-common-headers"><option v-for="key in commonHeaders" :key="key" :value="key" /></datalist>
  </div>
</template>

<style scoped>
.pairs {
  font-size: 12px;
  min-width: 0;
}
.line {
  display: grid;
  align-items: center;
  grid-template-columns: 32px minmax(0, 1fr) minmax(0, 1.5fr) minmax(64px, 0.9fr) 32px;
  border: 1px solid var(--border);
  border-top: 0;
  min-height: 34px;
}
.line > :is(input:not([type="checkbox"]), span:not(:first-child)) {
  padding: 6px 10px;
  border-left: 1px solid var(--border);
  min-width: 0;
  height: 100%;
  border-radius: 0;
}
.line input {
  background: transparent;
  accent-color: var(--api-blue, var(--primary));
}
.line input:focus-visible {
  outline: 1px solid var(--api-blue, var(--ring));
  outline-offset: -1px;
}
.line input[type="checkbox"],
.line button {
  justify-self: center;
}
.line.inactive input:not([type="checkbox"]) {
  color: var(--muted-foreground);
  text-decoration: line-through;
}
.headings {
  border-top: 1px solid var(--border);
  background: var(--api-surface, var(--muted));
  color: var(--muted-foreground);
  border-radius: 5px 5px 0 0;
}
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 25px;
  min-width: 25px;
  border-radius: 4px;
  color: var(--muted-foreground);
}
button:hover:not(:disabled) {
  background: var(--muted);
  color: var(--foreground);
}
button:disabled {
  opacity: 0.45;
}
button[aria-pressed="true"],
button.add {
  color: var(--api-blue, var(--primary));
}
button.add {
  padding: 0 6px;
  margin-top: 6px;
}
svg {
  width: 14px;
  height: 14px;
}
</style>
