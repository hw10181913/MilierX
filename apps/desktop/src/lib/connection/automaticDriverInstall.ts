import type { AgentDriverInfo, JavaRuntimeConfig } from "@/lib/backend/tauri";
import { agentDriverInstallKey, connectionUsesSsh, showAgentDriverInstallHint } from "@/lib/connection/agentDriverInstallHint";
import type { ConnectionConfig } from "@/types/database";

export type AutomaticDriverConnection = Pick<ConnectionConfig, "db_type" | "driver_profile" | "driver_label" | "transport_layers">;

export interface AutomaticAgentDriverApi {
  listInstalledAgentsLocal(): Promise<AgentDriverInfo[]>;
  installAgent(driverKey: string, operationId?: string): Promise<void>;
  getAgentJavaRuntimeConfig(): Promise<JavaRuntimeConfig>;
  prepareJdbcRuntime(jreKey?: string, operationId?: string): Promise<void>;
}

export interface AutomaticAgentDriverHooks {
  /** Open progress UI before invoking install; propagate errors and cancellation. */
  onInstall?(driverKey: string, label: string, install: (operationId?: string) => Promise<void>, options?: { cancellable: boolean }): Promise<void>;
}

/** Install missing prerequisites on explicit connections, without upgrading usable drivers. */
export function createAutomaticAgentDriverInstaller(api: AutomaticAgentDriverApi, hooks: AutomaticAgentDriverHooks = {}) {
  const pending = new Map<string, Promise<boolean>>();
  let queue: Promise<void> = Promise.resolve();

  function ensure(config: AutomaticDriverConnection): Promise<boolean> {
    const context = { ssh: connectionUsesSsh(config) };
    // An empty inventory asks whether this connection uses a managed driver at all.
    // Built-in drivers must not trigger disk inventory reads or network requests.
    if (!showAgentDriverInstallHint(config.db_type, [], config.driver_profile, context)) return Promise.resolve(false);
    const driverKey = agentDriverInstallKey(config.db_type, config.driver_profile, context);
    if (!driverKey) return Promise.resolve(false);

    const existing = pending.get(driverKey);
    if (existing) return existing;

    const task = queue.then(async () => {
      // Read after the queue wait: another install may have supplied a shared JRE,
      // or the driver may have been installed manually while this request waited.
      const drivers = await api.listInstalledAgentsLocal();
      const driver = drivers.find((candidate) => candidate.db_type === driverKey);
      let install: (operationId?: string) => Promise<void>;
      let cancellable = true;
      if (driver?.installed) {
        if (driver.requires_java_runtime !== true || driver.jre_installed !== false) return false;
        const runtime = await api.getAgentJavaRuntimeConfig();
        // System/custom Java is a deliberate user setting; never replace it.
        if (runtime.mode !== "managed") return false;
        install = (operationId) => api.prepareJdbcRuntime(driver.jre, operationId);
        cancellable = false;
      } else {
        install = (operationId) => api.installAgent(driverKey, operationId);
      }

      const label = config.driver_label || driver?.label || driverKey;
      if (hooks.onInstall) await hooks.onInstall(driverKey, label, install, { cancellable });
      else await install();
      return true;
    });

    pending.set(driverKey, task);
    // One progress dialog owns one operation at a time, even for different keys.
    queue = task.then(() => undefined, () => undefined);
    const clear = () => {
      if (pending.get(driverKey) === task) pending.delete(driverKey);
    };
    void task.then(clear, clear);
    return task;
  }

  return { ensure };
}
