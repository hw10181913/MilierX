<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { FileUp } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { importFormats, importedProtocols, maxHosts, maxImportBytes, parseHostImport, planHostImport, readHostImportFile, type HostImportResult, type ImportFormat } from "@/lib/remote/hostImport";
import { DEFAULT_HOST_GROUP, hostProtocols, type HostGroup, type HostProfile, type HostProtocol } from "@/lib/remote/workspace";

const props = defineProps<{ groups: HostGroup[]; profiles: HostProfile[]; allowPasswords: boolean; commit: (source: HostImportResult) => Promise<void> }>();
const open = ref(false);
const format = ref<ImportFormat>("xterminal");
const protocol = ref<HostProtocol>("ssh");
const group = ref(DEFAULT_HOST_GROUP);
const pasted = ref("");
const files = ref<File[]>([]);
const result = ref<HostImportResult>();
const error = ref("");
const reading = ref(false);
const submitting = ref(false);
let revision = 0;
const plan = computed(() => result.value && planHostImport(props.profiles, result.value, props.allowPasswords));
const canApply = computed(() => !!(plan.value?.additions.length || plan.value?.passwords.size));

watch([format, protocol, group, pasted, files, open], () => {
  revision++;
  reading.value = false;
  result.value = undefined;
  error.value = "";
}, { flush: "sync" });
watch(open, (visible) => {
  if (!visible) { pasted.value = ""; files.value = []; }
});
watch(format, () => { files.value = []; pasted.value = ""; });

async function preview() {
  if (reading.value) return;
  error.value = "";
  const current = ++revision;
  const source = format.value;
  const selectedFiles = files.value;
  const target = group.value;
  const defaultProtocol = protocol.value;
  reading.value = true;
  try {
    if (selectedFiles.length > maxHosts || selectedFiles.reduce((bytes, file) => bytes + file.size, 0) > maxImportBytes * 10) {
      throw new Error("批量文件总大小不能超过 10 MB，最多选择 1000 个文件。");
    }
    const parsed = parseHostImport(source === "xterminal" ? pasted.value : "", source, defaultProtocol, target);
    for (const file of selectedFiles) {
      let next: ReturnType<typeof parseHostImport>;
      try { next = parseHostImport(await readHostImportFile(file), source, defaultProtocol, target, file.name); }
      catch { parsed.skipped++; continue; }
      if (current !== revision) return;
      if (parsed.profiles.length + next.profiles.length > maxHosts) throw new Error(`一次最多导入 ${maxHosts} 条连接。`);
      parsed.profiles.push(...next.profiles);
      for (const [id, password] of next.sshPasswords) parsed.sshPasswords.set(id, password);
      parsed.skipped += next.skipped;
    }
    if (current === revision) result.value = parsed;
  } catch (cause) {
    if (current === revision) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (current === revision) reading.value = false;
  }
}

async function apply() {
  if (!result.value || !canApply.value || submitting.value) return;
  submitting.value = true;
  try { await props.commit(result.value); open.value = false; }
  catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { submitting.value = false; }
}
</script>

<template>
  <Dialog :open="open" @update:open="!submitting && (open = $event)">
    <DialogTrigger as-child>
      <Button type="button" size="sm" variant="outline" class="min-w-0 flex-1 px-1.5"><FileUp class="size-3.5" />导入会话</Button>
    </DialogTrigger>
    <DialogContent class="max-w-xl overflow-auto" :show-close-button="!submitting">
      <DialogHeader>
        <DialogTitle>导入会话</DialogTitle>
        <DialogDescription>预览后将会话添加到终端工作台。{{ allowPasswords ? "XTerminal 导出的 SSH 密码会保存到 Windows 凭据管理器。" : "SSH 密码可在 Windows 桌面版导入。" }}</DialogDescription>
      </DialogHeader>
      <fieldset :disabled="submitting" class="grid min-w-0 gap-3 text-xs sm:grid-cols-2">
        <label class="grid gap-1.5">来源
          <select v-model="format" class="rounded-md border bg-background p-2 focus-visible:outline-primary">
            <option v-for="(source, key) in importFormats" :key="key" :value="key">{{ source.label }}</option>
          </select>
        </label>
        <label class="grid gap-1.5">导入到分组
          <select v-model="group" class="rounded-md border bg-background p-2 focus-visible:outline-primary">
            <option v-for="item in groups" :key="item.name" :value="item.name">{{ item.name }}</option>
          </select>
        </label>
        <label v-if="format === 'xterminal'" class="grid gap-1.5">源记录未标注协议时使用
          <select v-model="protocol" class="rounded-md border bg-background p-2 focus-visible:outline-primary">
            <option v-for="item in importedProtocols" :key="item" :value="item">{{ hostProtocols[item].label }}</option>
          </select>
        </label>
        <label class="grid min-w-0 gap-1.5" :class="{ 'sm:col-span-2': format !== 'xterminal' }">选择文件（{{ importFormats[format].extensions.replace(',', ' / ') }}）
          <input :key="format" type="file" multiple :accept="importFormats[format].extensions" class="max-w-full rounded-md border bg-background p-1.5 focus-visible:outline-primary" @change="files = Array.from(($event.target as HTMLInputElement).files ?? [])" />
        </label>
        <label v-if="format === 'xterminal'" class="grid gap-1.5 sm:col-span-2">或粘贴 XTerminal 导出的内容
          <textarea v-model="pasted" rows="4" autocomplete="off" spellcheck="false" class="rounded-md border bg-background p-2 font-mono focus-visible:outline-primary" />
        </label>
      </fieldset>
      <div v-if="result && plan" class="min-w-0 space-y-2 text-xs">
        <p role="status">待导入 {{ plan.additions.length }} 条，重复 {{ result.profiles.length - plan.additions.length }} 条，无效或不支持 {{ result.skipped }} 条。</p>
        <p v-if="plan.passwords.size" class="text-muted-foreground">可保存 {{ plan.passwords.size }} 个 SSH 密码。重复会话只补充尚未保存的密码。</p>
        <ul v-if="plan.additions.length" class="max-h-40 overflow-y-auto rounded-md border divide-y" aria-label="待导入连接">
          <li v-for="profile in plan.additions" :key="profile.id" class="flex items-baseline justify-between gap-2 px-2.5 py-2">
            <span class="break-all font-medium">{{ profile.name }}</span>
            <span class="break-all text-right text-muted-foreground">{{ hostProtocols[profile.protocol ?? 'ssh'].label }} · {{ profile.host }}:{{ profile.port }}</span>
          </li>
        </ul>
      </div>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
      <DialogFooter>
        <Button type="button" size="sm" variant="outline" :disabled="submitting || reading || (!files.length && !(format === 'xterminal' && pasted.trim()))" @click="preview">{{ reading ? "正在读取…" : "预览" }}</Button>
        <Button type="button" size="sm" :disabled="!canApply || reading || submitting" @click="apply">{{ submitting ? "正在导入…" : "确认导入" }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
