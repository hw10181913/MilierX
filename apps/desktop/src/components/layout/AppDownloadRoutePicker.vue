<script setup lang="ts">
import { computed, ref } from "vue";
import { useEventBus } from "@vueuse/core";
import { useI18n } from "vue-i18n";
import type { UpdateDownloadProgress } from "@/lib/backend/tauri";
import { readAppDownloadMode, saveAppDownloadMode, shouldAccelerateAppDownload, type AppDownloadMode } from "@/lib/updates/appDownloadRoute";

const props = defineProps<{
  idPrefix?: string;
  isDownloadingUpdate?: boolean;
  isInstallingUpdate?: boolean;
  downloadRoute?: UpdateDownloadProgress["route"];
}>();
const { t } = useI18n();
const prefix = computed(() => (props.idPrefix ? props.idPrefix + "-" : ""));
const downloadMode = ref(readAppDownloadMode());
const automaticAcceleration = shouldAccelerateAppDownload("auto");
const routeSaveFailed = ref(false);

// The update center can be opened over a mounted settings page.
const routeChanged = useEventBus<AppDownloadMode>("milierx:app-download-mode");
routeChanged.on((mode) => {
  downloadMode.value = mode;
  routeSaveFailed.value = false;
});

function changeDownloadMode(event: Event) {
  const select = event.target as HTMLSelectElement;
  const mode = select.value;
  if (select.disabled || (mode !== "auto" && mode !== "accelerated" && mode !== "direct")) return;
  if (saveAppDownloadMode(mode)) routeChanged.emit(mode);
  else {
    routeSaveFailed.value = true;
    select.value = downloadMode.value;
  }
}
</script>

<template>
  <div class="space-y-1.5">
    <div class="flex flex-wrap items-center gap-2">
      <label class="text-xs font-medium" :for="prefix + 'app-download-mode'">{{ t("updates.appDownloadRoute") }}</label>
      <select
        :id="prefix + 'app-download-mode'"
        class="h-8 rounded-md border bg-background px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-65"
        :disabled="isDownloadingUpdate || isInstallingUpdate"
        :value="downloadMode"
        :aria-describedby="prefix + 'app-download-route-hint'"
        @change="changeDownloadMode"
      >
        <option value="auto">{{ t(automaticAcceleration ? "updates.routeAutoAccelerated" : "updates.routeAutoDirect") }}</option>
        <option value="accelerated">{{ t("updates.routeAccelerated") }}</option>
        <option value="direct">{{ t("updates.routeDirect") }}</option>
      </select>
      <span v-if="isDownloadingUpdate && downloadRoute" role="status" class="text-xs text-muted-foreground">
        {{ t("updates.activeRoute." + downloadRoute) }}
      </span>
    </div>
    <p :id="prefix + 'app-download-route-hint'" class="text-xs leading-relaxed text-muted-foreground">
      {{ t("updates.routeHint") }}
      <span v-if="isDownloadingUpdate">{{ t("updates.routeSwitchHint") }}</span>
    </p>
    <p v-if="routeSaveFailed" role="alert" class="text-xs text-destructive">{{ t("updates.routeSaveFailed") }}</p>
  </div>
</template>
