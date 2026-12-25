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
  <section aria-label="终端工作台" class="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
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
