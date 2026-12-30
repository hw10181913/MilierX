<script setup lang="ts">
import { computed } from "vue";
import { Command, Monitor, ScreenShare, SquareTerminal, Terminal } from "@lucide/vue";
import { hostSystem } from "@/lib/remote/hostSystem";
import { hostProtocols, type HostProtocol } from "@/lib/remote/workspace";

const props = withDefaults(defineProps<{ system?: string; protocol?: HostProtocol }>(), { system: "", protocol: "ssh" });
const kind = computed(() => hostSystem(props.system).icon);
const label = computed(() => [props.system.trim(), hostProtocols[props.protocol].label].filter(Boolean).join(" · "));
const fallback = {
  ssh: { icon: SquareTerminal, color: "text-emerald-700 dark:text-emerald-400" },
  telnet: { icon: Terminal, color: "text-amber-700 dark:text-amber-400" },
  rdp: { icon: Monitor, color: "text-blue-600 dark:text-blue-400" },
  vnc: { icon: ScreenShare, color: "text-violet-600 dark:text-violet-400" },
};
</script>

<template>
  <span class="inline-flex size-[25px] shrink-0 items-center justify-center align-middle"
    role="img" :aria-label="label" :title="label" :data-system-icon="kind ?? protocol">
    <component v-if="!kind" :is="fallback[protocol].icon" aria-hidden="true" :class="fallback[protocol].color" :size="21" :stroke-width="1.8" />
    <Command v-else-if="kind === 'macos'" aria-hidden="true" :size="21" />
    <svg v-else viewBox="0 0 32 32" class="size-full" aria-hidden="true">
      <g v-if="kind === 'linux'" fill="#20252b" stroke-linejoin="round">
        <path d="M16 1.4c-4.6 0-6.3 3.5-6.5 7.7-.1 3.6-2.5 5.3-4.3 8.9C1.4 25.4 7.6 30 16 30s14.6-4.6 10.8-12c-1.8-3.6-4.2-5.3-4.3-8.9C22.3 4.9 20.6 1.4 16 1.4Z" stroke="#fff" stroke-opacity=".7" stroke-width=".9" />
        <g fill="#fff">
          <ellipse cx="13.6" cy="9.7" rx="2" ry="2.75" />
          <ellipse cx="18.4" cy="9.7" rx="2" ry="2.75" />
          <path d="M16 12c-4.1 0-7.6 6.1-7.6 11.2 0 3.8 3.9 5.2 7.6 5.2s7.6-1.4 7.6-5.2C23.6 18.1 20.1 12 16 12Z" />
        </g>
        <ellipse cx="14.25" cy="10" rx=".85" ry="1.5" />
        <ellipse cx="17.75" cy="10" rx=".85" ry="1.5" />
        <g fill="#ffb512">
          <path d="M11.8 12.5Q16 9 20.2 12.5Q16 17.9 11.8 12.5Z" />
          <path d="M3 28.7 4 25l3-2.4q2.2-1.2 5.8 5.8c.6 2.1-1.2 2.9-3.1 2.3Z M29 28.7 28 25l-3-2.4q-2.2-1.2-5.8 5.8c-.6 2.1 1.2 2.9 3.1 2.3Z" />
        </g>
      </g>
      <g v-else-if="kind === 'centos'" stroke="white" stroke-width=".7" stroke-linejoin="round">
        <g v-for="(color, i) in ['#efa00a', '#6326a4', '#1c70bb', '#93ba0c']" :key="color" :transform="'rotate(' + (i * 90) + ' 16 16)'">
          <path d="M5.5 5.5h5.6l-5.6 5.6Z" :fill="color" />
          <path d="M16 16 8.3 8.3 16 .6l7.7 7.7Z" :fill="color" />
          <path d="M16 1v15l7.7-7.7L16 1Z" fill="#000" fill-opacity=".14" />
        </g>
        <path d="M5.5 5.5h21v21h-21Z M16 5.5v21 M5.5 16h21" fill="none" stroke-width="1" />
      </g>
      <g v-else-if="kind === 'ubuntu'">
        <circle cx="16" cy="16" r="15.5" fill="#e95420" />
        <circle cx="16" cy="16" r="8" stroke="white" stroke-width="3.2" fill="none" stroke-dasharray="14.8 1.96" transform="rotate(3 16 16)" />
        <circle v-for="angle in [0, 120, 240]" :key="angle" :transform="'rotate(' + angle + ' 16 16)'"
          cx="5.4" cy="16" r="3" fill="white" stroke="#e95420" stroke-width="1.3" />
      </g>
      <path v-else-if="kind === 'debian'" class="fill-rose-700 dark:fill-rose-400"
        d="M21 30C9 28 3 14 9 7c5-6 16-4 16 5 0 7-9 11-12 4-1-4 2-7 5-6-3 0-4 3-3 5 2 4 8 2 7-3-1-6-11-5-11 2 0 11 17 8 17-2C28-1 11-3 5 8 0 19 10 31 21 30Z" />
      <path v-else-if="kind === 'rocky'" fill="#10b981" d="M4.4 24A14 14 0 1 1 29.6 20L20 10.4Zm2.2 2.4L20 15l8.1 8a14 14 0 0 1-21.5 3.4Z" />
      <g v-else-if="kind === 'redhat'" fill="#ed3034" transform="rotate(11 16 16)">
        <path d="m6.5 18 3.7-11c1.1-3.2 3.7-.4 6.9-.4s5.4-1.3 6.3 1.8l2 10c-4.6 2.4-14.8 2-18.9-.4Z" />
        <path d="M5.3 16q-5 6 10.7 6t11-6c6 1.5 6 10-11 10S-1 17.5 5.3 16Z" />
      </g>
      <path v-else-if="kind === 'windows'" fill="#1687ed" d="M3 3h12v12H3Zm14 0h12v12H17ZM3 17h12v12H3Zm14 0h12v12H17Z" />
    </svg>
  </span>
</template>
