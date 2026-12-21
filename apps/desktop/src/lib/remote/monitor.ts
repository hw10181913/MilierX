export interface MonitorCounters {
  input: number;
  output: number;
}

export interface MonitorCpu {
  total: number;
  idle: number;
}

export interface MonitorSnapshot {
  system: string;
  timezone: string;
  uptimeSeconds: number;
  cpu: Record<string, MonitorCpu>;
  memory: { total: number; used: number; reclaimable: number; free: number };
  network: Record<string, MonitorCounters>;
  disks: Record<string, MonitorCounters>;
  filesystems: { mount: string; filesystem: string; total: number; used: number; available: number; percent: number }[];
}

export function cpuPercent(current: MonitorCpu, previous?: MonitorCpu): number | null {
  if (!previous) return null;
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  return total > 0 && idle >= 0 && idle <= total ? (100 * (total - idle)) / total : null;
}

export function counterDelta(current: Record<string, MonitorCounters>, previous: Record<string, MonitorCounters>): MonitorCounters | null {
  let input = 0;
  let output = 0;
  let matched = false;
  for (const [name, now] of Object.entries(current)) {
    if (!Object.prototype.hasOwnProperty.call(previous, name)) continue;
    const before = previous[name]!;
    matched = true;
    input += Math.max(0, now.input - before.input);
    output += Math.max(0, now.output - before.output);
  }
  return matched ? { input, output } : null;
}

export function formatMonitorBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
