<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { Check, Copy, Play, SquareTerminal, TextCursorInput, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { copyToClipboard } from "@/lib/common/clipboard";
import { parseCommandTemplate } from "@/lib/remote/commandTemplate";

const props = defineProps<{
  name: string;
  content: string;
  target?: { id: string; name: string };
  onSend: (id: string, text: string, execute: boolean) => Promise<void>;
}>();
const emit = defineEmits<{ close: [] }>();

// A preview belongs to the command and session that were open when it was created.
const target = props.target && { ...props.target };
const stale = ref(false);
const pending = ref(false);
const confirming = ref("");
const copied = ref("");
const error = ref("");
const scrollArea = ref<HTMLElement>();
const values = reactive<Record<string, string>>(Object.create(null));
const parsed = computed(() => {
  try { return { template: parseCommandTemplate(props.content) }; }
  catch (reason) { return { error: (reason as Error).message }; }
});
const variables = computed(() => parsed.value.template?.variables ?? []);
const incomplete = computed(() => variables.value.some(name => !values[name]?.trim()));
const preview = computed(() => {
  if (!parsed.value.template || incomplete.value) return { text: "", error: parsed.value.error };
  try { return { text: parsed.value.template.render(values), error: "" }; }
  catch (reason) { return { text: "", error: (reason as Error).message }; }
});
const multiline = computed(() => preview.value.text.includes("\n"));
const canSend = computed(() => !!target?.id && !stale.value && props.target?.id === target.id && !!preview.value.text && !pending.value);

watch([() => props.target?.id, () => props.target?.name, () => props.content, () => props.name], () => {
  stale.value = true;
  confirming.value = "";
}, { flush: "sync" });
watch(() => preview.value.text, () => {
  confirming.value = copied.value = error.value = "";
}, { flush: "sync" });
watch([confirming, error], () => {
  const pane = scrollArea.value;
  if (pane && (confirming.value || error.value)) pane.scrollTop = pane.scrollHeight;
}, { flush: "post" });

async function copy() {
  const text = preview.value.text;
  if (!text || pending.value) return;
  error.value = "";
  try {
    await copyToClipboard(text);
    if (preview.value.text === text) copied.value = text;
  } catch {
    error.value = "复制失败，请选中命令手动复制。";
  }
}

async function send(execute: boolean) {
  const text = preview.value.text;
  if (!target || !canSend.value || (execute ? confirming.value !== text : multiline.value || confirming.value)) return;
  pending.value = true;
  error.value = "";
  try {
    await props.onSend(target.id, text, execute);
    emit("close");
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "未能发送命令，请检查当前会话。";
    confirming.value = "";
    pending.value = false;
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && !pending && emit('close')">
    <DialogContent class="max-w-xl grid-rows-[auto_minmax(0,1fr)_auto] gap-0" :show-close-button="false">
      <DialogHeader class="gap-1.5 border-b pr-8 pb-3">
        <DialogTitle>命令预览</DialogTitle>
        <DialogDescription class="text-xs">{{ name }}</DialogDescription>
        <Button type="button" variant="ghost" size="icon-sm" class="absolute top-2.5 right-3" aria-label="关闭命令预览" :disabled="pending" @click="emit('close')"><X /></Button>
      </DialogHeader>
      <div ref="scrollArea" class="min-h-0 space-y-4 overflow-y-auto py-4 text-[13px]">
        <div class="flex items-center gap-2 rounded-md bg-muted/55 p-2.5">
          <SquareTerminal class="size-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
          <span class="shrink-0 text-muted-foreground">目标会话</span>
          <strong class="ml-auto break-all text-right font-medium">{{ target?.name || "未连接" }}</strong>
        </div>
        <fieldset v-if="variables.length" :disabled="pending || !!confirming" class="min-w-0 space-y-2">
          <legend class="mb-1 font-medium">命令变量</legend>
          <div class="grid min-w-0 gap-3 sm:grid-cols-2">
            <label v-for="key in variables" :key="key" class="grid min-w-0 gap-1.5">
              <span class="break-all font-mono text-xs">{{ key }}</span>
              <input v-model="values[key]" :aria-label="key" required autocomplete="off" spellcheck="false"
                placeholder="请输入值" class="h-9 min-w-0 rounded-md border bg-background px-2.5 focus-visible:border-emerald-600 focus-visible:ring-2 focus-visible:ring-emerald-600/15 focus-visible:outline-none" />
            </label>
          </div>
          <p class="text-xs text-muted-foreground">变量会原样替换。请检查引号和特殊字符，输入值仅用于本次预览。</p>
        </fieldset>
        <div class="space-y-2">
          <p class="font-medium">{{ preview.text ? "最终命令" : "命令模板" }}</p>
          <pre :aria-label="preview.text ? '最终命令' : '命令模板'" class="max-h-56 overflow-y-auto rounded-md bg-zinc-950 p-3 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-zinc-100 dark:border">{{ preview.text || content }}</pre>
          <p v-if="!target || stale" class="text-xs text-muted-foreground">{{ stale ? "会话或命令已变更，请重新打开预览后再发送。" : "可复制命令，连接终端后重新打开预览即可发送。" }}</p>
          <p v-else-if="multiline" class="text-xs text-amber-700 dark:text-amber-400">多行命令无法仅填入。请逐行核对后再执行。</p>
          <p v-else class="text-xs text-muted-foreground">「填入终端」只发送文本，不附加回车。</p>
        </div>
        <p v-if="preview.error || error" role="alert" class="break-all text-xs text-destructive">{{ preview.error || error }}</p>
        <p v-if="confirming" role="alert" class="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 leading-relaxed break-all text-amber-800 dark:text-amber-300">
          确认向「{{ target?.name }}」发送{{ multiline ? "全部命令" : "命令" }}并回车？请确保终端正在等待命令，输入行为空。
        </p>
      </div>
      <DialogFooter>
        <template v-if="confirming">
          <Button type="button" :disabled="!canSend" class="bg-emerald-700 text-white hover:bg-emerald-800 sm:mr-auto" @click="send(true)">
            <Play />{{ pending ? "发送中…" : "确认执行" }}
          </Button>
          <Button type="button" variant="outline" :disabled="pending" @click="confirming = ''">返回修改</Button>
        </template>
        <template v-else>
          <Button type="button" variant="outline" class="sm:mr-auto" :disabled="!preview.text || pending" @click="copy">
            <component :is="copied ? Check : Copy" />{{ copied ? "已复制" : "复制命令" }}
          </Button>
          <Button type="button" variant="ghost" :disabled="pending" @click="emit('close')">取消</Button>
          <Button type="button" variant="outline" :disabled="!canSend || multiline" @click="send(false)"><TextCursorInput />填入终端</Button>
          <Button type="button" :disabled="!canSend" class="bg-emerald-700 text-white hover:bg-emerald-800" @click="confirming = preview.text">
            <Play />执行命令
          </Button>
        </template>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
