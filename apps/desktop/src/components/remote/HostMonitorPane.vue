<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { Activity, Cpu, HardDrive, Network, Server } from "@lucide/vue";
import { counterDelta, cpuPercent, formatMonitorBytes, type MonitorCounters, type MonitorSnapshot } from "@/lib/remote/monitor";
import { remoteInvoke } from "@/lib/remote/workspace";

const props = defineProps<{ sessionId: string; name: string; host: string; enabled: boolean; active: boolean }>();
const emit = defineEmits<{ stop: [] }>();
const REFRESH_MS = 2000;
const HISTORY_LENGTH = 30;
const snapshot = shallowRef<MonitorSnapshot>();
const cpu = shallowRef<Record<string, number | null>>({});
const networkRate = shallowRef<MonitorCounters | null>(null);
const diskRate = shallowRef<MonitorCounters | null>(null);
const traffic = shallowRef<MonitorCounters>({ input: 0, output: 0 });
const history = shallowRef<{ cpu: number | null; network: MonitorCounters | null }[]>([]);
const error = ref("");
const retry = ref(0);
let inFlight: Promise<MonitorSnapshot> | undefined;

const cores = computed(() => Object.entries(cpu.value).filter(([name]) => name !== "cpu").sort(([a], [b]) => Number(a.slice(3)) - Number(b.slice(3))));
const networkPeak = computed(() => Math.max(1, ...history.value.map(({ network }) => Math.max(network?.input ?? 0, network?.output ?? 0))));
const memory = computed(() => snapshot.value?.memory);
const systemDisk = computed(() => snapshot.value?.filesystems.find((disk) => disk.mount === "/"));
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
  if (net) traffic.value = { input: traffic.value.input + net.input, output: traffic.value.output + net.output };
  history.value = [...history.value.slice(1 - HISTORY_LENGTH), { cpu: cpu.value.cpu ?? null, network: networkRate.value }];
  snapshot.value = next;
}

watch(() => [props.enabled, props.active, retry.value] as const, ([enabled, active], _, onCleanup) => {
  if (!enabled) {
    snapshot.value = undefined;
    cpu.value = {};
    networkRate.value = diskRate.value = null;
    traffic.value = { input: 0, output: 0 };
    history.value = [];
    error.value = "";
    return;
  }
  if (!active) return;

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
      inFlight = remoteInvoke<MonitorSnapshot>("monitor_sample", { sessionId: props.sessionId }).finally(() => { inFlight = undefined; });
      const next = await inFlight;
      if (!alive) return;
      applySample(next, previous);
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
  <aside class="flex min-h-0 flex-col border-l bg-background text-xs" aria-label="Linux 系统监控">
    <header class="flex shrink-0 items-center gap-2 border-b px-3 py-2.5">
      <Activity class="size-4 text-emerald-600 dark:text-emerald-400" />
      <h2 class="truncate text-sm font-semibold" :title="name">{{ name }}</h2>
      <span class="ml-auto shrink-0 text-muted-foreground">系统监控</span>
    </header>
    <div class="min-h-0 flex-1 space-y-2 overflow-auto p-2">
      <p v-if="!snapshot && !error" role="status" class="p-2 text-muted-foreground">正在读取 Linux 系统指标…</p>
      <div v-if="error" class="rounded-md border border-destructive/25 bg-destructive/5 p-2">
        <p role="alert" class="break-words text-destructive">{{ error }}</p>
        <button type="button" class="mt-2 rounded border px-2 py-1 hover:bg-muted" @click="retry++">重试</button>
      </div>
      <template v-if="snapshot && memory">
        <section class="monitor-card">
          <h3><Server />系统</h3>
          <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
            <dt>系统</dt><dd>{{ snapshot.system }}</dd>
            <dt>地址</dt><dd>{{ host }}</dd>
            <dt>时区</dt><dd>{{ snapshot.timezone || "—" }}</dd>
            <dt>运行时间</dt><dd>{{ uptime }}</dd>
          </dl>
        </section>
        <section class="monitor-card">
          <h3><Cpu />CPU <span class="ml-auto tabular-nums">{{ cpu.cpu == null ? "—" : `${cpu.cpu.toFixed(1)}%` }}</span></h3>
          <div class="trend" aria-hidden="true">
            <span v-for="(point, index) in history" :key="index" class="trend-column"><span v-if="point.cpu != null" class="bg-emerald-500" :style="{ height: `${Math.max(2, point.cpu)}%` }" /></span>
          </div>
          <div class="mt-2 max-h-36 space-y-1 overflow-auto">
            <div v-for="[name, percent] in cores" :key="name" class="flex items-center gap-2 tabular-nums">
              <span class="min-w-5 text-muted-foreground">{{ name.slice(3) }}</span>
              <div class="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"><div class="h-full bg-emerald-500" :style="{ width: `${percent ?? 0}%` }" /></div>
              <span class="min-w-11 text-right">{{ percent == null ? "—" : `${percent.toFixed(1)}%` }}</span>
            </div>
          </div>
        </section>
        <section class="monitor-card">
          <h3><Activity />内存 <span class="ml-auto tabular-nums">{{ formatMonitorBytes(memory.total) }}</span></h3>
          <div class="mb-2 flex items-center gap-2">
            <div class="flex h-2 flex-1 overflow-hidden rounded-full bg-muted">
              <span class="bg-emerald-500" :style="{ width: `${100 * memory.used / memory.total}%` }" />
              <span class="bg-muted-foreground/45" :style="{ width: `${100 * memory.reclaimable / memory.total}%` }" />
            </div>
            <span class="tabular-nums">{{ Math.round(100 * memory.used / memory.total) }}%</span>
          </div>
          <dl class="grid grid-cols-3 gap-1.5">
            <div v-for="[label, amount] in ([['已用', memory.used], ['可回收', memory.reclaimable], ['空闲', memory.free]] as const)" :key="label" class="rounded bg-muted/60 px-1.5 py-1">
              <dt>{{ label }}</dt><dd class="mt-0.5 !text-left">{{ formatMonitorBytes(amount) }}</dd>
            </div>
          </dl>
        </section>
        <section class="monitor-card">
          <h3><Network />网络</h3>
          <div class="trend" aria-hidden="true">
            <span v-for="(point, index) in history" :key="index" class="trend-column">
              <span v-if="point.network" class="bg-emerald-500" :style="{ height: `${Math.max(2, 100 * point.network.output / networkPeak)}%` }" />
              <span v-if="point.network" class="bg-sky-500" :style="{ height: `${Math.max(2, 100 * point.network.input / networkPeak)}%` }" />
            </span>
          </div>
          <table class="monitor-table mt-1">
            <thead><tr><th scope="col">方向</th><th scope="col">速度</th><th scope="col">本次流量</th></tr></thead>
            <tbody>
              <tr><td><span class="text-emerald-600 dark:text-emerald-400">●</span> 上传</td><td>{{ formatRate(networkRate?.output) }}</td><td>{{ formatMonitorBytes(traffic.output) }}</td></tr>
              <tr><td><span class="text-sky-600 dark:text-sky-400">●</span> 下载</td><td>{{ formatRate(networkRate?.input) }}</td><td>{{ formatMonitorBytes(traffic.input) }}</td></tr>
            </tbody>
          </table>
        </section>
        <section class="monitor-card">
          <h3><HardDrive />磁盘 <span v-if="systemDisk" class="ml-auto tabular-nums">/ {{ formatMonitorBytes(systemDisk.used) }} / {{ formatMonitorBytes(systemDisk.total) }}</span></h3>
          <dl class="mb-2 grid grid-cols-2 gap-1.5">
            <div class="rounded bg-muted/60 px-1.5 py-1"><dt>总读取速度</dt><dd class="mt-0.5 !text-left">{{ formatRate(diskRate?.input) }}</dd></div>
            <div class="rounded bg-muted/60 px-1.5 py-1"><dt>总写入速度</dt><dd class="mt-0.5 !text-left">{{ formatRate(diskRate?.output) }}</dd></div>
          </dl>
          <div v-if="snapshot.filesystems.length" class="overflow-x-auto">
            <table class="monitor-table">
              <thead><tr><th scope="col">挂载点</th><th scope="col">容量</th><th scope="col">可用</th><th scope="col">已用</th></tr></thead>
              <tbody>
                <tr v-for="disk in snapshot.filesystems" :key="disk.mount">
                  <td class="max-w-24 break-all">{{ disk.mount }}<span v-if="disk.filesystem" class="block text-[10px] text-muted-foreground">{{ disk.filesystem }}</span></td>
                  <td>{{ formatMonitorBytes(disk.total) }}</td><td>{{ formatMonitorBytes(disk.available) }}</td><td>{{ disk.percent }}%</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="text-muted-foreground">未读到本地文件系统容量。</p>
        </section>
      </template>
    </div>
    <footer class="border-t p-2">
      <button type="button" class="w-full rounded-md border px-2 py-1.5 font-medium hover:bg-muted" @click="emit('stop')">停止监控</button>
    </footer>
  </aside>
</template>

<style scoped>
.monitor-card { padding: 0.625rem; border: 1px solid var(--border); border-radius: 0.5rem; }
.monitor-card h3 { display: flex; align-items: center; gap: 0.375rem; margin-bottom: 0.5rem; font-weight: 600; }
.monitor-card h3 svg { width: 0.875rem; height: 0.875rem; color: var(--color-emerald-500); }
.monitor-card dt, .monitor-table th { color: var(--muted-foreground); font-weight: 400; }
.monitor-card dd { text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.trend { display: flex; align-items: stretch; justify-content: end; height: 1.75rem; gap: 2px; border-bottom: 1px solid var(--border); }
.trend-column { display: flex; align-items: end; width: calc((100% - 58px) / 30); }
.trend-column > span { flex: 1; }
.monitor-table { width: 100%; font-variant-numeric: tabular-nums; text-align: right; }
.monitor-table :is(th, td) { padding: 0.25rem 0.2rem; }
.monitor-table :is(th, td):first-child { text-align: left; }
.monitor-table td:not(:first-child) { white-space: nowrap; }
.monitor-table tbody tr { border-top: 1px solid var(--border); }
</style>
