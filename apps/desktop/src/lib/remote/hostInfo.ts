import { useDocumentVisibility } from "@vueuse/core";
import { computed, onScopeDispose, shallowReactive, watch, type ComputedRef, type Ref } from "vue";
import { counterDelta, cpuPercent, type MonitorSnapshot } from "./monitor";
import { remoteInvoke, type HostProfile } from "./workspace";

type Hardware = { system?: string; cores?: number; memoryTotal?: number; diskTotal?: number };
export interface HostInfo extends Hardware {
  state: "loading" | "error" | "live" | "cached";
  cpu?: number;
  memory?: number;
  disk?: number;
  upload?: number;
  download?: number;
  error?: string;
}

const storageKey = "milierx.host-hardware.v1";
const interval = 2000;
const pending = new Map<string, Promise<MonitorSnapshot>>();

// The native monitor accepts one request per SSH session. Share a pending
// sample during the handoff between the session sidebar and the host list.
export function sampleHost(sessionId: string): Promise<MonitorSnapshot> {
  let request = pending.get(sessionId);
  if (!request) {
    request = remoteInvoke<MonitorSnapshot>("monitor_sample", { sessionId }).finally(() => pending.delete(sessionId));
    pending.set(sessionId, request);
  }
  return request;
}

function identity(profile: HostProfile) {
  return JSON.stringify([profile.id, profile.host.trim().toLowerCase(), profile.port, profile.username.trim()]);
}

function hardware(data: Hardware): Hardware {
  const result: Hardware = {};
  if (typeof data.system === "string" && data.system.trim() && data.system.length <= 256 && !/[\p{Cc}\p{Bidi_Control}]/u.test(data.system)) {
    result.system = data.system.trim();
  }
  for (const key of ["cores", "memoryTotal", "diskTotal"] as const) {
    const value = data[key];
    if (value && Number.isSafeInteger(value) && value > 0) result[key] = value;
  }
  return result;
}

function readHardware(keys: Set<string>) {
  const result = new Map<string, Hardware>();
  try {
    const data: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(data)) {
      for (const item of data.slice(0, 1000)) {
        if (!Array.isArray(item) || !keys.has(item[0]) || !item[1]) continue;
        const cached = hardware(item[1]);
        if (Object.keys(cached).length) result.set(item[0], cached);
      }
    }
  } catch { /* Corrupt local state must not prevent connections. */ }
  return result;
}

function diskOf(sample: MonitorSnapshot) {
  // Do not sum mounts: bind mounts and multiple subvolumes can double count.
  let largest: MonitorSnapshot["filesystems"][number] | undefined;
  for (const disk of sample.filesystems) {
    if (!(disk.total > 0)) continue;
    if (disk.mount === "/") return disk;
    if (!largest || disk.total > largest.total) largest = disk;
  }
  return largest;
}

type Session = { id: string; kind: string; status: string };
type Poll = { sessionId: string; timer?: ReturnType<typeof setTimeout> };

export function useHostInfo(
  profiles: Ref<HostProfile[]>,
  sessions: ComputedRef<ReadonlyMap<string, Session>>,
  listActive: ComputedRef<boolean>,
  enabled: Ref<boolean>,
  visibleHosts: Readonly<Ref<readonly HostProfile[]>> = profiles,
) {
  const visibility = useDocumentVisibility();
  const identities = computed(() => new Map(profiles.value.filter(p => (p.protocol ?? "ssh") === "ssh").map(p => [p.id, identity(p)])));
  const known = computed(() => new Set(identities.value.values()));
  const cache = shallowReactive(readHardware(known.value));
  const current = shallowReactive(new Map<string, HostInfo>());
  const polls = new Map<string, Poll>();

  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify([...cache])); }
    catch { /* Hardware remains available for this app session. */ }
  }
  watch(known, keep => {
    const before = cache.size;
    for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key);
    if (cache.size !== before) save();
  }, { flush: "sync" });

  function record(key: string, sample: MonitorSnapshot, disk = diskOf(sample)) {
    const fields = hardware({
      system: sample.system,
      cores: Object.keys(sample.cpu).filter(name => /^cpu\d+$/.test(name)).length,
      memoryTotal: sample.memory.total,
      diskTotal: disk?.total,
    });
    if (JSON.stringify(cache.get(key)) !== JSON.stringify(fields)) {
      cache.set(key, fields);
      save();
    }
    return fields;
  }

  // A profile can be edited while its old SSH tab stays connected. Pin each
  // session to its original endpoint so no late response can populate the edit.
  const connections = computed<Map<string, string>>(previous => {
    const connected = new Map<string, string>();
    for (const [id, session] of sessions.value) {
      if (session.kind !== "ssh" || session.status !== "connected") continue;
      const key = previous?.get(session.id) ?? identities.value.get(id);
      if (key) connected.set(session.id, key);
    }
    return connected;
  });
  function observe(sessionId: string, sample: MonitorSnapshot) {
    const key = connections.value.get(sessionId);
    if (key && known.value.has(key)) record(key, sample);
  }

  const targets = computed(() => {
    const result = new Map<string, string>();
    const connected = connections.value;
    if (!listActive.value || !enabled.value || visibility.value === "hidden") return result;
    const visible = new Set(visibleHosts.value.map(p => identities.value.get(p.id)));
    for (const [id, key] of connected) if (visible.has(key)) result.set(key, id);
    return result;
  });

  function start(key: string, sessionId: string) {
    const poll: Poll = { sessionId };
    polls.set(key, poll);
    current.set(key, { ...cache.get(key), state: "loading" });
    let previous: MonitorSnapshot | undefined;
    async function sample() {
      try {
        const next = await sampleHost(sessionId);
        if (polls.get(key) !== poll) return;
        const disk = diskOf(next);
        const fields = record(key, next, disk);
        const elapsed = previous ? next.uptimeSeconds - previous.uptimeSeconds : 0;
        const before = elapsed > 0 ? previous : undefined;
        const delta = before && counterDelta(next.network, before.network);
        current.set(key, {
          ...fields, state: "live",
          cpu: next.cpu.cpu ? cpuPercent(next.cpu.cpu, before?.cpu.cpu) ?? undefined : undefined,
          memory: fields.memoryTotal ? Math.min(100, 100 * next.memory.used / fields.memoryTotal) : undefined,
          disk: disk ? Math.min(100, disk.percent) : undefined,
          upload: delta ? delta.output / elapsed : undefined,
          download: delta ? delta.input / elapsed : undefined,
        });
        previous = next;
        poll.timer = setTimeout(sample, interval);
      } catch (error) {
        if (polls.get(key) !== poll) return;
        current.set(key, { ...cache.get(key), state: "error", error: error instanceof Error ? error.message : String(error) });
      }
    }
    void sample();
  }
  function stop(key: string) {
    clearTimeout(polls.get(key)?.timer);
    polls.delete(key);
    current.delete(key);
  }
  watch(targets, next => {
    for (const [key, poll] of polls) if (next.get(key) !== poll.sessionId) stop(key);
    for (const [key, id] of next) if (!polls.has(key)) start(key, id);
  }, { immediate: true, flush: "sync" });
  onScopeDispose(() => { for (const key of polls.keys()) stop(key); });

  function info(profile: HostProfile): HostInfo | undefined {
    const key = identities.value.get(profile.id);
    if (!key || key !== identity(profile)) return;
    const saved = cache.get(key);
    return current.get(key) ?? (saved && { ...saved, state: "cached" });
  }
  function retry(profile: HostProfile) {
    const key = identity(profile);
    const id = targets.value.get(key);
    if (id && current.get(key)?.state === "error") start(key, id);
  }
  return { info, observe, retry };
}
