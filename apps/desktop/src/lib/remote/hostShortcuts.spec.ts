// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { useHostShortcuts } from "./hostShortcuts";
import type { HostProfile } from "./workspace";

const key = "milierx.host-shortcuts.v1";
const first: HostProfile = {
  id: "a", name: "测试主机", host: "demo.example.test", port: 22, group: "开发",
  username: "tester", authMethod: "key", keyPath: "fixture-key",
};
function setup() {
  const hosts = ref([first, { ...first, id: "b" }]);
  const warn = vi.fn();
  return { hosts, warn, ...useHostShortcuts(hosts, hosts, warn) };
}
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 1, 24, 11, 0));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("local host shortcuts", () => {
  it("counts the current and previous nine calendar days and keeps the most recent use", () => {
    const s = setup();
    s.recordUse("a");
    vi.setSystemTime(new Date(2026, 2, 5, 23, 59));
    s.recordUse("a");
    s.recordUse("a");
    s.recordUse("b");
    vi.advanceTimersByTime(100);
    s.recordUse("b");
    expect(s.views.value.frequent.map(h => h.id)).toEqual(["a", "b"]);
    expect(s.views.value.recent.map(h => h.id)).toEqual(["b", "a"]);
    vi.setSystemTime(new Date(2026, 2, 6, 0, 0));
    s.refreshDay();
    expect(s.count("a")).toBe(2);
    expect(s.views.value.frequent.map(h => h.id)).toEqual(["b", "a"]);
    vi.setSystemTime(new Date(2026, 2, 15));
    const restored = setup();
    expect(restored.views.value.frequent).toHaveLength(0);
    expect(restored.views.value.recent).toHaveLength(2);
  });

  it("excludes connection fields and drops removed hosts even if a late event arrives", () => {
    const s = setup();
    s.toggleFavorite("a");
    s.recordUse("a");
    const records = JSON.parse(localStorage.getItem(key)!);
    expect(Object.keys(records[0]).sort()).toEqual(["days", "favorite", "id", "lastUsed"]);
    s.hosts.value = [];
    s.recordUse("a");
    expect(localStorage.getItem(key)).toBe("[]");
    s.hosts.value = [first];
    expect(s.isFavorite("a")).toBe(false);
    expect(s.count("a")).toBe(0);
  });

  it("handles malformed records and storage failure without blocking usage", () => {
    localStorage.setItem(key, JSON.stringify([null, { id: "a", days: [false], lastUsed: -1 }, { id: "bad", favorite: true }]));
    const s = setup();
    expect(s.views.value.recent).toHaveLength(0);
    vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota exceeded"); });
    s.toggleFavorite("a");
    s.recordUse("a");
    expect(s.warn).toHaveBeenCalledTimes(2);
    expect(s.isFavorite("a")).toBe(true);
    expect(s.views.value.recent).toHaveLength(1);
  });
});
