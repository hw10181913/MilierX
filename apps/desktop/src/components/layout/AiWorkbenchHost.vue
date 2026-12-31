<script setup lang="ts">
import { useAiSpace } from "@/lib/aiWorkbench/space";
import { useWorkbenchLoader } from "./useWorkbenchLoader";
import type { AiWorkbenchAction } from "./workbenchNavigation";

const props = defineProps<{ active: boolean }>();
// Mount the lightweight sync coordinator at startup, without eagerly loading the chat UI.
const space = useAiSpace();
const { workbench, failed, load, run } = useWorkbenchLoader<AiWorkbenchAction>(props, "milierx:ai-action", () => import("@/components/aiWorkbench/AiWorkbench.vue"));
defineExpose({ run });
</script>

<template>
  <section id="ai-workbench" v-show="active" :inert="!active" aria-label="AI 工作台" class="relative flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden bg-background">
    <component :is="workbench" v-if="workbench" :space="space" :active="active" :key="space.workspace" />
    <div v-else-if="failed" role="alert" class="m-auto flex items-center gap-3 text-sm">
      AI 工作台加载失败
      <button type="button" class="rounded-md border px-3 py-1 hover:bg-accent" @click="load">重试</button>
    </div>
    <p v-else-if="active" role="status" class="m-auto text-sm text-muted-foreground">正在加载 AI 工作台…</p>
  </section>
</template>
