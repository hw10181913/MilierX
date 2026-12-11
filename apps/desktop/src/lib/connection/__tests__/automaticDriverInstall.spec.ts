import { describe, expect, it, vi } from "vitest";
import { createAutomaticAgentDriverInstaller, type AutomaticAgentDriverApi, type AutomaticDriverConnection } from "@/lib/connection/automaticDriverInstall";
import type { AgentDriverInfo } from "@/lib/backend/tauri";

function driver(db_type: string, overrides: Partial<AgentDriverInfo> = {}): AgentDriverInfo {
  return { db_type, label: db_type, installed: true, installed_version: "0.1.0", version: "0.2.0", update_available: true, size: 1, requires_java_runtime: false, jre: "21", jre_installed: true, ...overrides };
}

function api() {
  return {
    listInstalledAgentsLocal: vi.fn<AutomaticAgentDriverApi["listInstalledAgentsLocal"]>().mockResolvedValue([]),
    installAgent: vi.fn<AutomaticAgentDriverApi["installAgent"]>().mockResolvedValue(undefined),
    getAgentJavaRuntimeConfig: vi.fn<AutomaticAgentDriverApi["getAgentJavaRuntimeConfig"]>().mockResolvedValue({ mode: "managed", custom_java_path: null }),
    prepareJdbcRuntime: vi.fn<AutomaticAgentDriverApi["prepareJdbcRuntime"]>().mockResolvedValue(undefined),
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("automatic database driver installation", () => {
  it.each([
    [{ db_type: "oracle" }, "oracle"],
    [{ db_type: "oracle", driver_profile: "oci" }, "oracle-oci"],
    [{ db_type: "oracle", driver_profile: " OCI " }, "oracle-oci"],
    [{ db_type: "mongodb", driver_profile: "mongodb-legacy" }, "mongodb"],
    [{ db_type: "impala" }, "hive"],
    [{ db_type: "sqlite", transport_layers: [{ type: "ssh", id: "ssh-1", host: "127.0.0.1", port: 22, user: "test" }] }, "sqlite-worker"],
    [{ db_type: "duckdb" }, "duckdb"],
    [{ db_type: "etcd", driver_profile: "etcd-v2" }, "etcd2"],
    [{ db_type: "etcd", driver_profile: "ETCD-V2" }, "etcd2"],
    [{ db_type: "iris", driver_profile: "cache" }, "cache"],
    [{ db_type: "bigquery" }, "bigquery"],
  ] satisfies [AutomaticDriverConnection, string][])("downloads the corresponding package for %j", async (config, key) => {
    const backend = api();
    const installer = createAutomaticAgentDriverInstaller(backend);
    expect(await installer.ensure(config)).toBe(true);
    expect(backend.installAgent).toHaveBeenCalledExactlyOnceWith(key, undefined);
  });

  it.each(["mysql", "postgres", "sqlite", "redis", "mongodb"] as const)("does not query or download for built-in %s", async (db_type) => {
    const backend = api();
    expect(await createAutomaticAgentDriverInstaller(backend).ensure({ db_type })).toBe(false);
    expect(backend.listInstalledAgentsLocal).not.toHaveBeenCalled();
    expect(backend.installAgent).not.toHaveBeenCalled();
    expect(backend.getAgentJavaRuntimeConfig).not.toHaveBeenCalled();
  });

  it("leaves installed drivers at their current version", async () => {
    const backend = api();
    backend.listInstalledAgentsLocal.mockResolvedValue([driver("oracle")]);
    expect(await createAutomaticAgentDriverInstaller(backend).ensure({ db_type: "oracle" })).toBe(false);
    expect(backend.installAgent).not.toHaveBeenCalled();
    expect(backend.prepareJdbcRuntime).not.toHaveBeenCalled();
  });

  it("opens progress before download and forwards the operation id", async () => {
    const backend = api();
    const installer = createAutomaticAgentDriverInstaller(backend, { onInstall: async (key, label, install, options) => {
      expect(key).toBe("oracle");
      expect(label).toBe("Oracle Thin");
      expect(options).toEqual({ cancellable: true });
      expect(backend.installAgent).not.toHaveBeenCalled();
      await install("operation-1");
    } });
    expect(await installer.ensure({ db_type: "oracle", driver_label: "Oracle Thin" })).toBe(true);
    expect(backend.installAgent).toHaveBeenCalledExactlyOnceWith("oracle", "operation-1");
  });

  it("deduplicates simultaneous requests for the same package", async () => {
    const backend = api();
    const download = deferred();
    backend.installAgent.mockReturnValue(download.promise);
    const installer = createAutomaticAgentDriverInstaller(backend);
    const first = installer.ensure({ db_type: "impala" });
    const second = installer.ensure({ db_type: "kyuubi" });
    expect(first).toBe(second);
    await vi.waitFor(() => expect(backend.installAgent).toHaveBeenCalledTimes(1));
    download.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(backend.listInstalledAgentsLocal).toHaveBeenCalledTimes(1);
  });

  it("serializes different packages and reads fresh inventory after waiting", async () => {
    const backend = api();
    const download = deferred();
    backend.installAgent.mockReturnValueOnce(download.promise);
    backend.listInstalledAgentsLocal.mockResolvedValueOnce([]).mockResolvedValueOnce([driver("h2")]);
    const installer = createAutomaticAgentDriverInstaller(backend);
    const first = installer.ensure({ db_type: "oracle" });
    const second = installer.ensure({ db_type: "h2" });
    await vi.waitFor(() => expect(backend.installAgent).toHaveBeenCalledTimes(1));
    expect(backend.listInstalledAgentsLocal).toHaveBeenCalledTimes(1);
    download.resolve();
    expect(await Promise.all([first, second])).toEqual([true, false]);
    expect(backend.installAgent).toHaveBeenCalledExactlyOnceWith("oracle", undefined);
    expect(backend.listInstalledAgentsLocal).toHaveBeenCalledTimes(2);
  });

  it("propagates download failure and allows retry without blocking other packages", async () => {
    const backend = api();
    const failure = new Error("download failed");
    backend.installAgent.mockRejectedValueOnce(failure);
    const installer = createAutomaticAgentDriverInstaller(backend);
    const first = installer.ensure({ db_type: "oracle" });
    const second = installer.ensure({ db_type: "h2" });
    await expect(first).rejects.toBe(failure);
    expect(await second).toBe(true);
    expect(await installer.ensure({ db_type: "oracle" })).toBe(true);
    expect(backend.installAgent.mock.calls.map(([key]) => key)).toEqual(["oracle", "h2", "oracle"]);
  });

  it("repairs a missing managed JRE without upgrading the installed driver", async () => {
    const backend = api();
    backend.listInstalledAgentsLocal.mockResolvedValue([driver("h2", { requires_java_runtime: true, jre_installed: false, jre: "21" })]);
    const installer = createAutomaticAgentDriverInstaller(backend, { onInstall: async (_key, _label, install, options) => {
      expect(options).toEqual({ cancellable: false });
      await install("jre-operation");
    } });
    expect(await installer.ensure({ db_type: "h2" })).toBe(true);
    expect(backend.prepareJdbcRuntime).toHaveBeenCalledExactlyOnceWith("21", "jre-operation");
    expect(backend.installAgent).not.toHaveBeenCalled();
  });

  it.each(["system", "custom"] as const)("respects the selected %s Java runtime", async (mode) => {
    const backend = api();
    backend.listInstalledAgentsLocal.mockResolvedValue([driver("h2", { requires_java_runtime: true, jre_installed: false })]);
    backend.getAgentJavaRuntimeConfig.mockResolvedValue({ mode, custom_java_path: mode === "custom" ? "C:\\Java\\bin\\java.exe" : null });
    expect(await createAutomaticAgentDriverInstaller(backend).ensure({ db_type: "h2" })).toBe(false);
    expect(backend.prepareJdbcRuntime).not.toHaveBeenCalled();
    expect(backend.installAgent).not.toHaveBeenCalled();
  });
});
