import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const env = { ...process.env, NODE_OPTIONS: "--max-old-space-size=6144", VITE_DBX_DISABLE_UPDATER: "1" };
if (process.platform === "win32") {
  const rust = path.join(process.env.USERPROFILE || "", ".rustup", "toolchains", "stable-x86_64-pc-windows-msvc", "bin");
  if (existsSync(rust)) env.PATH = `${rust};${env.PATH}`;
}
const child = spawn(process.execPath, [require.resolve("@tauri-apps/cli/tauri.js"), "dev", "--no-default-features", "--features", "sqlite-bundled,os-keyring", ...process.argv.slice(2)], { cwd: root, env, stdio: "inherit" });
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
