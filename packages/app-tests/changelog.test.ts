import { describe, expect, test } from "vitest";
import { changelogReleaseUrl, createLatestRequestGuard } from "../../apps/desktop/src/lib/app/changelog";

describe("latest changelog request guard", () => {
  test("links the published tag to its exact MilierX release", () => {
    expect(changelogReleaseUrl("v0.1.2")).toBe("https://github.com/hw10181913/MilierX/releases/tag/v0.1.2");
    expect(changelogReleaseUrl("v0.1.0-dev.20261210")).toBe("https://github.com/hw10181913/MilierX/releases/tag/v0.1.0-dev.20261210");
  });
  test("invalidates older requests when a new load starts", () => {
    const guard = createLatestRequestGuard();
    const englishRequest = guard.begin();
    const chineseRequest = guard.begin();

    expect(guard.isCurrent(englishRequest)).toBe(false);
    expect(guard.isCurrent(chineseRequest)).toBe(true);
  });
});
