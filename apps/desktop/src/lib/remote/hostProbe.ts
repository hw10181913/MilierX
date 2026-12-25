import { computed, reactive, ref, shallowReactive, watch, type Ref } from "vue";
import { remoteInvoke, type HostProfile } from "./workspace";

type ProbeResult =
  | { status: "reachable"; ms: number }
  | { status: "timeout" | "refused" }
  | { status: "unreachable" | "invalid"; detail: string };
type ProbeState = ProbeResult | { status: "testing" | "failed" };

const parallelLimit = 6;
type ProbeMode = "tcp" | "icmp";
const modeKey = "milierx.host-probe-mode.v1";
const probeKey = (profile: HostProfile) => JSON.stringify([profile.host, profile.port]);

export function useHostProbe(profiles: Ref<HostProfile[]>, supportsIcmp: boolean) {
  const entries = shallowReactive(new Map<string, { endpoint: string; state: ProbeState }>());
  const running = ref(0);
  const batch = ref<{ done: number; total: number; stopping: boolean }>();
  const current = new Map<string, string>();
  const selectedMode = ref<ProbeMode>("tcp");
  try {
    if (supportsIcmp && localStorage.getItem(modeKey) === "icmp") selectedMode.value = "icmp";
  } catch { /* Storage can be unavailable in a restricted webview. */ }
  const mode = computed({
    get: () => selectedMode.value,
    set(value: ProbeMode) {
      if (batch.value || running.value || value === selectedMode.value || !supportsIcmp) return;
      selectedMode.value = value;
      entries.clear();
      try { localStorage.setItem(modeKey, value); } catch { /* Keep the in-memory preference. */ }
    },
  });

  watch(profiles, (profiles) => {
    current.clear();
    for (const profile of profiles) current.set(profile.id, probeKey(profile));
    for (const [id, entry] of entries) if (current.get(id) !== entry.endpoint) entries.delete(id);
  }, { immediate: true, flush: "sync" });

  function state(profile: HostProfile) {
    return entries.get(profile.id)?.state;
  }

  async function probe(profile: HostProfile) {
    const endpoint = probeKey(profile);
    if (current.get(profile.id) !== endpoint || state(profile)?.status === "testing") return;
    const entry = { endpoint, state: { status: "testing" } as const };
    entries.set(profile.id, entry);
    running.value++;
    let result: ProbeState;
    try {
      result = await remoteInvoke<ProbeResult>("host_probe", { host: profile.host, port: profile.port, mode: mode.value });
    } catch {
      result = { status: "failed" };
    } finally {
      running.value--;
    }
    if (entries.get(profile.id) === entry) entries.set(profile.id, { endpoint, state: result });
  }

  async function testOne(profile: HostProfile) {
    if (!batch.value && running.value < parallelLimit) await probe(profile);
  }

  async function testBatch(selected: readonly HostProfile[]) {
    if (batch.value || running.value || !selected.length) return;
    const hosts = [...selected];
    const progress = reactive({ done: 0, total: hosts.length, stopping: false });
    batch.value = progress;
    let next = 0;
    async function run() {
      while (!progress.stopping && next < hosts.length) {
        await probe(hosts[next++]!);
        progress.done++;
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(parallelLimit, hosts.length) }, () => run()));
      return progress.done;
    } finally {
      batch.value = undefined;
    }
  }

  function stopBatch() {
    if (batch.value) batch.value.stopping = true;
  }

  return { mode, state, running, batch, testOne, testBatch, stopBatch, parallelLimit };
}

const probeLabels = { testing: "测试中…", timeout: "超时", refused: "端口拒绝", unreachable: "不可达", invalid: "地址无效", failed: "测试失败" };

export function hostProbeLabel(state: ProbeState | undefined): string {
  if (!state) return "未测试";
  if (state.status === "reachable") return state.ms < 1 ? "<1 ms" : `${state.ms} ms`;
  return probeLabels[state.status];
}
