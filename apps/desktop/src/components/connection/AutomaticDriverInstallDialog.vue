<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2 } from "@lucide/vue";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import * as api from "@/lib/backend/api";
import { uuid } from "@/lib/common/utils";
import { translateBackendError } from "@/i18n/backend-errors";
import { createAutomaticAgentDriverInstaller } from "@/lib/connection/automaticDriverInstall";
import { formatDriverInstallProgressText, isDriverInstallCanceledError, type DriverInstallProgress } from "@/lib/connection/driverInstallProgressUi";
import { notifyComponentUpdatesChanged } from "@/lib/updates/componentUpdateEvents";
import { CONNECTION_ATTEMPT_CANCELLED_MESSAGE } from "@/stores/connectionStore";

const { t } = useI18n();
const open = ref(false);
const label = ref("");
const running = ref(false);
const failure = ref("");
const cancelError = ref("");
const cancelling = ref(false);
const progress = ref<DriverInstallProgress | null>(null);
const active = ref<{ key: string; id: string; cancelled: boolean; cancellable: boolean; started: boolean } | null>(null);
let queue: Promise<unknown> = Promise.resolve();
let disposed = false;

const percent = computed(() => {
  const event = progress.value;
  return event?.total ? Math.min(100, Math.max(0, Math.round(((event.downloaded ?? 0) / event.total) * 100))) : null;
});
const progressText = computed(() => (progress.value ? formatDriverInstallProgressText(progress.value, t) : t("connection.driverInstall.statusPreparing")));

function runInstall<T>(name: string, key: string | null, install: (operationId: string) => Promise<T>, cancellable = false): Promise<T> {
  const result = queue.then(async () => {
    if (disposed) throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    active.value = { key: key ?? "", id: uuid(), cancelled: false, cancellable, started: false };
    const operation = active.value;
    label.value = name;
    failure.value = "";
    cancelError.value = "";
    cancelling.value = false;
    progress.value = null;
    running.value = true;
    open.value = true;
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await api.listenAgentInstallProgress((event) => {
        if (active.value !== operation) return;
        if (event.operation_id && event.operation_id !== operation.id) return;
        // JDBC plugin progress has its own channel and no operation id.
        if (key && !event.operation_id && event.db_type !== key && event.db_type !== "jre") return;
        if (!key && !event.step.startsWith("jdbc-plugin") && event.db_type !== "jdbc") return;
        if (event.step !== "done" && event.step !== "all-done") progress.value = event;
      });
      if (operation.cancelled || disposed) throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      operation.started = true;
      const value = await install(operation.id);
      if (operation.cancelled || disposed) throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      notifyComponentUpdatesChanged();
      open.value = false;
      return value;
    } catch (error) {
      if (operation.cancelled || disposed || isDriverInstallCanceledError(error)) {
        open.value = false;
        throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      }
      failure.value = translateBackendError(t, error);
      throw error;
    } finally {
      unlisten?.();
      if (active.value === operation) {
        active.value = null;
        running.value = false;
      }
    }
  });
  queue = result.catch(() => undefined);
  return result;
}

const installer = createAutomaticAgentDriverInstaller(api, {
  onInstall: (key, name, install, options) => runInstall(name, key, (id) => install(id), options?.cancellable),
});

async function cancel() {
  const operation = active.value;
  if (!operation?.cancellable || cancelling.value) return;
  if (!operation.started) {
    operation.cancelled = true;
    return;
  }
  cancelling.value = true;
  try {
    await api.cancelAgentInstall(operation.key, operation.id);
    operation.cancelled = true;
  } catch (error) {
    if (active.value === operation) cancelError.value = translateBackendError(t, error);
  } finally {
    if (active.value === operation) cancelling.value = false;
  }
}

onUnmounted(() => {
  disposed = true;
  if (active.value?.cancellable) void api.cancelAgentInstall(active.value.key, active.value.id).catch(() => undefined);
});

defineExpose({
  ensure: installer.ensure,
  runJdbc: <T>(name: string, install: () => Promise<T>) => runInstall(name, null, install),
});
</script>

<template>
  <Dialog
    :open="open"
    @update:open="
      (value) => {
        if (!running) open = value;
      }
    "
  >
    <DialogContent class="sm:max-w-[520px]" @interact-outside.prevent @escape-key-down.prevent>
      <DialogHeader>
        <DialogTitle>{{ failure ? t("connection.driverInstall.failedTitle") : t("connection.driverInstall.installingTitle") }}</DialogTitle>
      </DialogHeader>
      <div class="space-y-4" data-automatic-driver-install>
        <div class="rounded-lg border bg-muted/20 p-4">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="truncate text-sm font-medium">{{ label }}</div>
              <div v-if="!failure" class="mt-1 text-xs text-muted-foreground tabular-nums">{{ progressText }}</div>
            </div>
            <Loader2 v-if="running" class="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
          </div>
          <div v-if="!failure" class="mt-4 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" :aria-label="label" :aria-valuenow="percent ?? undefined" :aria-valuemin="0" :aria-valuemax="100">
            <div class="h-full rounded-full bg-primary transition-all" :class="{ 'animate-pulse': percent === null }" :style="{ width: `${percent ?? 35}%` }" />
          </div>
        </div>
        <pre v-if="failure" class="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/30 p-3 text-xs text-destructive">{{ failure }}</pre>
        <p v-if="cancelError" class="text-sm text-destructive">{{ cancelError }}</p>
      </div>
      <DialogFooter>
        <Button v-if="running && active?.cancellable" variant="outline" :disabled="cancelling" @click="cancel">{{ t("common.cancel") }}</Button>
        <Button v-else :disabled="running" @click="open = false">{{ running ? t("connection.driverInstall.installingButton") : t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
