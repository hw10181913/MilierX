"""Refresh the bundled changelog from the published MilierX GitHub releases."""

import argparse
import json
from pathlib import Path
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gh", default="gh", help="Path to an authenticated GitHub CLI")
    args = parser.parse_args()
    raw = subprocess.check_output(
        [args.gh, "api", "--hostname", "github.com", "--paginate", "--slurp",
         "repos/hw10181913/MilierX/releases?per_page=100"],
        encoding="utf-8",
    )
    releases = [
        {
            "tag": release["tag_name"],
            "name": release.get("name") or release["tag_name"],
            "date": release["published_at"],
            "markdown": (release.get("body") or "").replace("\r\n", "\n").strip(),
        }
        for page in json.loads(raw)
        for release in page
        if not release["draft"] and release.get("published_at")
    ]
    if not releases:
        raise SystemExit("MilierX has no published releases. The bundled history was preserved.")
    releases.sort(key=lambda release: release["date"], reverse=True)
    root = Path(__file__).resolve().parents[1]
    output = root / "src-tauri/src/commands/milierx-release-history.json"
    snapshot = {"updatedAt": releases[0]["date"], "releases": releases}
    temporary = output.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    temporary.replace(output)
    print(f"Bundled {len(releases)} published MilierX releases")


if __name__ == "__main__":
    main()
