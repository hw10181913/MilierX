import type { ConnectionConfig, JdbcDriverInfo, JdbcMavenBundleInfo } from "@/types/database";
import { prestoSqlBuiltinDriverPaths } from "@/lib/database/prestoSqlBuiltinDriver";
import { gaussdbConnectionMode } from "@/lib/database/jdbcDialect";

type JdbcRuntimeStatus = { installed: boolean; compatible: boolean };

export type AutomaticJdbcRuntimeApi = {
  jdbcPluginStatus: () => Promise<JdbcRuntimeStatus>;
  installJdbcPlugin: () => Promise<JdbcRuntimeStatus>;
  listJdbcMavenBundles: () => Promise<JdbcMavenBundleInfo[]>;
  installPrestoSqlJdbcDriver: () => Promise<JdbcDriverInfo[]>;
};

export type AutomaticJdbcRuntimeResult = {
  paths: string[];
  bundles?: JdbcMavenBundleInfo[];
  /** Whether this invocation downloaded a missing component. */
  installed: boolean;
};

/** Prepare the shared JDBC plugin and the pinned PrestoSQL driver when needed. */
export async function ensureAutomaticJdbcRuntime(config: ConnectionConfig, api: AutomaticJdbcRuntimeApi, onInstalling?: (label: string) => void): Promise<AutomaticJdbcRuntimeResult | undefined> {
  const needsJdbcPlugin = config.db_type === "jdbc" || config.db_type === "prestosql" || (config.db_type === "gaussdb" && gaussdbConnectionMode(config) === "m-jdbc");
  if (!needsJdbcPlugin) return undefined;
  // These profiles own their classpath and prerequisite handling separately.
  if (config.db_type === "jdbc" && (config.driver_profile === "jdbcx" || config.driver_profile === "phoenix")) return undefined;

  let installed = false;
  const status = await api.jdbcPluginStatus();
  if (!status.installed || !status.compatible) {
    onInstalling?.("JDBC");
    const result = await api.installJdbcPlugin();
    if (!result.installed || !result.compatible) throw new Error("JDBC plugin installation did not produce a compatible runtime. Retry from Driver Manager.");
    installed = true;
  }

  const configuredPaths = (config.jdbc_driver_paths ?? []).map((path) => path.trim()).filter(Boolean);
  // An arbitrary JDBC URL does not identify a safe, compatible vendor version.
  // Keep imported JARs and custom classpaths as selected by the user.
  if (config.db_type !== "prestosql") return { paths: configuredPaths, installed };
  config.jdbc_driver_class = config.jdbc_driver_class?.trim() || "io.prestosql.jdbc.PrestoDriver";
  if (configuredPaths.length > 0) return { paths: configuredPaths, installed };

  let bundles = await api.listJdbcMavenBundles();
  let paths = prestoSqlBuiltinDriverPaths(bundles);
  if (paths.length === 0) {
    onInstalling?.("PrestoSQL");
    // This backend endpoint verifies the pinned asset's size and SHA-256.
    await api.installPrestoSqlJdbcDriver();
    installed = true;
    bundles = await api.listJdbcMavenBundles();
    paths = prestoSqlBuiltinDriverPaths(bundles);
  }
  if (paths.length === 0) throw new Error("PrestoSQL JDBC driver is still missing after installation. Retry from Driver Manager.");
  config.jdbc_driver_paths = paths;
  return { paths, bundles, installed };
}
