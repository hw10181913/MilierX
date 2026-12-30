// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { describe, expect, it } from "vitest";
import { shortSystemName } from "@/lib/remote/hostSystem";
import { hostProtocols, type HostProtocol } from "@/lib/remote/workspace";
import HostSystemIcon from "./HostSystemIcon.vue";

describe("host system identification", () => {
  it.each([
    ["CentOS Linux 7 (Core)", "CentOS"],
    ["CentOS Stream 9", "CentOS"],
    ["Ubuntu 22.04.5 LTS", "Ubuntu"],
    ["Debian GNU/Linux 12 (bookworm)", "Debian"],
    ["Red Hat Enterprise Linux 9.1 (Plow)", "RHEL"],
    ['"Rocky Linux 9.3 (Blue Onyx)"', "Rocky"],
    ["OpenEuler 24.03 (LTS)", "openEuler"],
    ["OpenCloudOS 8.6", "OpenCloudOS"],
    ["Linux 6.1.0-amd64", "Linux"],
    ["Microsoft Windows Server 2022", "Windows"],
    ["CustomOS 3.0", "CustomOS"],
    ["", ""],
  ])("uses the reported name %s for a compact label", (system, label) => {
    expect(shortSystemName(system)).toBe(label);
  });

  it("uses protocol-specific defaults and reacts to a new sample or cleared system", async () => {
    const props = reactive<{ system: string; protocol: HostProtocol }>({ system: "", protocol: "ssh" });
    const root = document.createElement("div");
    const app = createApp(() => h(HostSystemIcon, props));
    app.mount(root);
    try {
      const icon = root.querySelector<HTMLElement>('[role="img"]')!;
      for (const protocol of Object.keys(hostProtocols) as HostProtocol[]) {
        props.protocol = protocol;
        await nextTick();
        expect(icon.dataset.systemIcon).toBe(protocol);
        expect(icon.title).toBe(hostProtocols[protocol].label);
        expect(icon.getAttribute("aria-label")).toBe(icon.title);
      }
      props.protocol = "ssh";
      props.system = "Ubuntu 22.04 LTS";
      await nextTick();
      expect(icon.dataset.systemIcon).toBe("ubuntu");
      expect(icon.title).toBe("Ubuntu 22.04 LTS · SSH");
      props.system = "openEuler 24.03";
      await nextTick();
      expect(icon.dataset.systemIcon).toBe("linux");
      props.system = "UnknownOS";
      await nextTick();
      expect(icon.dataset.systemIcon).toBe("ssh");
      expect(icon.title).toBe("UnknownOS · SSH");
    } finally {
      app.unmount();
    }
  });
});
