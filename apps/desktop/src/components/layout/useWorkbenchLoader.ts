import { nextTick, onBeforeUnmount, ref, shallowRef, watch, type Component } from "vue";

// Toolbars render before lazy workbenches. Queue clicks until the view has
// mounted and discard any pending action as soon as the user leaves the view.
export function useWorkbenchLoader<Action extends string>(props: { active: boolean }, eventName: string, loadComponent: () => Promise<{ default: Component }>) {
  const workbench = shallowRef<Component>();
  const failed = ref(false);
  const pending: Action[] = [];
  let loading = false;

  function run(action: Action) {
    if (!props.active) return;
    if (!workbench.value || loading) {
      pending.push(action);
      void load();
      return;
    }
    window.dispatchEvent(new CustomEvent(eventName, { detail: action }));
  }

  async function load() {
    if (workbench.value || loading) return;
    loading = true;
    failed.value = false;
    try {
      workbench.value = (await loadComponent()).default;
      await nextTick();
    } catch {
      failed.value = true;
      pending.length = 0;
    } finally {
      loading = false;
    }
    pending.splice(0).forEach(run);
  }

  watch(
    () => props.active,
    (active) => {
      if (active) void load();
      else pending.length = 0;
    },
    { immediate: true },
  );
  onBeforeUnmount(() => {
    pending.length = 0;
  });
  return { workbench, failed, load, run };
}
