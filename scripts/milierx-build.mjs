import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const env = { ...process.env, NODE_OPTIONS: "--max-old-space-size=6144", CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || "2" };
env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${env.PATH || env.Path || ""}`;
if (process.platform === "win32") {
  const rust = path.join(process.env.USERPROFILE || "", ".rustup", "toolchains", "stable-x86_64-pc-windows-msvc", "bin");
  if (existsSync(rust)) env.PATH = `${rust};${env.PATH}`;
  env.Path = env.PATH;
}
const result = spawnSync(process.execPath, [require.resolve("@tauri-apps/cli/tauri.js"), "build", "--features", "sqlite-bundled,os-keyring", ...process.argv.slice(2), "--", "--no-default-features", "--locked"], { cwd: root, env, stdio: "inherit" });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
