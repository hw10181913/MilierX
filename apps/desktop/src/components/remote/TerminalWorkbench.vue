<script setup lang="ts">
import { ref } from "vue";
import type { RemoteSessionContext } from "@/lib/remote/context";
import type { LibraryKind } from "@/lib/remote/terminalLibrary";
import RemoteWorkspace from "./RemoteWorkspace.vue";
import RemoteAiAssistant from "./RemoteAiAssistant.vue";
import RemoteMcpPanel from "./RemoteMcpPanel.vue";

const props = defineProps<{ active: boolean }>();
const library = defineModel<LibraryKind>("library");
const emit = defineEmits<{ settings: [tab: "ai" | "mcp"] }>();
const workspace = ref<InstanceType<typeof RemoteWorkspace>>();
const context = ref<RemoteSessionContext | null>(null);
const panel = ref<"ai" | "mcp" | null>(null);

function togglePanel(target: "ai" | "mcp") {
  panel.value = panel.value === target ? null : target;
}

defineExpose({
  newHost: () => workspace.value?.newHost(),
  newTerminal: () => workspace.value?.newTerminal(),
  focusSearch: () => workspace.value?.focusSearch(),
  closeActiveSession: () => workspace.value?.closeActiveSession(),
  toggleAi: () => togglePanel("ai"),
});
</script>

<template>
  <section aria-label="终端工作台" class="terminal-workbench flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
    <RemoteWorkspace
      ref="workspace"
      v-model:library="library"
      :active="props.active"
      :ai-open="panel === 'ai'"
      :mcp-open="panel === 'mcp'"
      class="min-h-0 min-w-0 flex-1"
      @context="context = $event"
      @ai="togglePanel('ai')"
      @mcp="togglePanel('mcp')"
    />
    <aside v-if="panel" class="h-full w-[360px] min-w-0 max-w-[45%] shrink-0 overflow-hidden bg-background">
      <RemoteAiAssistant v-if="panel === 'ai'" :context="context" :active="props.active" @close="panel = null" @settings="emit('settings', 'ai')" @mcp="togglePanel('mcp')" />
      <RemoteMcpPanel v-else :context="context" :active="props.active" @close="panel = null" @settings="emit('settings', 'mcp')" />
    </aside>
  </section>
</template>

<style scoped>
.terminal-workbench {
  --twb-green: #087862;
  --twb-blue: #2265b0;
  --twb-amber: #a55a06;
  --twb-purple: #7548bd;
  --twb-solid: #078465;
  --twb-on-solid: white;
  --twb-surface: color-mix(in srgb, var(--background) 96%, #558bc1);
  --twb-muted: color-mix(in srgb, var(--background) 91%, #5183b4);
  --twb-border: color-mix(in srgb, var(--border) 83%, #7f9fba);
}
.terminal-workbench:is(.dark *) {
  --twb-green: #5de3b7;
  --twb-blue: #80bdff;
  --twb-amber: #ffc06c;
  --twb-purple: #bf9aff;
  --twb-solid: #50d4ac;
  --twb-on-solid: #05352e;
  --twb-surface: color-mix(in srgb, var(--background) 92%, #487bab);
  --twb-muted: color-mix(in srgb, var(--background) 82%, #487bab);
}
</style>
