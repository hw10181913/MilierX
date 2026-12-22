import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const env = { ...process.env, NODE_OPTIONS: "--max-old-space-size=6144", CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || "2" };
const args = process.argv.slice(2);
const cargoArgs = ["--no-default-features", "--locked"];
env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${env.PATH || env.Path || ""}`;
if (process.platform === "win32") {
  const rust = path.join(process.env.USERPROFILE || "", ".rustup", "toolchains", "stable-x86_64-pc-windows-msvc", "bin");
  if (existsSync(rust)) env.PATH = `${rust};${env.PATH}`;
  env.Path = env.PATH;
  // Keep Windows CRT flags on the application target, away from host proc macros.
  if (!args.some(arg => arg === "-t" || arg.startsWith("--target"))) {
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    args.push("--target", `${arch}-pc-windows-msvc`);
  }
  cargoArgs.push("--config", path.join(root, "src-tauri", "windows", "msvc-static-crt.toml"));
}
const result = spawnSync(process.execPath, [require.resolve("@tauri-apps/cli/tauri.js"), "build", "--features", "sqlite-bundled,os-keyring", ...args, "--", ...cargoArgs], { cwd: root, env, stdio: "inherit" });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
