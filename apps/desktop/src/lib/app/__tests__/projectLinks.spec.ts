import { describe, expect, it } from "vitest";
import { MILIERX_RELEASES_URL, projectReleaseNavigationUrl } from "../projectLinks";

describe("MilierX project release navigation", () => {
  it.each(["https://github.com/t8y2/dbx", "https://github.com/t8y2/dbx/releases/latest", "https://github.com/t8y2/dbx/releases/tag/v0.6.79"])("redirects old app metadata to the owned release list: %s", (url) => {
    expect(projectReleaseNavigationUrl(url)).toBe(MILIERX_RELEASES_URL);
  });
  it.each(["https://github.com/hw10181913/MilierX/releases/tag/v0.1.0-dev.20261210", "https://github.com/vendor/plugin/releases/tag/v1.0", "https://github.com/t8y2/dbx-plugin", "https://example.com/releases", "fallback"])("preserves separately owned links or explicit fallbacks: %s", (url) => {
    expect(projectReleaseNavigationUrl(url)).toBe(url);
  });
});
