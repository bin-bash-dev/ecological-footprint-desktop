#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
TRACKING_FILE = ".desktop-files.json"


def javascript_value(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")


def assert_safe_output(root, output):
    root = root.resolve()
    current = output
    while True:
        if current.exists() and current.is_symlink():
            raise RuntimeError(f"refusing to prepare through a symlink: {current}")
        if current == root or current.parent == current:
            break
        current = current.parent
    resolved = output.resolve()
    if resolved == root or root not in resolved.parents:
        raise RuntimeError(f"output must be inside {root}: {output}")


def clean_tracked_files(output):
    tracking = output / TRACKING_FILE
    if not tracking.exists():
        return
    files = json.loads(tracking.read_text(encoding="utf-8"))
    directories = set()
    for relative in files:
        target = output / relative
        if output.resolve() not in target.resolve().parents:
            raise RuntimeError(f"tracked file escapes output: {relative}")
        if target.is_file() or target.is_symlink():
            target.unlink()
        parent = target.parent
        while parent != output and output in parent.parents:
            directories.add(parent)
            parent = parent.parent
    for directory in sorted(directories, key=lambda path: len(path.parts), reverse=True):
        try:
            directory.rmdir()
        except OSError:
            pass
    tracking.unlink()


def copy_file(source, destination, output, written):
    if source.is_symlink():
        raise RuntimeError(f"symlink sources are not supported: {source}")
    ensure_safe_destination(destination, output)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    written.add(destination.relative_to(output).as_posix())


def ensure_safe_destination(destination, output):
    current = destination
    while current != output and output in current.parents:
        if current.exists() and current.is_symlink():
            raise RuntimeError(f"refusing to write through a symlink: {current}")
        current = current.parent


def copy_tree(source, destination, output, written, excluded_directories=None, excluded_files=None):
    excluded = excluded_directories or set()
    excluded_names = excluded_files or set()
    for current, directories, files in os.walk(source, followlinks=False):
        current_path = Path(current)
        directories[:] = sorted(
            name for name in directories
            if name not in excluded and not (current_path / name).is_symlink()
        )
        for name in sorted(files):
            if name in excluded_names:
                continue
            source_file = current_path / name
            relative = source_file.relative_to(source)
            copy_file(source_file, destination / relative, output, written)


def write_text(path, content, output, written):
    ensure_safe_destination(path, output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8", newline="\n")
    written.add(path.relative_to(output).as_posix())


def upstream_metadata(upstream, revision_file):
    package = json.loads((upstream / "calculator/package.json").read_text(encoding="utf-8"))
    version_source = (upstream / "calculator/src/version.js").read_text(encoding="utf-8")
    match = re.search(r"\bVERSION\s*=\s*['\"]([^'\"]+)['\"]", version_source)
    if not match:
        raise RuntimeError("upstream VERSION was not found")
    version = match.group(1)
    if package.get("version") != version:
        raise RuntimeError(f"upstream version mismatch: {version} != {package.get('version')}")
    if not re.fullmatch(r"0|[1-9]\d*|(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", version):
        raise RuntimeError(f"unsupported upstream semantic version: {version}")
    revision = int(revision_file.read_text(encoding="utf-8").strip())
    if revision < 1:
        raise RuntimeError("desktop revision must be a positive integer")
    sha = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True, encoding="utf-8").strip()
    return {
        "version": f"{version}-r{revision}",
        "revision": revision,
        "upstreamVersion": version,
        "upstreamSha": sha,
    }


def inject_bridge(index_path, output, written):
    content = index_path.read_text(encoding="utf-8")
    if content.count("</head>") != 1 or content.count("</body>") != 1:
        raise RuntimeError("calculator index does not have the expected head/body markers")
    content = content.replace("</head>", '  <link rel="stylesheet" href="../desktop-bridge.css">\n</head>', 1)
    content = content.replace("</body>", '<script src="../desktop-bridge.js"></script>\n</body>', 1)
    write_text(index_path, content, output, written)


def main():
    parser = argparse.ArgumentParser(description="Stage the MyGo frontend without changing the upstream submodule")
    parser.add_argument("--output", type=Path, default=ROOT / "build/frontend")
    parser.add_argument("--skip-courseware", action="store_true")
    parser.add_argument("--renderer", choices=("auto", "powerpoint", "libreoffice"), default="auto")
    args = parser.parse_args()
    upstream = ROOT / "upstream/ecological-footprint"
    web = ROOT / "web"
    courseware = ROOT / "build/courseware"
    output = args.output if args.output.is_absolute() else ROOT / args.output
    assert_safe_output(ROOT, output)
    metadata = upstream_metadata(upstream, ROOT / "desktop-revision.txt")
    if not args.skip_courseware:
        subprocess.run([
            sys.executable, str(ROOT / "scripts/courseware_build.py"),
            "--catalog", str(ROOT / "courseware/catalog.json"),
            "--output", str(courseware),
            "--renderer", args.renderer,
        ], check=True)
    output.mkdir(parents=True, exist_ok=True)
    clean_tracked_files(output)
    written = set()
    copy_tree(upstream / "calculator", output / "calculator", output, written, {"tests", "tools", "screenshots", "__pycache__"})
    if web.exists():
        copy_tree(web, output, output, written, {"tests", "artifacts", "__pycache__"})
    else:
        write_text(output / "index.html", "<!doctype html><meta charset=\"utf-8\"><title>生态足迹课堂</title><p>前端尚未生成。</p>\n", output, written)
    if args.skip_courseware:
        empty_catalog = "(function(root){root.EFDesktop=root.EFDesktop||{};root.EFDesktop.catalog={schema:1,decks:[]};})(window);\n"
        write_text(output / "courseware/catalog.js", empty_catalog, output, written)
    else:
        copy_tree(courseware, output / "courseware", output, written, excluded_files={"_build-manifest.json", "build-report.json"})
    inject_bridge(output / "calculator/index.html", output, written)
    build_script = "(function(root){root.EFDesktop=root.EFDesktop||{};root.EFDesktop.build=" + javascript_value(metadata) + ";})(window);\n"
    write_text(output / "desktop-version.js", build_script, output, written)
    for name in ("LICENSE", "LICENSE-CC-BY-SA-4.0"):
        source = upstream / name
        if source.exists():
            copy_file(source, output / "notices" / name, output, written)
    copy_file(ROOT / "LICENSE", output / "notices/DESKTOP-LICENSE", output, written)
    if (ROOT / "licenses").exists():
        copy_tree(ROOT / "licenses", output / "notices/third-party", output, written)
    tracking = output / TRACKING_FILE
    tracking.write_text(json.dumps(sorted(written), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    digest = hashlib.sha256((output / "calculator/index.html").read_bytes()).hexdigest()[:12]
    print(json.dumps({"output": str(output), "files": len(written), "version": metadata["version"], "upstreamSha": metadata["upstreamSha"], "calculatorIndexSha256Prefix": digest}, ensure_ascii=False))


if __name__ == "__main__":
    main()
