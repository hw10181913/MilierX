<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { Cpu, Globe, HardDrive, MemoryStick, Server } from "@lucide/vue";
import { counterDelta, cpuPercent, formatMonitorBytes, type MonitorCounters, type MonitorSnapshot } from "@/lib/remote/monitor";
import { sampleHost } from "@/lib/remote/hostInfo";

const props = defineProps<{ sessionId: string; name: string; host: string; enabled: boolean; active: boolean }>();
const emit = defineEmits<{ stop: []; sample: [value: MonitorSnapshot] }>();
const REFRESH_MS = 2000;
const HISTORY_LENGTH = 30;
const snapshot = shallowRef<MonitorSnapshot>();
const cpu = shallowRef<Record<string, number | null>>({});
const networkRate = shallowRef<MonitorCounters | null>(null);
const diskRate = shallowRef<MonitorCounters | null>(null);
const traffic = shallowRef<MonitorCounters | null>(null);
const history = shallowRef<{ cpu: number | null; network: MonitorCounters | null }[]>([]);
const error = ref("");
const retry = ref(0);
let inFlight: Promise<MonitorSnapshot> | undefined;

const cores = computed(() => Object.entries(cpu.value).filter(([name]) => name !== "cpu").sort(([a], [b]) => Number(a.slice(3)) - Number(b.slice(3))));
const networkPeak = computed(() => Math.max(1, ...history.value.map(({ network }) => Math.max(network?.input ?? 0, network?.output ?? 0))));
const memory = computed(() => snapshot.value?.memory);
const systemDisk = computed(() => snapshot.value?.filesystems.find((disk) => disk.mount === "/"));
const trends = computed(() => {
  // Keep a break in the line when a rate can't be derived, e.g. after resuming.
  function line(values: (number | null | undefined)[], peak: number) {
    let path = "";
    let connected = false;
    values.forEach((value, index) => {
      if (value == null) {
        connected = false;
        return;
      }
      const x = 1 + (HISTORY_LENGTH - values.length + index) * 118 / (HISTORY_LENGTH - 1);
      path += `${connected ? "L" : "M"}${x.toFixed(1)} ${(23 - (value / peak) * 22).toFixed(1)}`;
      if (!connected) path += "h0";
      connected = true;
    });
    return path;
  }
  return {
    cpu: line(history.value.map(item => item.cpu), 100),
    upload: line(history.value.map(item => item.network?.output), networkPeak.value),
    download: line(history.value.map(item => item.network?.input), networkPeak.value),
  };
});
const uptime = computed(() => {
  const minutes = Math.floor((snapshot.value?.uptimeSeconds ?? 0) / 60);
  return minutes >= 1440 ? `${Math.floor(minutes / 1440)} 天 ${Math.floor(minutes / 60) % 24} 小时` :
    minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟` : `${minutes} 分钟`;
});

function formatRate(value: number | undefined) {
  return value === undefined ? "—" : `${formatMonitorBytes(value)}/s`;
}

function applySample(next: MonitorSnapshot, previous?: MonitorSnapshot) {
  const seconds = next.uptimeSeconds - (previous?.uptimeSeconds ?? next.uptimeSeconds);
  const comparable = previous && seconds > 0 ? previous : undefined;
  cpu.value = Object.fromEntries(Object.entries(next.cpu).map(([name, counters]) => [name, cpuPercent(counters, comparable?.cpu[name])]));
  const net = comparable ? counterDelta(next.network, comparable.network) : null;
  const disk = comparable ? counterDelta(next.disks, comparable.disks) : null;
  const rate = (delta: MonitorCounters | null) => delta && { input: delta.input / seconds, output: delta.output / seconds };
  networkRate.value = rate(net);
  diskRate.value = rate(disk);
  if (net) traffic.value = { input: (traffic.value?.input ?? 0) + net.input, output: (traffic.value?.output ?? 0) + net.output };
  history.value = [...history.value.slice(1 - HISTORY_LENGTH), { cpu: cpu.value.cpu ?? null, network: networkRate.value }];
  snapshot.value = next;
}

watch(() => [props.sessionId, props.enabled, props.active, retry.value] as const, ([sessionId, enabled, active], prior, onCleanup) => {
  if (!enabled || prior?.[0] !== sessionId) {
    snapshot.value = undefined;
    cpu.value = {};
    networkRate.value = diskRate.value = null;
    traffic.value = null;
    history.value = [];
    error.value = "";
  }
  if (!enabled || !active) return;

  error.value = "";
  let alive = true;
  let timer: ReturnType<typeof setTimeout>;
  let previous: MonitorSnapshot | undefined;
  onCleanup(() => {
    alive = false;
    clearTimeout(timer);
  });

  async function sample() {
    try {
      if (inFlight) await inFlight.catch(() => {});
      if (!alive) return;
      inFlight = sampleHost(sessionId).finally(() => { inFlight = undefined; });
      const next = await inFlight;
      if (!alive) return;
      applySample(next, previous);
      emit("sample", next);
      previous = next;
      timer = setTimeout(sample, REFRESH_MS);
    } catch (reason) {
      if (alive) error.value = reason instanceof Error ? reason.message : String(reason);
    }
  }
  void sample();
}, { immediate: true });
</script>

<template>
  <aside class="monitor flex h-full min-h-0 min-w-0 flex-col text-xs tabular-nums" aria-label="Linux 系统监控">
    <div class="monitor-grid min-h-0 flex-1 overflow-y-auto p-2">
      <p v-if="!snapshot && !error" role="status" class="col-span-full p-2 text-muted-foreground">正在读取 Linux 系统指标…</p>
      <div v-if="error" class="col-span-full rounded-md border border-destructive/25 bg-destructive/5 p-2">
        <p role="alert" class="break-all text-destructive">{{ error }}</p>
        <p v-if="snapshot" class="mt-1 text-muted-foreground">监控已暂停，以下为上次采样数据。</p>
        <button type="button" class="mt-2 rounded border px-2 py-1 hover:bg-muted" @click="retry++">重试</button>
      </div>
      <template v-if="snapshot && memory">
        <section class="monitor-card">
          <h3><Server /><span class="truncate" :title="name">{{ name }}</span></h3>
          <dl class="system-info grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-md p-2">
            <dt>系统</dt><dd>{{ snapshot.system || "—" }}</dd>
            <dt>地址</dt><dd>{{ host }}</dd>
            <dt>时区</dt><dd>{{ snapshot.timezone || "—" }}</dd>
            <dt>运行时间</dt><dd>{{ uptime }}</dd>
          </dl>
        </section>
        <section class="monitor-card">
          <h3>
            <Cpu />CPU
            <svg class="trend" aria-hidden="true" viewBox="0 0 120 24" preserveAspectRatio="none">
              <path :d="trends.cpu" />
            </svg>
            <span class="min-w-10 text-right">{{ cpu.cpu == null ? "—" : `${cpu.cpu.toFixed(1)}%` }}</span>
          </h3>
          <div v-if="cores.length" class="max-h-32 space-y-1 overflow-y-auto" aria-label="各核心使用率">
            <div v-for="[core, percent] in cores" :key="core" class="flex items-center gap-2">
              <span class="min-w-5 text-muted-foreground">{{ core.slice(3) }}</span>
              <div class="meter core-meter flex-1">
                <span :class="percent != null && percent >= 85 ? 'high' : 'used'" :style="{ width: `${percent ?? 0}%` }" />
              </div>
              <span class="min-w-11 text-right">{{ percent == null ? "—" : `${percent.toFixed(1)}%` }}</span>
            </div>
          </div>
          <p v-else class="text-muted-foreground">未提供各核心数据</p>
        </section>
        <section class="monitor-card">
          <h3><MemoryStick />内存 <span class="capacity">{{ formatMonitorBytes(memory.total) }}</span></h3>
          <div class="mb-2 flex items-center gap-2">
            <div class="meter flex-1">
              <span :class="memory.used / memory.total >= 0.85 ? 'high' : 'used'" :style="{ width: `${100 * memory.used / memory.total}%` }" />
              <span class="bg-muted-foreground/40" :style="{ width: `${100 * memory.reclaimable / memory.total}%` }" />
            </div>
            <span>{{ Math.round(100 * memory.used / memory.total) }}%</span>
          </div>
          <dl class="metrics grid-cols-3">
            <div v-for="[label, amount] in ([['已用', memory.used], ['可回收', memory.reclaimable], ['空闲', memory.free]] as const)" :key="label">
              <dt>{{ label }}</dt><dd>{{ formatMonitorBytes(amount) }}</dd>
            </div>
          </dl>
        </section>
        <section class="monitor-card">
          <h3>
            <Globe />网络
            <svg class="trend" aria-hidden="true" viewBox="0 0 120 24" preserveAspectRatio="none">
              <path :d="trends.upload" />
              <path class="download" :d="trends.download" />
            </svg>
          </h3>
          <table class="monitor-table">
            <thead><tr><th scope="col">方向</th><th scope="col">速度</th><th scope="col" title="监控期间累计流量，不含暂停时段">本次流量</th></tr></thead>
            <tbody>
              <tr><th scope="row"><span class="dot" />上传</th><td>{{ formatRate(networkRate?.output) }}</td><td>{{ formatMonitorBytes(traffic?.output) }}</td></tr>
              <tr><th scope="row"><span class="dot download" />下载</th><td>{{ formatRate(networkRate?.input) }}</td><td>{{ formatMonitorBytes(traffic?.input) }}</td></tr>
            </tbody>
          </table>
        </section>
        <section class="monitor-card">
          <h3><HardDrive />磁盘 <span v-if="systemDisk" class="capacity" title="根目录已用空间 / 总容量">{{ formatMonitorBytes(systemDisk.used) }} / {{ formatMonitorBytes(systemDisk.total) }}</span></h3>
          <dl class="metrics grid-cols-2">
            <div><dt>总读取速度</dt><dd>{{ formatRate(diskRate?.input) }}</dd></div>
            <div><dt>总写入速度</dt><dd>{{ formatRate(diskRate?.output) }}</dd></div>
          </dl>
          <div v-for="disk in snapshot.filesystems" :key="disk.mount" class="mt-2 space-y-1 border-t pt-2">
            <div class="flex items-center gap-2">
              <strong class="truncate" :title="disk.mount">{{ disk.mount }}</strong>
              <span v-if="disk.filesystem" class="truncate text-muted-foreground">{{ disk.filesystem }}</span>
              <span class="ml-auto">{{ disk.percent }}%</span>
            </div>
            <div class="meter"><span :class="disk.percent >= 85 ? 'high' : 'used'" :style="{ width: `${Math.min(100, disk.percent)}%` }" /></div>
            <div class="flex flex-wrap justify-between gap-x-1 text-[11px] text-muted-foreground">
              <span>可用 {{ formatMonitorBytes(disk.available) }}</span>
              <span>容量 {{ formatMonitorBytes(disk.total) }}</span>
            </div>
          </div>
          <p v-if="!snapshot.filesystems.length" class="mt-2 text-muted-foreground">未读到本地文件系统容量。</p>
        </section>
      </template>
      <button type="button" class="col-span-full rounded-md border bg-background px-2 py-1.5 font-medium hover:bg-muted" @click="emit('stop')">停止监控</button>
    </div>
  </aside>
</template>

<style scoped>
@reference "../../styles/globals.css";
.monitor {
  container-type: inline-size;
  --monitor-accent: var(--twb-amber, #b45309);
  --monitor-surface: var(--twb-surface, var(--background));
  --monitor-muted: var(--twb-muted, var(--muted));
  --monitor-border: var(--twb-border, var(--border));
  background: var(--monitor-muted);
}
.monitor-grid { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 0.5rem; }
.monitor-card { padding: 0.625rem; border: 1px solid var(--monitor-border); border-radius: 0.5rem; background: var(--monitor-surface); min-width: 0; }
.monitor-card h3 { display: flex; align-items: center; gap: 0.45rem; margin-bottom: 0.5rem; font-weight: 600; min-height: 1.375rem; }
.monitor-card h3 > svg:first-child {
  @apply size-[1.375rem] shrink-0 rounded-md p-[3px];
  color: var(--monitor-accent);
  background: color-mix(in srgb, var(--monitor-accent) 10%, transparent);
}
.monitor-card dt, .monitor-table thead th { color: var(--muted-foreground); font-weight: 400; }
.monitor-card dd { text-align: right; font-weight: 500; overflow-wrap: anywhere; }
.capacity { margin-left: auto; border-radius: 1rem; background: var(--monitor-muted); padding: 0.125rem 0.45rem; font-size: 0.6875rem; font-weight: 500; text-align: right; }
.metrics { display: grid; gap: 0.25rem; }
.system-info, .metrics > div { background: color-mix(in srgb, var(--monitor-muted) 80%, transparent); }
.metrics > div { padding: 0.35rem; border-radius: 0.375rem; font-size: 0.6875rem; }
.metrics dd { margin-top: 0.125rem; text-align: left; }
.meter { height: 0.4rem; display: flex; overflow: hidden; border-radius: 1rem; background: color-mix(in srgb, var(--monitor-muted) 60%, var(--monitor-border)); }
.meter .used { background: color-mix(in srgb, var(--twb-green, #047857) 86%, var(--monitor-surface)); }
.meter .high { background: var(--monitor-accent); }
.core-meter { height: 0.65rem; mask-image: repeating-linear-gradient(to right, #000 0 3px, transparent 3px 4px); border-radius: 1px; }
.trend { min-width: 0; height: 1.5rem; flex: 1; background: repeating-linear-gradient(to top, var(--monitor-border) 0 1px, transparent 1px 32%); }
.trend path { fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.trend, .dot { color: var(--twb-green, #047857); }
.download { color: var(--twb-blue, #2563eb); }
.dot { display: inline-block; height: 0.375rem; width: 0.375rem; margin-right: 0.35rem; border-radius: 50%; background: currentColor; vertical-align: middle; }
.monitor-table { width: 100%; font-size: 0.6875rem; text-align: right; }
.monitor-table :is(th, td) { padding: 0.25rem 0.125rem; font-weight: 400; }
.monitor-table th:first-child { text-align: left; white-space: nowrap; }
.monitor-table tbody tr { border-top: 1px solid var(--monitor-border); }
@container (max-width: 16rem) {
  .monitor-grid, .monitor-card { padding: 0.375rem; }
  .metrics > div { padding: 0.25rem; }
}
@container (min-width: 35rem) {
  .monitor-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 1rem; gap: 1rem; }
  .monitor-card { padding: 1rem; }
  .monitor-card:last-of-type { grid-column: 1 / -1; }
  .metrics > div, .monitor-table { font-size: 0.75rem; }
}
</style>
