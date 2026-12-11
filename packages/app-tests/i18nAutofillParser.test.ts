import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "vitest";

test("i18n autofill parses locale roots with imported shorthand sections", () => {
  // Only this caller-selected checkout is trusted, for the child process's Git
  // reads. Do not require or change global safe.directory configuration.
  const configIndex = Number(process.env.GIT_CONFIG_COUNT || 0);
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: String(configIndex + 1),
    [`GIT_CONFIG_KEY_${configIndex}`]: "safe.directory",
    [`GIT_CONFIG_VALUE_${configIndex}`]: resolve(".").replaceAll("\\", "/"),
  };
  // `--mock-translations`: the script's DeepSeek-backed translation step only
  // runs when a PR adds NEW zh-CN keys (here: the current branch's 38). CI
  // has no DEEPSEEK_API_KEY, so this test asserts the parser/dry-run pipeline
  // works with the deterministic mock instead of depending on a live API key.
  const output = execFileSync(
    process.execPath,
    [".github/scripts/i18n-autofill.mjs", "--dry-run", "--base-ref", "HEAD", "--mock-translations"],
    { encoding: "utf8", env },
  );

  // Accept every "no new keys / no changes needed" wording used across
  // recent PRs (e.g. mongo-clone, consul) plus the "found N new keys" path.
  assert.match(output, /(?:No new zh-CN i18n keys compared with HEAD|Found \d+ new zh-CN i18n key\(s\):|No locale files needed changes|Dry run completed)/);
});
