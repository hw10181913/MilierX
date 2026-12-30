import { computed, ref, watch, type Ref } from "vue";
import { createSharedComposable } from "@vueuse/core";
import type { HostProfile } from "./workspace";

const key = "milierx.host-table.v1";
export const hostColumns = { system: "系统", latency: "延迟", info: "信息", note: "备注" };
export const columns = { ...hostColumns, compact: "紧凑行高" };
const defaults = { system: true, latency: true, info: true, note: true, compact: false, monitoring: false };

function settings() {
  const local = { ...defaults };
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "{}");
    for (const field of Object.keys(defaults) as (keyof typeof defaults)[]) {
      if (typeof data?.[field] === "boolean") local[field] = data[field];
    }
  } catch { /* Keep defaults if storage is unavailable. */ }
  return local;
}

// The preferences and the running workspace share layout only. Row selection
// and the set of connected sessions always belong to the workspace.
export const useHostTableLayout = createSharedComposable(() => {
  const layout = ref(settings());
  const storageError = ref(false);
  watch(layout, next => {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      storageError.value = false;
    } catch {
      storageError.value = true;
    }
  }, { deep: true, flush: "sync" });
  function resetLayout() {
    layout.value = { ...defaults };
  }
  return { layout, resetLayout, storageError };
});

export function useHostTable(visible: Readonly<Ref<HostProfile[]>>) {
  const { layout, resetLayout } = useHostTableLayout();
  const selected = ref(new Set<string>());
  const selection = computed(() => visible.value.filter(profile => selected.value.has(profile.id)));
  const allSelected = computed(() => visible.value.length > 0 && selection.value.length === visible.value.length);
  function selectAll(checked: boolean) {
    selected.value = new Set(checked ? visible.value.map(profile => profile.id) : []);
  }
  watch(visible, () => {
    if (selection.value.length !== selected.value.size) selected.value = new Set(selection.value.map(profile => profile.id));
  });
  return { layout, resetLayout, selected, selection, allSelected, selectAll };
}
