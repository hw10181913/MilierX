"""Package and sign Windows release files for MilierX GitHub Releases."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_windows_runtime(executable):
    dumpbin = shutil.which("dumpbin.exe")
    if not dumpbin:
        program_files = Path(os.environ["ProgramFiles(x86)"])
        vswhere = program_files / "Microsoft Visual Studio/Installer/vswhere.exe"
        if vswhere.is_file():
            installation = subprocess.check_output(
                [str(vswhere), "-latest", "-products", "*", "-requires",
                 "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath", "-utf8"],
                encoding="utf-8",
            ).strip()
            if installation:
                vc = Path(installation) / "VC"
                version = (vc / "Auxiliary/Build/Microsoft.VCToolsVersion.default.txt").read_text().strip()
                candidate = vc / "Tools/MSVC" / version / "bin/Hostx64/x64/dumpbin.exe"
                if candidate.is_file():
                    dumpbin = str(candidate)
    if not dumpbin:
        raise RuntimeError("Visual Studio C++ Build Tools must provide dumpbin.exe for the Windows release check.")
    imports = subprocess.check_output(
        [dumpbin, "/nologo", "/imports", str(executable)], text=True, errors="replace",
    )
    if not re.search(r"(?im)^\s*kernel32\.dll\s*$", imports):
        raise RuntimeError(f"Could not read the Windows import table for {executable.name}.")
    runtime = re.findall(r"(?im)^\s*((?:vcruntime|msvcp|msvcr|concrt|vccorlib|vcomp)\d[\w.-]*\.dll)\s*$", imports)
    if runtime:
        raise RuntimeError(f"{executable.name} requires a separate Visual C++ runtime: {', '.join(runtime)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=("debug", "release"), default="release")
    parser.add_argument("--architecture", choices=("x64", "arm64"), default="x64")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    version = json.loads((root / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))["version"]
    target = {"x64": "x86_64-pc-windows-msvc", "arm64": "aarch64-pc-windows-msvc"}[args.architecture]
    build = root / "target" / target / args.profile
    executable = build / "MilierX.exe"
    installer_name = f"MilierX_{version}_{args.architecture}-setup.exe"
    installer = build / "bundle" / "nsis" / installer_name
    if not executable.is_file() or not installer.is_file():
        parser.error("Build MilierX and its NSIS bundle before packaging.")
    if not (os.environ.get("TAURI_SIGNING_PRIVATE_KEY_PATH") or os.environ.get("TAURI_SIGNING_PRIVATE_KEY")):
        parser.error("Set TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY for the release key.")

    verify_windows_runtime(executable)
    output = root / "deliverables" / f"MilierX-{version}"
    output.mkdir(parents=True, exist_ok=True)
    setup = output / installer_name
    portable = output / f"MilierX_{version}_{args.architecture}-portable.zip"
    shutil.copy2(installer, setup)
    manifest = {
        "schema_version": 1,
        "version": version,
        "arch": args.architecture,
        "executable": "MilierX.exe",
        "executable_sha256": sha256(executable),
    }
    temporary = portable.with_suffix(".zip.partial")
    with ZipFile(temporary, "w", compression=ZIP_DEFLATED, compresslevel=6) as archive:
        archive.write(executable, "MilierX.exe")
        archive.write(root / "LICENSE", "LICENSE")
        archive.writestr("portable.milierx", "MilierX portable data directory marker\n")
        archive.writestr("portable-update.json", json.dumps(manifest) + "\n")
    with ZipFile(temporary) as archive:
        if archive.testzip() is not None:
            raise RuntimeError("Portable ZIP integrity check failed")
    temporary.replace(portable)
    cli = root / "node_modules/@tauri-apps/cli/tauri.js"
    assets = []
    for package in (setup, portable):
        signature = package.with_name(f"{package.name}.sig")
        subprocess.run(["node", str(cli), "signer", "sign", str(package)], check=True, stdout=subprocess.DEVNULL)
        assets.extend((package, signature))
    sums = output / f"MilierX_{version}_SHA256SUMS.txt"
    sums.write_text("".join(f"{sha256(asset)}  {asset.name}\n" for asset in assets), encoding="utf-8")
    print(output)


if __name__ == "__main__":
    main()
