// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { createApp, h, nextTick, reactive } from "vue";
import { sanitizeProfile, type HostProfile } from "@/lib/remote/workspace";
import HostConnectionDialog from "./HostConnectionDialog.vue";

it("keeps one editable local note when switching between all host protocols", async () => {
  const profile = reactive<HostProfile>(sanitizeProfile({ id: "example", host: "example.test", note: "原备注" }));
  const root = document.createElement("div");
  const app = createApp(() => h(HostConnectionDialog, {
    modelValue: profile, title: "编辑主机", groups: [{ name: profile.group, collapsed: false }],
    active: true, desktop: true, windowsDesktop: true, saving: false, testing: false, testStatus: "", error: "",
    loadingCredentials: false, credentialError: "", revealingPassword: false, password: "", passphrase: "",
    remember: false, useSaved: false, monitor: false, onProtocol: protocol => { profile.protocol = protocol; },
  }));
  app.mount(root);
  try {
    for (const protocol of ["ssh", "rdp", "telnet", "vnc", "ssh"] as const) {
      const picker = root.querySelector<HTMLSelectElement>('select[aria-label="连接协议"]')!;
      picker.value = protocol;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();
      const notes = root.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="主机备注"]');
      expect(notes).toHaveLength(1);
      expect(root.querySelector("#remote-note-hint")?.textContent).toBe("仅保存在本机");
      expect(!!root.querySelector("#host-connection")).toBe(protocol === "ssh");
      const note = notes[0]!;
      expect(note.value).toBe(profile.note);
      note.value = protocol + "\n测试备注";
      note.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      expect(sanitizeProfile(profile).note).toBe(note.value);
    }
  } finally {
    app.unmount();
  }
});
