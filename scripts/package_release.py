#!/usr/bin/env python3
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil

ROOT = Path(__file__).resolve().parents[1]


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description="Collect one portable executable and immutable release metadata")
    parser.add_argument("--version", required=True)
    parser.add_argument("--upstream-version", required=True)
    parser.add_argument("--upstream-sha", required=True)
    parser.add_argument("--output", type=Path, default=ROOT / "build/release")
    args = parser.parse_args()
    candidates = sorted(
        path for path in (ROOT / "build/mygo/windows-amd64").glob("*.exe")
        if not re.search(r"setup|installer|unins", path.name, re.IGNORECASE)
    )
    if len(candidates) != 1:
        raise RuntimeError(f"expected exactly one portable exe, found: {[path.name for path in candidates]}")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    executable = output / f"ecological-footprint-classroom-{args.version}-windows-amd64.exe"
    shutil.copy2(candidates[0], executable)
    digest = sha256(executable)
    checksum = output / (executable.name + ".sha256")
    checksum.write_text(f"{digest}  {executable.name}\n", encoding="ascii")
    assets = [executable, checksum]
    for source in sorted((ROOT / "courseware/sources").glob("*.pptx")):
        target = output / source.name
        shutil.copy2(source, target)
        assets.append(target)
    metadata = {
        "version": args.version,
        "upstreamVersion": args.upstream_version,
        "upstreamSha": args.upstream_sha,
        "platform": "windows-amd64",
        "runtime": "Microsoft Edge WebView2",
        "signed": False,
        "executable": executable.name,
        "sha256": digest,
        "assets": [path.name for path in assets],
    }
    metadata_path = output / "release-metadata.json"
    metadata_path.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    assets.append(metadata_path)
    print(json.dumps({"assets": [str(path) for path in assets], "metadata": metadata}, ensure_ascii=False))


if __name__ == "__main__":
    main()
