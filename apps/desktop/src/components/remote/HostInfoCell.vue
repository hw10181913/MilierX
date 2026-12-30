<script setup lang="ts">
import { computed } from "vue";
import { ArrowDown, ArrowUp, LoaderCircle, RotateCw } from "@lucide/vue";
import type { HostInfo } from "@/lib/remote/hostInfo";
import { shortSystemName } from "@/lib/remote/hostSystem";
import { formatMonitorBytes } from "@/lib/remote/monitor";

const props = defineProps<{ data?: HostInfo; name: string; ssh: boolean; connected: boolean }>();
defineEmits<{ retry: [] }>();
function size(value?: number) {
  return formatMonitorBytes(value).replace(/\.0 /, " ").replace("iB", "B");
}
function percent(value?: number) {
  return value == null ? "—" : Number(value.toFixed(1)) + "%";
}
const specs = computed(() => {
  const d = props.data;
  if (!d) return [];
  return [d.system && shortSystemName(d.system), d.cores && d.cores + " 核",
    d.memoryTotal && size(d.memoryTotal) + " 内存", d.diskTotal && size(d.diskTotal) + " 磁盘"].filter(Boolean);
});
const metrics = computed(() => {
  const d = props.data;
  return [
    { label: "CPU", capacity: d?.cores && d.cores + " 核", value: d?.cpu },
    { label: "内存", capacity: d?.memoryTotal && size(d.memoryTotal), value: d?.memory },
    { label: "磁盘", capacity: d?.diskTotal && size(d.diskTotal), value: d?.disk },
  ];
});
</script>

<template>
  <div class="host-info" :data-info-state="data?.state ?? 'empty'">
    <div v-if="data?.state === 'live'" class="telemetry" :title="specs.join(' · ')">
      <span v-for="metric of metrics" :key="metric.label" class="metric" :title="[metric.label, metric.capacity, percent(metric.value)].filter(Boolean).join(' · ')">
        <span>{{ metric.label }}<span v-if="metric.capacity" class="capacity"> ({{ metric.capacity }})</span></span>
        <b :class="{ hot: (metric.value ?? 0) >= 85 }" :style="{ '--usage': (metric.value ?? 0) + '%' }">{{ percent(metric.value) }}</b>
      </span>
      <span class="speeds">
        <span title="上传"><ArrowUp />{{ data.upload == null ? '—' : size(data.upload) + '/s' }}</span>
        <span title="下载"><ArrowDown />{{ data.download == null ? '—' : size(data.download) + '/s' }}</span>
      </span>
    </div>
    <button v-else-if="data?.state === 'error'" type="button" class="inline-flex items-center gap-1 text-destructive hover:underline"
      :title="data.error" :aria-label="'重试监控 ' + name" @click="$emit('retry')"><RotateCw class="size-3" />监控失败，重试</button>
    <span v-else-if="data?.state === 'loading'" class="inline-flex items-center gap-1.5">
      <LoaderCircle class="size-3.5 animate-spin text-[var(--twb-green)] motion-reduce:animate-none" />正在连接监控…
    </span>
    <div v-else-if="specs.length" class="specs" :title="'上次采集 · ' + specs.join(' · ')">
      <span v-for="(spec, index) in specs" :key="index">{{ spec }}</span>
    </div>
    <span v-else :title="ssh ? '连接 Linux SSH 后开启信息开关，可查看系统用量' : '仅支持 Linux SSH 会话'">{{ ssh && connected ? "监控未开启" : "—" }}</span>
  </div>
</template>

<style scoped>
.host-info {
  container-type: inline-size;
  color: var(--muted-foreground);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.specs, .speeds, .speeds span, .metric { display: flex; align-items: center; }
.specs { flex-wrap: wrap; gap: 4px; }
.specs span {
  background: var(--twb-surface);
  border: 1px solid var(--twb-border);
  color: var(--foreground);
  border-radius: 5px;
  padding: 1px 5px;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.specs span:first-child { color: var(--twb-blue); }
.telemetry {
  display: grid;
  grid-template-columns: .9fr 1.1fr;
  gap: 3px 10px;
  line-height: 17px;
}
.metric { justify-content: space-between; gap: 3px; }
.metric b {
  --tone: var(--twb-green);
  color: var(--foreground);
  background: linear-gradient(90deg, color-mix(in srgb, var(--tone) 21%, transparent) var(--usage), transparent var(--usage)), var(--twb-muted);
  font-weight: 500;
  min-width: 46px;
  text-align: right;
  padding-inline: 4px;
  border-radius: 4px;
}
.metric:nth-child(2) b { --tone: var(--twb-blue); }
.metric:nth-child(3) b { --tone: var(--twb-amber); }
.metric b.hot { --tone: var(--destructive); color: var(--destructive); }
.speeds { grid-area: 1/2; gap: 4px; justify-content: space-between; flex-wrap: wrap; color: var(--twb-blue); }
.speeds span:last-child { color: var(--twb-green); }
.speeds svg { width: 12px; height: 12px; stroke-width: 2.5; }
@container (max-width: 272px) { .capacity { display: none; } }
@container (max-width: 195px) {
  .telemetry { grid-template-columns: 1fr; gap: 2px; }
  .speeds { grid-area: auto; }
}
</style>
