// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NextcloudSyncPanel from "../NextcloudSyncPanel.vue";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const key = "milierx.nextcloud-account.v1";
const account = { serverUrl: "https://cloud.example.test", username: "test-user" };
const preview = { revision: '"remote-1"', exportedAt: "2026-12-11T12:00:00Z", connections: 2, hasHosts: true };
const applySettings = vi.fn();
let app: App | undefined;
let root: HTMLDivElement;

function render(bound = false) {
  if (bound) localStorage.setItem(key, JSON.stringify({ account }));
  app = createApp(NextcloudSyncPanel, { editorSettings: {}, applySettings });
  app.mount(root);
}

function button(label: string) {
  const found = [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

function fill(selector: string, value: string) {
  const field = root.querySelector<HTMLInputElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

beforeEach(() => {
  localStorage.clear();
  invoke.mockReset();
  applySettings.mockReset().mockResolvedValue(undefined);
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  root.remove();
});

describe("Nextcloud account sync", () => {
  it("only stores the verified account and never stores the application password in the browser", async () => {
    invoke.mockRejectedValueOnce("应用密码无效").mockResolvedValueOnce(account);
    render();
    fill("#nextcloud-server", account.serverUrl);
    fill("#nextcloud-user", account.username);
    fill("#nextcloud-password", "fixture-app-password");
    await nextTick();
    button("验证并绑定").click();
    await flush();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("应用密码无效");
    expect(localStorage.getItem(key)).toBeNull();

    button("验证并绑定").click();
    await flush();
    expect(invoke).toHaveBeenLastCalledWith("milierx_nextcloud_bind", { account, appPassword: "fixture-app-password" });
    expect(localStorage.getItem(key)).toBe(JSON.stringify({ account }));
    expect(root.querySelector("#nextcloud-password")).toBeNull();
  });

  it("keeps uploads guarded until the user restores the previewed revision", async () => {
    invoke.mockImplementation(async (command) => {
      if (command === "milierx_nextcloud_preview") return preview;
      if (command === "milierx_nextcloud_restore") return { revision: preview.revision, desktopSettings: {}, hosts: null };
      throw "云端快照已变化";
    });
    render(true);
    button("查看云端快照").click();
    await flush();
    expect(button("恢复到本机").disabled).toBe(true);
    expect(JSON.parse(localStorage.getItem(key)!).revision).toBeUndefined();
    root.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await nextTick();
    button("恢复到本机").click();
    await flush();
    expect(invoke).toHaveBeenLastCalledWith("milierx_nextcloud_restore", { account, revision: preview.revision });
    expect(applySettings).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem(key)!).revision).toBe(preview.revision);

    button("上传本机配置").click();
    await flush();
    expect(invoke).toHaveBeenLastCalledWith("milierx_nextcloud_upload", expect.objectContaining({ account, revision: preview.revision }));
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("云端快照已变化");
    expect(JSON.parse(localStorage.getItem(key)!).revision).toBe(preview.revision);
  });
});
