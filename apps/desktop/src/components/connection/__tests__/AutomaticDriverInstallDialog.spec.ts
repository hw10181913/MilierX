// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDriverInfo } from "@/lib/backend/tauri";
import type { AutomaticDriverConnection } from "@/lib/connection/automaticDriverInstall";
import type { DriverInstallProgress } from "@/lib/connection/driverInstallProgressUi";

const mocks = vi.hoisted(() => ({
  listInstalledAgentsLocal: vi.fn(),
  installAgent: vi.fn(),
  getAgentJavaRuntimeConfig: vi.fn(),
  reinstallJre: vi.fn(),
  prepareJdbcRuntime: vi.fn(),
  listenAgentInstallProgress: vi.fn(),
  cancelAgentInstall: vi.fn(),
  notifyComponentUpdatesChanged: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => mocks);
vi.mock("@/stores/connectionStore", () => ({ CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "Connection attempt was cancelled" }));
vi.mock("@/lib/updates/componentUpdateEvents", () => ({ notifyComponentUpdatesChanged: mocks.notifyComponentUpdatesChanged }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/i18n/backend-errors", () => ({ translateBackendError: (_t: unknown, error: unknown) => (error instanceof Error ? error.message : String(error)) }));

vi.mock("@/components/ui/dialog", () => {
  const passthrough = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const Dialog = defineComponent({
    props: { open: Boolean },
    emits: ["update:open"],
    setup:
      (props, { slots }) =>
      () =>
        props.open ? h("section", { "data-test-dialog": "" }, slots.default?.()) : null,
  });
  return { Dialog, DialogContent: passthrough, DialogHeader: passthrough, DialogTitle: passthrough, DialogFooter: passthrough };
});
vi.mock("@/components/ui/button", () => ({
  Button: defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("button", attrs, slots.default?.()),
  }),
}));

import AutomaticDriverInstallDialog from "@/components/connection/AutomaticDriverInstallDialog.vue";

type Installer = { ensure: (config: AutomaticDriverConnection) => Promise<boolean> };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function installedOracle(): AgentDriverInfo {
  return { db_type: "oracle", label: "Oracle", installed: true, installed_version: "1.0.0", version: "1.0.0", update_available: false, size: 100, requires_java_runtime: false, jre: "21", jre_installed: true };
}

async function flushUi() {
  for (let index = 0; index < 12; index++) {
    await Promise.resolve();
    await nextTick();
  }
}

function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}

const config = { db_type: "oracle", driver_label: "Oracle Thin" } satisfies AutomaticDriverConnection;
let app: App;
let host: HTMLElement;
let installer: Installer;
let handler: (event: DriverInstallProgress) => void;
let unlisten: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listInstalledAgentsLocal.mockResolvedValue([]);
  mocks.installAgent.mockResolvedValue(undefined);
  mocks.getAgentJavaRuntimeConfig.mockResolvedValue({ mode: "managed", custom_java_path: null });
  mocks.reinstallJre.mockResolvedValue(undefined);
  mocks.prepareJdbcRuntime.mockResolvedValue(undefined);
  mocks.cancelAgentInstall.mockResolvedValue(undefined);
  unlisten = vi.fn();
  mocks.listenAgentInstallProgress.mockImplementation(async (callback: typeof handler) => {
    handler = callback;
    return unlisten;
  });
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(AutomaticDriverInstallDialog);
  installer = app.mount(host) as unknown as Installer;
});

afterEach(() => {
  app.unmount();
  host.remove();
});

describe("AutomaticDriverInstallDialog", () => {
  it("does not start a download when cancelled before its progress listener is ready", async () => {
    const listener = deferred<() => void>();
    mocks.listenAgentInstallProgress.mockReturnValue(listener.promise);
    const connect = vi.fn();
    const outcome = installer.ensure(config).then(
      () => {
        connect();
        return null;
      },
      (error: Error) => error,
    );
    await vi.waitFor(() => expect(document.querySelector("[data-automatic-driver-install]")).toBeTruthy());
    expect(mocks.installAgent).not.toHaveBeenCalled();

    button("common.cancel").click();
    await flushUi();
    listener.resolve(unlisten);
    const error = await outcome;
    await flushUi();

    expect(error?.message).toBe("Connection attempt was cancelled");
    expect(mocks.installAgent).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(unlisten).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-automatic-driver-install]")).toBeNull();
  });

  it("shows scoped download progress and reuses the installed driver on a later connection", async () => {
    const download = deferred<void>();
    mocks.installAgent.mockReturnValue(download.promise);
    const pending = installer.ensure(config);
    await vi.waitFor(() => expect(mocks.installAgent).toHaveBeenCalledWith("oracle", expect.any(String)));
    const operationId = mocks.installAgent.mock.calls[0]![1] as string;

    handler({ operation_id: operationId, db_type: "oracle", step: "driver", downloaded: 512, total: 1024 });
    await flushUi();
    expect(host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("50");
    expect(host.textContent).toContain("Oracle Thin");
    expect(host.textContent).toContain("50%");
    handler({ operation_id: "another-operation", db_type: "oracle", step: "driver", downloaded: 90, total: 100 });
    handler({ db_type: "h2", step: "driver", downloaded: 90, total: 100 });
    handler({ step: "jdbc-plugin", downloaded: 90, total: 100 });
    await flushUi();
    expect(host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("50");

    download.resolve();
    expect(await pending).toBe(true);
    await flushUi();
    expect(document.querySelector("[data-automatic-driver-install]")).toBeNull();
    expect(unlisten).toHaveBeenCalledOnce();
    expect(mocks.notifyComponentUpdatesChanged).toHaveBeenCalledOnce();

    mocks.listInstalledAgentsLocal.mockResolvedValue([installedOracle()]);
    expect(await installer.ensure(config)).toBe(false);
    expect(mocks.installAgent).toHaveBeenCalledOnce();
    expect(mocks.listenAgentInstallProgress).toHaveBeenCalledOnce();
  });

  it("does not continue connecting after cancellation even if the download completes successfully", async () => {
    const download = deferred<void>();
    mocks.installAgent.mockReturnValueOnce(download.promise);
    const connect = vi.fn();
    const outcome = installer.ensure(config).then(
      () => {
        connect();
        return null;
      },
      (error: Error) => error,
    );
    await vi.waitFor(() => expect(mocks.installAgent).toHaveBeenCalledOnce());
    const operationId = mocks.installAgent.mock.calls[0]![1] as string;
    button("common.cancel").click();
    await vi.waitFor(() => expect(mocks.cancelAgentInstall).toHaveBeenCalledExactlyOnceWith("oracle", operationId));
    await flushUi();
    download.resolve();

    expect((await outcome)?.message).toBe("Connection attempt was cancelled");
    expect(connect).not.toHaveBeenCalled();
    expect(mocks.notifyComponentUpdatesChanged).not.toHaveBeenCalled();
    await flushUi();
    expect(document.querySelector("[data-automatic-driver-install]")).toBeNull();

    expect(await installer.ensure(config)).toBe(true);
    expect(mocks.installAgent).toHaveBeenCalledTimes(2);
  });

  it("shows a download failure and allows the next connection attempt to retry", async () => {
    mocks.installAgent.mockRejectedValueOnce(new Error("Driver download unavailable"));
    const connect = vi.fn();
    await expect(installer.ensure(config).then(connect)).rejects.toThrow("Driver download unavailable");
    await flushUi();
    expect(host.textContent).toContain("connection.driverInstall.failedTitle");
    expect(host.textContent).toContain("Driver download unavailable");
    expect(connect).not.toHaveBeenCalled();
    expect(unlisten).toHaveBeenCalledOnce();

    expect(
      await installer.ensure(config).then((downloaded) => {
        connect();
        return downloaded;
      }),
    ).toBe(true);
    await flushUi();
    expect(mocks.installAgent).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-automatic-driver-install]")).toBeNull();
    expect(unlisten).toHaveBeenCalledTimes(2);
  });

  it("keeps an active download visible if the cancellation request fails", async () => {
    const download = deferred<void>();
    mocks.installAgent.mockReturnValue(download.promise);
    mocks.cancelAgentInstall.mockRejectedValueOnce(new Error("Cancellation service unavailable"));
    const pending = installer.ensure(config);
    await vi.waitFor(() => expect(mocks.installAgent).toHaveBeenCalledOnce());
    button("common.cancel").click();
    await vi.waitFor(() => expect(host.textContent).toContain("Cancellation service unavailable"));
    expect(document.querySelector("[data-automatic-driver-install]")).toBeTruthy();
    expect(button("common.cancel").disabled).toBe(false);

    download.resolve();
    expect(await pending).toBe(true);
    await flushUi();
    expect(document.querySelector("[data-automatic-driver-install]")).toBeNull();
  });
});
