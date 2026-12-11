import { describe, expect, test } from "vitest";
import { changelogReleaseUrl, createLatestRequestGuard } from "../../apps/desktop/src/lib/app/changelog";

describe("latest changelog request guard", () => {
  test("the changelog GitHub entry opens MilierX releases without guessing upstream tag ownership", () => {
    expect(changelogReleaseUrl("v0.6.79")).toBe("https://github.com/hw10181913/MilierX/releases");
    expect(changelogReleaseUrl("v0.1.0-dev.20261210")).toBe("https://github.com/hw10181913/MilierX/releases");
  });
  test("invalidates older requests when a new load starts", () => {
    const guard = createLatestRequestGuard();
    const englishRequest = guard.begin();
    const chineseRequest = guard.begin();

    expect(guard.isCurrent(englishRequest)).toBe(false);
    expect(guard.isCurrent(chineseRequest)).toBe(true);
  });
});
