#!/usr/bin/env python3
import argparse
import json
from pathlib import Path
import subprocess


def run(command, capture=True):
    return subprocess.run(command, check=True, text=True, encoding="utf-8", stdout=subprocess.PIPE if capture else None)


def main():
    parser = argparse.ArgumentParser(description="Create one GitHub release and only upload missing assets")
    parser.add_argument("--tag", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--notes", type=Path, required=True)
    parser.add_argument("assets", nargs="+", type=Path)
    args = parser.parse_args()
    existing = subprocess.run(["gh", "release", "view", args.tag, "--repo", args.repo, "--json", "assets,url"], text=True, encoding="utf-8", stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if existing.returncode == 0:
        release = json.loads(existing.stdout)
    else:
        remote_tag = run(["git", "ls-remote", "--tags", "origin", f"refs/tags/{args.tag}"]).stdout.strip()
        if not remote_tag:
            raise RuntimeError(f"refusing to create a release without an immutable remote tag: {args.tag}")
        created = run([
            "gh", "release", "create", args.tag, "--repo", args.repo, "--verify-tag",
            "--title", f"生态足迹课堂 {args.tag}", "--notes-file", str(args.notes),
        ])
        release = {"assets": [], "url": created.stdout.strip()}
    names = {asset["name"] for asset in release.get("assets", [])}
    for asset in args.assets:
        if not asset.is_file():
            raise RuntimeError(f"release asset does not exist: {asset}")
        if asset.name in names:
            continue
        run(["gh", "release", "upload", args.tag, str(asset), "--repo", args.repo], capture=False)
        names.add(asset.name)
    print(release["url"])


if __name__ == "__main__":
    main()
