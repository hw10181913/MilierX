import { describe, expect, it, vi } from "vitest";
import { ensureAutomaticJdbcRuntime, type AutomaticJdbcRuntimeApi } from "@/lib/database/automaticJdbcRuntime";
import { PRESTOSQL_JDBC_DRIVER_COORDINATE } from "@/lib/database/prestoSqlBuiltinDriver";
import type { ConnectionConfig, JdbcMavenBundleInfo } from "@/types/database";

function config(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return { id: "presto", name: "PrestoSQL", db_type: "prestosql", ...overrides } as ConnectionConfig;
}

function bundle(): JdbcMavenBundleInfo {
  return {
    id: "presto350",
    coordinate: PRESTOSQL_JDBC_DRIVER_COORDINATE,
    scope: "runtime",
    repositories: ["https://repo.maven.apache.org/maven2/"],
    installed_at: "2026-12-10T00:00:00Z",
    path: "drivers/presto350",
    artifacts: [{ group_id: "io.prestosql", artifact_id: "presto-jdbc", version: "350", classifier: "", extension: "jar", file_name: "presto-jdbc-350.jar", path: "drivers/presto350/presto-jdbc-350.jar", size: 100, sha256: "abc" }],
  };
}

function api() {
  return {
    jdbcPluginStatus: vi.fn().mockResolvedValue({ installed: true, compatible: true }),
    installJdbcPlugin: vi.fn().mockResolvedValue({ installed: true, compatible: true }),
    listJdbcMavenBundles: vi.fn().mockResolvedValue([bundle()]),
    installPrestoSqlJdbcDriver: vi.fn().mockResolvedValue([]),
  } satisfies AutomaticJdbcRuntimeApi;
}

describe("automatic JDBC runtime preparation", () => {
  it("downloads a missing plugin and pinned PrestoSQL driver before selecting its paths", async () => {
    const backend = api();
    backend.jdbcPluginStatus.mockResolvedValue({ installed: false, compatible: false });
    backend.listJdbcMavenBundles.mockResolvedValueOnce([]).mockResolvedValueOnce([bundle()]);
    const connection = config();
    const installing = vi.fn();
    const result = await ensureAutomaticJdbcRuntime(connection, backend, installing);

    expect(backend.installJdbcPlugin).toHaveBeenCalledOnce();
    expect(backend.installPrestoSqlJdbcDriver).toHaveBeenCalledOnce();
    expect(backend.installJdbcPlugin.mock.invocationCallOrder[0]).toBeLessThan(backend.installPrestoSqlJdbcDriver.mock.invocationCallOrder[0]!);
    expect(connection.jdbc_driver_paths).toEqual(["drivers/presto350/presto-jdbc-350.jar"]);
    expect(connection.jdbc_driver_class).toBe("io.prestosql.jdbc.PrestoDriver");
    expect(installing.mock.calls).toEqual([["JDBC"], ["PrestoSQL"]]);
    expect(result?.installed).toBe(true);
  });

  it("reuses an installed plugin and driver without downloading again", async () => {
    const backend = api();
    const connection = config();
    expect((await ensureAutomaticJdbcRuntime(connection, backend))?.installed).toBe(false);
    expect(connection.jdbc_driver_paths).toEqual(["drivers/presto350/presto-jdbc-350.jar"]);
    expect(backend.installJdbcPlugin).not.toHaveBeenCalled();
    expect(backend.installPrestoSqlJdbcDriver).not.toHaveBeenCalled();
  });

  it("preserves a selected custom PrestoSQL classpath and driver class", async () => {
    const backend = api();
    const connection = config({ jdbc_driver_paths: ["C:/custom/presto.jar", "C:/custom/auth.jar"], jdbc_driver_class: "company.CustomPrestoDriver" });
    await ensureAutomaticJdbcRuntime(connection, backend);
    expect(connection.jdbc_driver_paths).toEqual(["C:/custom/presto.jar", "C:/custom/auth.jar"]);
    expect(connection.jdbc_driver_class).toBe("company.CustomPrestoDriver");
    expect(backend.listJdbcMavenBundles).not.toHaveBeenCalled();
    expect(backend.installPrestoSqlJdbcDriver).not.toHaveBeenCalled();
  });

  it.each(["jdbc"] as const)("prepares the shared plugin for %s without guessing vendor JARs", async (db_type) => {
    const backend = api();
    backend.jdbcPluginStatus.mockResolvedValue({ installed: true, compatible: false });
    const connection = config({ db_type, jdbc_driver_paths: ["/custom/vendor.jar"] });
    await ensureAutomaticJdbcRuntime(connection, backend);
    expect(backend.installJdbcPlugin).toHaveBeenCalledOnce();
    expect(backend.listJdbcMavenBundles).not.toHaveBeenCalled();
    expect(connection.jdbc_driver_paths).toEqual(["/custom/vendor.jar"]);
  });

  it("prepares the plugin for saved GaussDB M JDBC connections", async () => {
    const backend = api();
    backend.jdbcPluginStatus.mockResolvedValue({ installed: false, compatible: false });
    const connection = config({ db_type: "gaussdb", driver_profile: "gaussdb-m", jdbc_driver_paths: ["C:/vendor/gaussdb.jar"] });
    expect((await ensureAutomaticJdbcRuntime(connection, backend))?.installed).toBe(true);
    expect(backend.installJdbcPlugin).toHaveBeenCalledOnce();
    expect(backend.listJdbcMavenBundles).not.toHaveBeenCalled();
    expect(connection.jdbc_driver_paths).toEqual(["C:/vendor/gaussdb.jar"]);
  });

  it.each([{ db_type: "mysql" }, { db_type: "bigquery" }, { db_type: "jdbc", driver_profile: "jdbcx" }, { db_type: "jdbc", driver_profile: "phoenix" }] as const)("leaves other runtime owners alone: %j", async (overrides) => {
    const backend = api();
    expect(await ensureAutomaticJdbcRuntime(config(overrides), backend)).toBeUndefined();
    expect(backend.jdbcPluginStatus).not.toHaveBeenCalled();
    expect(backend.installPrestoSqlJdbcDriver).not.toHaveBeenCalled();
  });

  it("propagates a driver download failure and allows retry", async () => {
    const backend = api();
    backend.listJdbcMavenBundles.mockResolvedValue([]);
    backend.installPrestoSqlJdbcDriver.mockRejectedValueOnce(new Error("network interrupted"));
    const connection = config();
    await expect(ensureAutomaticJdbcRuntime(connection, backend)).rejects.toThrow("network interrupted");
    expect(connection.jdbc_driver_paths).toBeUndefined();
    backend.listJdbcMavenBundles.mockResolvedValueOnce([]).mockResolvedValueOnce([bundle()]);
    await ensureAutomaticJdbcRuntime(connection, backend);
    expect(backend.installPrestoSqlJdbcDriver).toHaveBeenCalledTimes(2);
    expect(connection.jdbc_driver_paths).toEqual(["drivers/presto350/presto-jdbc-350.jar"]);
  });

  it("rejects incomplete installation instead of continuing with an empty classpath", async () => {
    const backend = api();
    backend.listJdbcMavenBundles.mockResolvedValue([]);
    const connection = config();
    await expect(ensureAutomaticJdbcRuntime(connection, backend)).rejects.toThrow("still missing after installation");
    expect(connection.jdbc_driver_paths).toBeUndefined();
  });

  it("stops before downloading the vendor driver if plugin installation fails", async () => {
    const backend = api();
    backend.jdbcPluginStatus.mockResolvedValue({ installed: false, compatible: false });
    backend.installJdbcPlugin.mockRejectedValue(new Error("plugin unavailable"));
    await expect(ensureAutomaticJdbcRuntime(config(), backend)).rejects.toThrow("plugin unavailable");
    expect(backend.installPrestoSqlJdbcDriver).not.toHaveBeenCalled();
  });
});
