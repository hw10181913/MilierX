// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkForUpdates, downloadUpdate } from "@/lib/backend/tauri";
import { isMainlandRegion, readAppDownloadMode, saveAppDownloadMode, shouldAccelerateAppDownload } from "../appDownloadRoute";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => {
  localStorage.clear();
  invoke.mockClear();
  vi.restoreAllMocks();
});

describe("MilierX app download routes", () => {
  it("enables acceleration by default in mainland time zones independently of app language", () => {
    expect(readAppDownloadMode()).toBe("auto");
    expect(isMainlandRegion("Asia/Shanghai", "en-US")).toBe(true);
    expect(isMainlandRegion("Asia/Urumqi", "zh-CN")).toBe(true);
    expect(isMainlandRegion("Asia/Chongqing", undefined)).toBe(true);
    expect(isMainlandRegion("Europe/Paris", "zh-CN")).toBe(false);
    expect(isMainlandRegion("Asia/Hong_Kong", "zh-CN")).toBe(false);
    expect(isMainlandRegion("Asia/Taipei", "zh-TW")).toBe(false);
    expect(isMainlandRegion("Asia/Singapore", "zh-SG")).toBe(false);
  });

  it("uses only an explicit CN region when no local time zone is available", () => {
    expect(isMainlandRegion("UTC", "zh-Hans-CN")).toBe(true);
    expect(isMainlandRegion(undefined, "en-CN")).toBe(true);
    expect(isMainlandRegion(undefined, "zh")).toBe(false);
    expect(isMainlandRegion(undefined, "invalid_locale")).toBe(false);
    expect(isMainlandRegion(undefined, undefined)).toBe(false);
  });

  it("passes the latest device preference only to app downloads, independently of the driver source", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ ...Intl.DateTimeFormat().resolvedOptions(), timeZone: "Asia/Shanghai" });
    await checkForUpdates("en", "cnb");
    expect(invoke).toHaveBeenLastCalledWith("check_for_updates", { channel: "stable" });
    await downloadUpdate("official", "1.1.0", "test-auto");
    expect(invoke).toHaveBeenLastCalledWith("download_update", expect.objectContaining({ accelerate: true, attemptId: "test-auto" }));
    expect(saveAppDownloadMode("direct")).toBe(true);
    await downloadUpdate("cnb", "1.1.0", "test-direct");
    expect(invoke).toHaveBeenLastCalledWith("download_update", expect.objectContaining({ accelerate: false, attemptId: "test-direct" }));
    expect(saveAppDownloadMode("accelerated")).toBe(true);
    await downloadUpdate("official", "1.1.0", "test-forced", "", "beta", "v1.1.0");
    expect(invoke).toHaveBeenLastCalledWith("download_update", { accelerate: true, attemptId: "test-forced", channel: "beta", latestVersion: "1.1.0", releaseTag: "v1.1.0" });
  });

  it("does not accept arbitrary mirror URLs and honors explicit acceleration outside the mainland", () => {
    localStorage.setItem("milierx.app-download-route.v1", "https://example.test");
    expect(readAppDownloadMode()).toBe("auto");
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ ...Intl.DateTimeFormat().resolvedOptions(), timeZone: "America/Denver" });
    expect(shouldAccelerateAppDownload()).toBe(false);
    expect(shouldAccelerateAppDownload("accelerated")).toBe(true);
  });
});
