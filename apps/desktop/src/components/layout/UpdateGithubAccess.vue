<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { clearChangelogCache } from "@/lib/app/changelog";
import { clearUpdateGithubToken, saveUpdateGithubToken, updateGithubAccessConfigured } from "@/lib/backend/tauri";

const emit = defineEmits<{ changed: [] }>();
const { locale } = useI18n();
const configured = ref(false);
const editing = ref(false);
const busy = ref(true);
const token = ref("");
const error = ref("");
const label = (zh: string, en: string) => locale.value.startsWith("zh") ? zh : en;

onMounted(async () => {
  try {
    configured.value = await updateGithubAccessConfigured();
  } catch (cause) {
    error.value = String(cause);
  } finally {
    busy.value = false;
  }
});

function closeEditor() {
  token.value = "";
  editing.value = false;
}

async function save() {
  if (!token.value.trim() || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await saveUpdateGithubToken(token.value);
    configured.value = true;
    closeEditor();
    clearChangelogCache();
    emit("changed");
  } catch (cause) {
    error.value = String(cause);
  } finally {
    token.value = "";
    busy.value = false;
  }
}

async function remove() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await clearUpdateGithubToken();
    configured.value = false;
    closeEditor();
    clearChangelogCache();
    emit("changed");
  } catch (cause) {
    error.value = String(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="space-y-2 rounded-md border p-3" data-update-github-access>
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-sm">{{ label("GitHub 更新授权", "GitHub update access") }}</span>
      <div class="flex gap-2">
        <Button v-if="configured && !editing" type="button" variant="ghost" size="sm" :disabled="busy" @click="remove">{{ label("移除授权", "Remove access") }}</Button>
        <Button v-if="!editing" type="button" variant="outline" size="sm" :disabled="busy" @click="editing = true">{{ configured ? label("更换令牌", "Replace token") : label("配置授权", "Configure access") }}</Button>
      </div>
    </div>
    <form v-if="editing" class="space-y-2" @submit.prevent="save">
      <p class="text-xs text-muted-foreground">{{ label("使用仅限 MilierX 仓库、具有 Contents 读取权限的 GitHub 令牌。", "Use a fine-grained GitHub token with read-only Contents access to the MilierX repository.") }}</p>
      <a class="text-xs text-primary underline" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">{{ label("在 GitHub 创建令牌", "Create a token on GitHub") }}</a>
      <Input v-model="token" type="password" autocomplete="off" spellcheck="false" :aria-label="label('GitHub 访问令牌', 'GitHub access token')" :disabled="busy" />
      <div class="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" :disabled="busy" @click="closeEditor">{{ label("取消", "Cancel") }}</Button>
        <Button type="submit" size="sm" :disabled="busy || !token.trim()">{{ label("保存并检查", "Save and check") }}</Button>
      </div>
    </form>
    <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
  </div>
</template>
