<script setup lang="ts">
import { useWorkbenchLoader } from "./useWorkbenchLoader";
import type { ApiWorkbenchAction } from "./workbenchNavigation";

const props = defineProps<{ active: boolean }>();
const { workbench, failed, load, run } = useWorkbenchLoader<ApiWorkbenchAction>(props, "milierx:api-action", () => import("@/components/apiWorkbench/ApiWorkbench.vue"));
defineExpose({ run });
</script>

<template>
  <section id="api-workbench" v-show="active" aria-label="接口工作台" class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
    <component :is="workbench" v-if="workbench" :active="active" />
    <div v-else-if="failed" role="alert" class="m-auto flex items-center gap-3 text-sm">
      接口工作台加载失败
      <button type="button" class="rounded-md border px-3 py-1 hover:bg-accent" @click="load">重试</button>
    </div>
    <p v-else-if="active" role="status" class="m-auto text-sm text-muted-foreground">正在加载接口工作台…</p>
  </section>
</template>
