// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, effectScope, ref, type EffectScope } from "vue";
import { sampleHost, useHostInfo } from "./hostInfo";
import type { MonitorSnapshot } from "./monitor";
import type { HostProfile } from "./workspace";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const profile: HostProfile = {
  id: "sample", name: "test", group: "demo", host: "sample.example.test", port: 22,
  username: "tester", authMethod: "key", keyPath: "private-path", note: "private-note",
};
const session = { id: "test-session", kind: "ssh", status: "connected" };
const storageKey = "milierx.host-hardware.v1";

function sample(i = 1): MonitorSnapshot {
  const cpu = { total: i * 50, idle: i * 20 };
  return {
    system: "Ubuntu 24.04", timezone: "UTC", uptimeSeconds: 7200 + 2 * i,
    cpu: { cpu: { total: i * 100, idle: i * 25 }, cpu0: cpu, cpu1: cpu },
    memory: { used: 1024, total: 4096, reclaimable: 1024, free: 2048 },
    network: { eth0: { input: i * 8192, output: i * 512 } }, disks: {},
    filesystems: [
      { mount: "/data", filesystem: "xfs", total: 16384, used: 8192, available: 8192, percent: 50 },
      { mount: "/", filesystem: "ext4", total: 8192, used: 1024, available: 7168, percent: 13 },
    ],
  };
}

let scope: EffectScope;
function setup(online = true) {
  const profiles = ref<HostProfile[]>([{ ...profile }]);
  const sessions = ref(new Map([[profile.id, { ...session }]]));
  const visible = ref(true);
  const list = ref(true);
  const enabled = ref(online);
  const view = computed(() => visible.value ? profiles.value : []);
  const result = scope.run(() => useHostInfo(profiles, computed(() => sessions.value), computed(() => list.value), enabled, view))!;
  return { ...result, profiles, sessions, visible, list, enabled, first: () => result.info(profiles.value[0]) };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  invoke.mockReset();
  let i = 0;
  invoke.mockImplementation(async () => sample(++i));
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("host list hardware and real-time information", () => {
  it("reads only connected SSH sessions on the visible list with monitoring enabled", async () => {
    const host = setup(false);
    host.sessions.value.clear();
    host.enabled.value = true;
    host.sessions.value.set(profile.id, { ...session, status: "connecting" });
    for (const kind of ["telnet", "local", "vnc", "rdp"]) host.sessions.value.set(profile.id, { ...session, kind });
    host.visible.value = false;
    host.sessions.value.set(profile.id, session);
    await vi.advanceTimersByTimeAsync(12000);
    expect(invoke).not.toHaveBeenCalled();
    host.visible.value = true;
    expect(host.first()?.state).toBe("loading");
    await flush();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("milierx_monitor_sample", { sessionId: session.id });
    host.list.value = false;
    await vi.advanceTimersByTimeAsync(10000);
    expect(invoke).toHaveBeenCalledOnce();
    expect(host.first()?.state).toBe("cached");
  });

  it("calculates CPU and speed only from consecutive samples and prefers the root partition", async () => {
    const host = setup();
    await flush();
    expect(host.first()).toMatchObject({ state: "live", system: "Ubuntu 24.04", cores: 2, memoryTotal: 4096, diskTotal: 8192, memory: 25, disk: 13 });
    expect(host.first()?.cpu).toBeUndefined();
    expect(host.first()?.download).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.first()).toMatchObject({ cpu: 75, upload: 256, download: 4096 });
    host.enabled.value = false;
    expect(host.first()).toEqual({ state: "cached", system: "Ubuntu 24.04", cores: 2, memoryTotal: 4096, diskTotal: 8192 });
    host.enabled.value = true;
    await flush();
    expect(host.first()?.upload).toBeUndefined();
    invoke.mockResolvedValueOnce(sample(0));
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.first()?.download).toBeUndefined();
    expect(host.first()?.cpu).toBeUndefined();
    scope.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("drops inactive results on switching sessions without leaking stale hardware into the cache", async () => {
    let complete!: (value: MonitorSnapshot) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const host = setup();
    await vi.advanceTimersByTimeAsync(6000);
    expect(invoke).toHaveBeenCalledOnce();
    host.sessions.value.set(profile.id, { ...session, id: "new-session" });
    await flush();
    complete({ ...sample(), system: "old-system" });
    await flush();
    expect(host.first()?.system).toBe("Ubuntu 24.04");
    expect(localStorage.getItem(storageKey)).not.toContain("old-system");
    host.sessions.value.clear();
    await vi.advanceTimersByTimeAsync(8000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("shares a pending request between the list and the sidebar", async () => {
    const first = sampleHost(session.id);
    const host = setup();
    expect(invoke).toHaveBeenCalledOnce();
    await first;
    await flush();
    expect(host.first()?.state).toBe("live");
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("does not bind an outstanding request or a sidebar result to a changed endpoint", async () => {
    let finish!: (value: MonitorSnapshot) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const host = setup();
    host.profiles.value = [{ ...profile, host: "new.example.test" }];
    finish(sample());
    await flush();
    host.observe(session.id, sample());
    expect(host.first()).toBeUndefined();
    expect(invoke).toHaveBeenCalledOnce();
    host.sessions.value.set(profile.id, { ...session, id: "replacement" });
    await flush();
    expect(host.first()?.state).toBe("live");
  });

  it("pauses on window visibility changes and restarts without hidden-period rates", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const host = setup();
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.first()?.cpu).toBe(75);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(8000);
    expect(host.first()?.state).toBe("cached");
    expect(invoke).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(host.first()?.cpu).toBeUndefined();
  });

  it("stops after a permission refusal until the user retries", async () => {
    invoke.mockRejectedValueOnce("权限不足");
    const host = setup();
    await vi.advanceTimersByTimeAsync(30000);
    expect(invoke).toHaveBeenCalledOnce();
    expect(host.first()).toEqual({ state: "error", error: "权限不足" });
    host.retry(profile);
    host.retry(profile);
    await flush();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(host.first()?.state).toBe("live");
  });

  it("caches only static data from a matching sidebar and falls back to a single filesystem", () => {
    const host = setup(false);
    host.observe("other-session", sample());
    expect(host.first()).toBeUndefined();
    const next = sample();
    next.filesystems.pop();
    host.observe(session.id, next);
    expect(host.first()?.diskTotal).toBe(16384);
    const cache = localStorage.getItem(storageKey)!;
    expect(cache).not.toMatch(/private-|command|used|cpu0|network|uptime|test-session|password|timezone/);
    expect(setup(false).first()).toEqual(host.first());
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([{ port: 2222 }, { host: "new.example.test" }, { username: "new" }, { protocol: "rdp" as const }])("invalidates cached details on an identity change: %o", change => {
    const host = setup(false);
    host.observe(session.id, sample());
    host.profiles.value = [{ ...profile, ...change }];
    expect(host.first()).toBeUndefined();
    expect(localStorage.getItem(storageKey)).toBe("[]");
  });

  it("keeps a renamed profile's hardware and removes it on deletion", () => {
    const host = setup(false);
    host.observe(session.id, sample());
    host.profiles.value = [{ ...profile, name: "renamed" }];
    expect(host.first()?.system).toBe("Ubuntu 24.04");
    host.profiles.value = [];
    expect(host.info(profile)).toBeUndefined();
    expect(localStorage.getItem(storageKey)).toBe("[]");
  });

  it("tolerates bad data and blocked local storage", async () => {
    localStorage.setItem(storageKey, "{");
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw Error("storage unavailable"); });
    const host = setup();
    await flush();
    expect(host.first()?.state).toBe("live");
    host.enabled.value = false;
    expect(host.first()?.system).toBe("Ubuntu 24.04");
  });
});
