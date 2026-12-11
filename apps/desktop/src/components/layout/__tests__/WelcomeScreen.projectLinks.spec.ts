// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/components/ui/LightDropdown.vue", () => ({ default: { render: () => h("div") } }));
vi.mock("@/components/ui/TruncatedTextTooltip.vue", () => ({ default: { render: () => h("span") } }));
import WelcomeScreen from "../WelcomeScreen.vue";
import { MILIERX_REPOSITORY_URL } from "@/lib/app/projectLinks";

let app: App | undefined;
let root: HTMLDivElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  app?.unmount();
  root.remove();
});

describe("welcome GitHub project links", () => {
  it.each(["intro", "workspace"] as const)("uses the owned repository and preserves desktop navigation in %s mode", async (mode) => {
    const openGitHub = vi.fn();
    app = createApp(WelcomeScreen, { connectionStats: { total: 0, connected: 0, types: 0 }, recentConnections: [], savedSqlHistoryItems: [], welcomePageMode: mode, appVersion: "0.1.0", canNewQuery: false, onOpenGithub: openGitHub });
    app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
    app.mount(root);
    await nextTick();
    const link = [...root.querySelectorAll<HTMLAnchorElement>("a")].find((element) => element.textContent?.trim() === "GitHub");
    expect(link?.href).toBe(MILIERX_REPOSITORY_URL);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(openGitHub).toHaveBeenCalledOnce();
  });
});
