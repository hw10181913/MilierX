// Match the monitor's PRETTY_NAME (or uname fallback), never a host alias or address.
const systems = [
  [/^CentOS\b/i, "CentOS", "centos"],
  [/^Ubuntu\b/i, "Ubuntu", "ubuntu"],
  [/^Debian\b/i, "Debian", "debian"],
  [/^Rocky Linux\b/i, "Rocky", "rocky"],
  [/^(?:Red Hat Enterprise Linux|RHEL)\b/i, "RHEL", "redhat"],
  [/^openEuler\b/i, "openEuler", "linux"],
  [/^OpenCloudOS\b/i, "OpenCloudOS", "linux"],
  [/^AlmaLinux\b/i, "AlmaLinux", "linux"],
  [/^Alpine Linux\b/i, "Alpine", "linux"],
  [/^Amazon Linux\b/i, "Amazon Linux", "linux"],
  [/^Alibaba Cloud Linux\b/i, "Alibaba Cloud", "linux"],
  [/^Anolis OS\b/i, "Anolis OS", "linux"],
  [/^Arch Linux\b/i, "Arch", "linux"],
  [/^Fedora\b/i, "Fedora", "linux"],
  [/^openSUSE\b/i, "openSUSE", "linux"],
  [/^SUSE\b/i, "SUSE", "linux"],
  [/^Linux Mint\b/i, "Mint", "linux"],
  [/^Kylin\b/i, "Kylin", "linux"],
  [/^Deepin\b/i, "deepin", "linux"],
  [/^OpenWrt\b/i, "OpenWrt", "linux"],
  [/^Linux\b/i, "Linux", "linux"],
  [/^(?:Microsoft )?Windows\b/i, "Windows", "windows"],
  [/^(?:macOS|Mac OS X)\b/i, "macOS", "macos"],
] as const;

export function hostSystem(system: string) {
  const name = system.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  const match = systems.find(([pattern]) => pattern.test(name));
  if (match) return { label: match[1], icon: match[2] };
  const label = name.replace(/\s+\d[.\d]*\b.*$/, "");
  return { label, icon: /\bLinux\b/i.test(name) ? "linux" : undefined };
}

export function shortSystemName(system: string): string {
  return hostSystem(system).label;
}
