<script setup lang="ts">
import { ref } from "vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { terminalLibraryLimits, type LibraryGroup } from "@/lib/remote/terminalLibrary";
import type { Component } from "vue";

const props = defineProps<{
  group?: LibraryGroup;
  focusIcon?: boolean;
  parentId: string | null;
  parents: { id: string; name: string }[];
  icons: Record<string, { label: string; icon: Component }>;
  onSave: (draft: Omit<LibraryGroup, "id"> & { id?: string }) => void;
}>();
const emit = defineEmits<{ close: [] }>();
const name = ref(props.group?.name ?? "");
const icon = ref(props.group?.icon ?? "folder");
const parent = ref(props.parentId);
const error = ref("");
const input = ref<HTMLInputElement>();
const choices = ref<HTMLElement>();
function focusField() {
  if (props.focusIcon) choices.value?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
  else input.value?.select();
}
function submit() {
  try {
    props.onSave({ id: props.group?.id, name: name.value, parentId: parent.value, icon: icon.value });
    emit("close");
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason);
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="max-w-sm overflow-y-auto" @open-auto-focus.prevent="focusField">
      <DialogHeader><DialogTitle>{{ focusIcon ? "设置分组图标" : group ? "编辑分组" : "新建分组" }}</DialogTitle></DialogHeader>
      <form class="grid min-w-0 gap-4 text-[13px]" @submit.prevent="submit" @input="error = ''">
        <label class="grid min-w-0 gap-1.5">上级分组
          <select v-model="parent" aria-label="上级分组" class="h-9 min-w-0 rounded-md border bg-background px-2">
            <option :value="null">顶层分组</option>
            <option v-for="item in parents" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </label>
        <label class="grid min-w-0 gap-1.5">分组名称
          <input ref="input" v-model="name" aria-label="分组名称" :maxlength="terminalLibraryLimits.name"
            autocomplete="off" placeholder="输入分组名称" class="h-9 min-w-0 rounded-md border bg-background px-2.5" />
        </label>
        <fieldset>
          <legend class="mb-2">分组图标</legend>
          <div ref="choices" class="grid grid-cols-6 gap-2">
            <button v-for="(choice, key) in icons" :key="key" type="button" :title="choice.label" :aria-label="choice.label"
              :aria-pressed="icon === key" class="grid h-9 place-items-center rounded-md border hover:bg-muted aria-pressed:border-emerald-600 aria-pressed:bg-emerald-600/10 aria-pressed:text-emerald-700 dark:aria-pressed:text-emerald-400" @click="icon = key">
              <component :is="choice.icon" class="size-4" />
            </button>
          </div>
        </fieldset>
        <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" @click="emit('close')">取消</Button>
          <Button type="submit" class="bg-emerald-700 text-white hover:bg-emerald-800">保存</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
