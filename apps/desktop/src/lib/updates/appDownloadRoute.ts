import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

// Keep this device-specific preference separate from the CNB source for drivers and JREs.
export type AppDownloadMode = "auto" | "accelerated" | "direct";
const key = "milierx.app-download-route.v1";

export function readAppDownloadMode(): AppDownloadMode {
  const value = safeLocalStorageGet(key);
  return value === "direct" || value === "accelerated" ? value : "auto";
}

export function saveAppDownloadMode(mode: AppDownloadMode): boolean {
  return safeLocalStorageSet(key, mode);
}

export function isMainlandRegion(timeZone: string | undefined, language: string | undefined): boolean {
  // Prefer the OS time zone over the UI language, including when using Chinese abroad.
  if (timeZone && timeZone !== "UTC" && timeZone !== "Etc/UTC") {
    return ["Asia/Shanghai", "Asia/Urumqi", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Kashgar", "PRC"].includes(timeZone);
  }
  try {
    return !!language && new Intl.Locale(language).region === "CN";
  } catch {
    return false;
  }
}

export function shouldAccelerateAppDownload(mode = readAppDownloadMode()): boolean {
  if (mode !== "auto") return mode === "accelerated";
  try {
    return isMainlandRegion(Intl.DateTimeFormat().resolvedOptions().timeZone, globalThis.navigator?.language);
  } catch {
    return false;
  }
}
