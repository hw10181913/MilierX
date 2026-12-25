import { computed, ref, shallowReactive, watch, type Ref } from "vue";
import type { HostProfile } from "./workspace";

const storageKey = "milierx.host-shortcuts.v1";
export type HostView = "all" | "favorites" | "recent" | "frequent";
type Usage = { favorite: boolean; lastUsed: number; days: [number, number][] };

// Use local calendar days so a daylight-saving change doesn't shift the cutoff.
function dayNumber(now: number) {
  const date = new Date(now);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function readUsage(validIds: Set<string>) {
  const result = new Map<string, Usage>();
  try {
    const data: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(data)) return result;
    const now = Date.now();
    const day = dayNumber(now);
    for (const row of data.slice(0, 1000)) {
      if (!row || !validIds.has(row.id)) continue;
      const lastUsed = Number.isSafeInteger(row.lastUsed) && row.lastUsed > 0 && row.lastUsed <= now ? row.lastUsed : 0;
      const days = new Map<number, number>();
      if (lastUsed && Array.isArray(row.days)) {
        for (const pair of row.days.slice(-10)) {
          if (!Array.isArray(pair)) continue;
          const [date, count] = pair;
          if (Number.isInteger(date) && date > day - 10 && date <= day && Number.isSafeInteger(count) && count > 0) days.set(date, count);
        }
      }
      if (row.favorite === true || lastUsed) result.set(row.id, { favorite: row.favorite === true, lastUsed, days: [...days] });
    }
  } catch { /* Unavailable or damaged local preferences must not block opening a session. */ }
  return result;
}

export function useHostShortcuts(profiles: Ref<HostProfile[]>, protocolHosts: Readonly<Ref<HostProfile[]>>, onStorageError: () => void) {
  const ids = computed(() => new Set(profiles.value.map(profile => profile.id)));
  const usage = shallowReactive(readUsage(ids.value));
  const today = ref(dayNumber(Date.now()));
  function refreshDay() { today.value = dayNumber(Date.now()); }
  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...usage].map(([id, record]) => ({ id, ...record }))));
    } catch { onStorageError(); }
  }
  watch(ids, (current) => {
    const before = usage.size;
    for (const id of usage.keys()) if (!current.has(id)) usage.delete(id);
    if (before !== usage.size) persist();
  }, { flush: "sync" });

  function toggleFavorite(id: string) {
    if (!ids.value.has(id)) return;
    const entry = usage.get(id) ?? { lastUsed: 0, days: [], favorite: false };
    if (entry.favorite && !entry.lastUsed) usage.delete(id);
    else usage.set(id, { ...entry, favorite: !entry.favorite });
    persist();
  }
  function recordUse(id: string) {
    if (!ids.value.has(id)) return;
    const lastUsed = Date.now();
    const day = today.value = dayNumber(lastUsed);
    const old = usage.get(id);
    const days = new Map(old?.days.filter(([d]) => d > day - 10 && d <= day));
    days.set(day, (days.get(day) ?? 0) + 1);
    usage.set(id, { favorite: !!old?.favorite, lastUsed, days: [...days] });
    persist();
  }
  function clearHistory() {
    for (const [id, item] of usage) {
      if (item.favorite) usage.set(id, { favorite: true, lastUsed: 0, days: [] });
      else usage.delete(id);
    }
    persist();
  }

  const isFavorite = (id: string) => !!usage.get(id)?.favorite;
  const lastUsed = (id: string) => usage.get(id)?.lastUsed ?? 0;
  const uses = computed(() => {
    const counts = new Map<string, number>();
    for (const [id, entry] of usage) {
      counts.set(id, entry.days.reduce((sum, [day, n]) => day > today.value - 10 && day <= today.value ? sum + n : sum, 0));
    }
    return counts;
  });
  const count = (id: string) => uses.value.get(id) ?? 0;
  const recentFirst = (a: HostProfile, b: HostProfile) => lastUsed(b.id) - lastUsed(a.id);
  const views = computed(() => ({
    all: protocolHosts.value,
    favorites: protocolHosts.value.filter(h => isFavorite(h.id)),
    recent: protocolHosts.value.filter(h => lastUsed(h.id)).sort(recentFirst),
    frequent: protocolHosts.value.filter(h => count(h.id) >= 2).sort((a, b) => count(b.id) - count(a.id) || recentFirst(a, b)),
  }));
  return { views, isFavorite, toggleFavorite, recordUse, clearHistory, refreshDay, lastUsed, count };
}
