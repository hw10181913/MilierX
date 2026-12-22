"""Build, sign and publish a Windows x64 MilierX release to GitHub."""

import argparse
import base64
import hashlib
from importlib import import_module
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import tomllib
from zipfile import ZipFile

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

verify_windows_runtime = import_module("milierx-package-update").verify_windows_runtime

ROOT = Path(__file__).resolve().parents[1]
REPO = "hw10181913/MilierX"
URL = f"https://github.com/{REPO}.git"
GH_REPO = f"github.com/{REPO}"
API = f"repos/{REPO}"
VERSION = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
ENV = {name: value for name, value in os.environ.items() if not name.startswith("TAURI_SIGNING_")}


def run(*args, capture=True, env=ENV):
    result = subprocess.run(args, cwd=ROOT, env=env, check=True, encoding="utf-8",
                            stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.PIPE if capture else None, timeout=1800)
    return result.stdout.strip() if capture else None


def git(*args):
    return run("git", "-c", f"safe.directory={ROOT.as_posix()}", *args)


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def verify_signature(package, public_key):
    signature = package.with_name(package.name + ".sig")
    lines = base64.b64decode(signature.read_bytes().strip(), validate=True).splitlines()
    require(len(lines) == 4 and lines[2].startswith(b"trusted comment: "),
            f"Invalid updater signature format for {package.name}")
    payload_signature = base64.b64decode(lines[1], validate=True)
    require(payload_signature[:2] == b"ED" and payload_signature[2:10] == public_key[2:10],
            f"Unexpected updater signing key for {package.name}")
    comment = lines[2].removeprefix(b"trusted comment: ")
    require(f"file:{package.name}".encode() in comment.split(b"\t"),
            f"Updater signature names the wrong file for {package.name}")
    with package.open("rb") as stream:
        digest = hashlib.file_digest(stream, "blake2b").digest()
    key = Ed25519PublicKey.from_public_bytes(public_key[10:])
    try:
        key.verify(payload_signature[10:], digest)
        key.verify(base64.b64decode(lines[3], validate=True), payload_signature[10:] + comment)
    except InvalidSignature:
        raise RuntimeError(f"Updater signature did not verify for {package.name}") from None


def verify_assets(directory, version, config):
    setup = f"MilierX_{version}_x64-setup.exe"
    portable = f"MilierX_{version}_x64-portable.zip"
    sums = f"MilierX_{version}_SHA256SUMS.txt"
    names = [setup, setup + ".sig", portable, portable + ".sig", sums]
    assets = {}
    for name in names:
        path = directory / name
        require(path.is_file() and not path.is_symlink() and path.stat().st_size > 0,
                f"Missing or invalid release asset: {name}")
        with path.open("rb") as stream:
            assets[name] = (path.stat().st_size, f"sha256:{hashlib.file_digest(stream, 'sha256').hexdigest()}")
    checksums = [f"{assets[name][1].split(':', 1)[1]}  {name}" for name in names[:-1]]
    require((directory / sums).read_text(encoding="utf-8").splitlines() == checksums,
            "The SHA-256 manifest does not match all four signed-package files.")
    public_lines = base64.b64decode(config["plugins"]["updater"]["pubkey"], validate=True).splitlines()
    public_key = base64.b64decode(public_lines[1], validate=True)
    for name in (setup, portable):
        verify_signature(directory / name, public_key)
    with ZipFile(directory / portable) as archive:
        manifest = json.loads(archive.read("portable-update.json"))
        require(manifest["version"] == version and manifest["arch"] == "x64",
                "Portable update metadata does not match the release version and architecture.")
        require(manifest["executable"] == "MilierX.exe", "Unexpected portable executable name.")
        with TemporaryDirectory() as temporary:
            executable = Path(archive.extract("MilierX.exe", temporary))
            with executable.open("rb") as stream:
                require(hashlib.file_digest(stream, "sha256").hexdigest() == manifest["executable_sha256"],
                        "Portable executable does not match its SHA-256.")
            verify_windows_runtime(executable)
    return assets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--notes", type=Path, required=True, help="Markdown release notes")
    parser.add_argument("--gh", default="gh", help="Authenticated GitHub CLI executable")
    parser.add_argument("--assets-dir", type=Path,
                        help="Publish the signed assets already built from this commit")
    parser.add_argument("--debug", action="store_true", help="Build a debug-profile installer")
    args = parser.parse_args()
    notes_path = args.notes.resolve()
    notes = notes_path.read_text(encoding="utf-8-sig").strip()
    require(notes, "Release notes are empty.")
    config = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    version = config["version"]
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    crate = tomllib.loads((ROOT / "src-tauri/Cargo.toml").read_text(encoding="utf-8"))
    require(VERSION.fullmatch(version) and package["version"] == version and crate["package"]["version"] == version,
            "package.json, src-tauri/Cargo.toml and tauri.conf.json must agree on x.y.z.")
    tag, title = f"v{version}", f"MilierX {version}"
    require(git("branch", "--show-current") == "main" and not git("status", "--porcelain"),
            "Use a clean main checkout with the exact source commit to release.")
    revision = git("rev-parse", "HEAD")
    cli_path = Path(args.gh)
    cli = cli_path.resolve() if cli_path.is_file() else shutil.which(args.gh)
    require(cli is not None, "GitHub CLI is unavailable.")

    def gh(*command):
        return run(str(cli), *command)

    def api(endpoint, *options):
        return json.loads(gh("api", "--hostname", "github.com", f"{API}/{endpoint}", *options))

    def pages(endpoint):
        return [item for page in api(endpoint, "--paginate", "--slurp") for item in page]

    def remote_main():
        return api("git/ref/heads/main")["object"]["sha"]

    def verify_release_target(release):
        body = (release["body"] or "").replace("\r\n", "\n").strip()
        require(release["name"] == title and body == notes
                and not release["prerelease"], "An existing release has different notes or metadata.")
        refs = api(f"git/matching-refs/tags/{tag}")
        tagged = next((ref["object"] for ref in refs if ref["ref"] == f"refs/tags/{tag}"), None)
        if tagged:
            require(tagged["type"] == "commit" and tagged["sha"] == revision,
                    "The release tag points to a different source commit.")
        else:
            require(release["draft"] and release["target_commitish"] == revision,
                    "The draft is not pinned to the current commit.")

    repo = json.loads(gh("api", "--hostname", "github.com", API))
    require(repo["full_name"] == REPO and not repo["private"] and repo["default_branch"] == "main"
            and repo["permissions"]["push"], "Expected write access to the public MilierX repository.")
    releases = pages("releases?per_page=100")
    published = [VERSION.fullmatch(release["tag_name"].removeprefix("v")) for release in releases
                 if not release["draft"] and not release["prerelease"]]
    require(all(tuple(map(int, match.groups())) <= tuple(map(int, version.split(".")))
                for match in published if match), "A newer stable MilierX version is already published.")
    release = next((item for item in releases if item["tag_name"] == tag), None)
    if release:
        verify_release_target(release)
        require(args.assets_dir, "Pass --assets-dir to resume a draft or verify a published release.")
    else:
        refs = api(f"git/matching-refs/tags/{tag}")
        require(not any(ref["ref"] == f"refs/tags/{tag}" for ref in refs), "Release tag already exists.")
    before = remote_main()
    git("merge-base", "--is-ancestor", before, revision)

    directory = args.assets_dir.resolve() if args.assets_dir else ROOT / "deliverables" / f"MilierX-{version}"
    if not args.assets_dir:
        require(os.environ.get("TAURI_SIGNING_PRIVATE_KEY_PATH") or os.environ.get("TAURI_SIGNING_PRIVATE_KEY"),
                "Configure the existing MilierX updater signing key before building.")
        require(not directory.exists(),
                "A delivery directory already exists. Use --assets-dir for verified output from this commit.")
        profile = "debug" if args.debug else "release"
        run("node", "scripts/milierx-build.mjs", "--target", "x86_64-pc-windows-msvc",
            *(["--debug"] if args.debug else []), capture=False)
        run(sys.executable, "scripts/milierx-package-update.py", "--profile", profile,
            capture=False, env=os.environ)
    assets = verify_assets(directory, version, config)
    require(git("rev-parse", "HEAD") == revision and not git("status", "--porcelain"),
            "Source changed while preparing release assets.")
    require(remote_main() == before, "Remote main advanced while preparing the release.")
    if before != revision:
        helper = f'!"{Path(cli).as_posix()}" auth git-credential'
        settings = ("-c", f"url.{URL}.insteadOf={URL}", "-c", "credential.helper=",
                    "-c", f"credential.https://github.com.helper={helper}",
                    "-c", "http.followRedirects=false", "-c", "http.version=HTTP/2")
        require(git(*settings, "ls-remote", "--get-url", URL) == URL, "Unexpected Git push destination.")
        try:
            git(*settings, "push", URL, f"{revision}:refs/heads/main")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            if remote_main() != revision:
                raise
    require(remote_main() == revision, "GitHub main does not match the verified source commit.")

    if release is None:
        require(notes_path.read_text(encoding="utf-8-sig").strip() == notes, "Release notes changed.")
        gh("release", "create", tag, "--repo", GH_REPO, "--target", revision,
           "--title", title, "--notes-file", str(notes_path), "--draft")
        for _ in range(5):
            release = next((item for item in pages("releases?per_page=100") if item["tag_name"] == tag), None)
            if release:
                break
            time.sleep(2)
        require(release is not None, "Draft created but not yet visible. Retry with --assets-dir.")
    verify_release_target(release)
    release_id = release["id"]

    def remote_assets():
        return {asset["name"]: asset for asset in pages(f"releases/{release_id}/assets?per_page=100")}

    def verify_remote_assets(remote):
        require(remote.keys() <= assets.keys(), "Unexpected GitHub Release assets.")
        for name, asset in remote.items():
            require(asset["state"] == "uploaded" and (asset["size"], asset.get("digest")) == assets[name],
                    f"GitHub size or SHA-256 differs for {name}. Inspect the draft before retrying.")

    remote = remote_assets()
    verify_remote_assets(remote)
    if release["draft"]:
        for name in sorted(assets.keys() - remote.keys()):
            print(f"Uploading {name}", flush=True)
            try:
                gh("release", "upload", tag, str(directory / name), "--repo", GH_REPO)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                if name not in remote_assets():
                    raise
        remote = remote_assets()
        verify_remote_assets(remote)
        require(remote.keys() == assets.keys(), "Draft is missing release assets. Retry with --assets-dir.")
        require(remote_main() == revision, "GitHub main changed during upload. The release is still a draft.")
        gh("release", "edit", tag, "--repo", GH_REPO, "--draft=false", "--latest")

    final = api(f"releases/tags/{tag}")
    require(not final["draft"] and final["id"] == release_id, "GitHub Release did not publish.")
    verify_release_target(final)
    remote = remote_assets()
    verify_remote_assets(remote)
    require(remote.keys() == assets.keys(), "Published release is missing expected assets.")
    require(api("releases/latest")["tag_name"] == tag and remote_main() == revision,
            "The public latest release or main branch differs from the released version.")
    print(f"{final['html_url']}\nGitHub main {revision}. Verified {len(remote)} assets.")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, OSError, subprocess.SubprocessError, KeyError) as error:
        print(f"Release stopped: {error}", file=sys.stderr)
        sys.exit(1)
