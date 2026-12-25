// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import type { MonitorSnapshot } from "@/lib/remote/monitor";
import HostMonitorPane from "./HostMonitorPane.vue";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function sample(i: number): MonitorSnapshot {
  return {
    system: "Linux", timezone: "UTC", uptimeSeconds: 86400 + 2 * i,
    cpu: { cpu: { total: i * 100, idle: i * 75 }, cpu0: { total: i * 100, idle: i * 60 } },
    network: { eth0: { input: i * 2048, output: i * 512 } },
    memory: { total: 4096, used: 2048, reclaimable: 1024, free: 1024 },
    disks: { sda: { input: i * 4096, output: i * 8192 } },
    filesystems: [{ mount: "/", filesystem: "xfs", total: 4096, used: 3072, available: 1024, percent: 75 }],
  };
}

let app: App;
let root: HTMLElement;
const state = reactive({ active: true, enabled: true, sessionId: "first" });
const stop = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  Object.assign(state, { active: true, enabled: true, sessionId: "first" });
  root = document.createElement("div");
  app = createApp(() => h(HostMonitorPane, { ...state, name: "测试节点", host: "host.test", onStop: stop }));
});
afterEach(() => {
  if (root.firstChild) app.unmount();
  vi.useRealTimers();
});
async function flush() {
  await nextTick();
  await vi.advanceTimersByTimeAsync(0);
}

describe("SSH monitor sidebar", () => {
  it("waits for real deltas before charting rates and stops the timer on unmount", async () => {
    let index = 0;
    invoke.mockImplementation(async () => sample(index++));
    app.mount(root);
    await flush();
    expect(root.textContent).toContain("测试节点");
    expect(root.textContent).toContain("1 天 0 小时");
    expect(root.textContent).toContain("50%");
    expect(root.textContent).toContain("xfs");
    expect(root.querySelector("tbody")?.textContent).toBe("上传——下载——");
    await vi.advanceTimersByTimeAsync(4000);
    expect(root.textContent).toContain("25.0%");
    expect(root.textContent).toContain("40.0%");
    expect(root.textContent).toContain("256 B/s");
    expect(root.textContent).toContain("1.0 KiB/s");
    expect(root.textContent).toContain("4.0 KiB/s");
    expect(root.querySelector("tbody")?.textContent).toContain("4.0 KiB");
    for (const line of root.querySelectorAll(".trend path")) expect(line.getAttribute("d")).toContain("L");
    root.querySelector("button")!.click();
    expect(stop).toHaveBeenCalledTimes(1);
    app.unmount();
    await vi.advanceTimersByTimeAsync(6000);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("ignores stale requests across session switches and pauses while hidden", async () => {
    let finish!: (s: MonitorSnapshot) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(sample(1));
    app.mount(root);
    state.sessionId = "second";
    await flush();
    finish({ ...sample(0), system: "stale" });
    await flush();
    expect(invoke).toHaveBeenLastCalledWith("milierx_monitor_sample", { sessionId: "second" });
    expect(root.textContent).not.toContain("stale");
    expect(root.textContent).not.toContain("25.0%");
    state.active = false;
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect(invoke).toHaveBeenCalledTimes(2);
    state.active = true;
    await flush();
    expect(invoke).toHaveBeenCalledTimes(3);
    state.enabled = false;
    await flush();
    expect(root.querySelector("table")).toBeNull();
  });

  it("offers retry after a failed request without polling in a loop", async () => {
    invoke.mockRejectedValueOnce(new Error("暂不可用")).mockResolvedValue(sample(0));
    app.mount(root);
    await vi.advanceTimersByTimeAsync(8000);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("暂不可用");
    root.querySelector("button")!.click();
    await flush();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.textContent).toContain("测试节点");
  });
});
