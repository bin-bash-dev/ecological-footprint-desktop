#!/usr/bin/env python3
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
SEMVER = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")


def read_version(version_source, package_source):
    match = re.search(r"\bVERSION\s*=\s*['\"]([^'\"]+)['\"]", version_source)
    if not match:
        raise RuntimeError("upstream VERSION was not found")
    version = match.group(1)
    package_version = json.loads(package_source).get("version")
    if version != package_version:
        raise RuntimeError(f"upstream version mismatch: {version} != {package_version}")
    if not SEMVER.fullmatch(version):
        raise RuntimeError(f"unsupported upstream semantic version: {version}")
    return version


def semver_key(version):
    return tuple(int(part) for part in version.split("."))


def revision_for(candidate_version, locked_version, current_revision):
    if current_revision < 1:
        raise RuntimeError("desktop revision must be positive")
    if semver_key(candidate_version) < semver_key(locked_version):
        raise RuntimeError(f"upstream version downgrade is refused: {candidate_version} < {locked_version}")
    return 1 if candidate_version != locked_version else current_revision


def git(upstream, *arguments):
    return subprocess.check_output(["git", "-C", str(upstream), *arguments], text=True, encoding="utf-8").strip()


def version_at(upstream, revision):
    version_source = git(upstream, "show", f"{revision}:calculator/src/version.js")
    package_source = git(upstream, "show", f"{revision}:calculator/package.json")
    return read_version(version_source, package_source)


def release_exists(repo, tag):
    result = subprocess.run(["gh", "release", "view", tag, "--repo", repo, "--json", "url"], text=True, encoding="utf-8", stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode == 0:
        return True, json.loads(result.stdout)["url"]
    if "release not found" in result.stderr.lower() or "not found" in result.stderr.lower():
        return False, ""
    raise RuntimeError("could not query GitHub release: " + result.stderr.strip())


def write_outputs(values):
    print(json.dumps(values, ensure_ascii=False))
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8", newline="\n") as target:
            for key, value in values.items():
                if isinstance(value, bool):
                    value = "true" if value else "false"
                target.write(f"{key}={value}\n")


def check(args):
    upstream = args.root / "upstream/ecological-footprint"
    locked_version = version_at(upstream, "HEAD")
    candidate_sha = git(upstream, "ls-remote", "origin", "refs/heads/main").split()[0]
    git(upstream, "fetch", "--depth", "1", "origin", candidate_sha)
    candidate_version = version_at(upstream, candidate_sha)
    current_revision = int((args.root / "desktop-revision.txt").read_text(encoding="utf-8").strip())
    revision = revision_for(candidate_version, locked_version, current_revision)
    version = f"{candidate_version}-r{revision}"
    tag = "v" + version
    exists, url = release_exists(args.repo, tag)
    remote_tag = subprocess.check_output(["git", "ls-remote", "--tags", "origin", f"refs/tags/{tag}"], cwd=args.root, text=True, encoding="utf-8").strip()
    if exists and not remote_tag:
        raise RuntimeError(f"release exists without its immutable tag: {tag}")
    recovery = bool(remote_tag and not exists)
    values = {
        "build": not exists,
        "recovery": recovery,
        "tag": tag,
        "version": version,
        "upstream_version": candidate_version,
        "upstream_sha": candidate_sha,
        "revision": revision,
        "release_url": url,
    }
    write_outputs(values)


def write_revision(path, revision):
    current = int(path.read_text(encoding="utf-8").strip())
    if current != revision:
        path.write_text(f"{revision}\n", encoding="utf-8", newline="\n")


def materialize(args):
    upstream = args.root / "upstream/ecological-footprint"
    git(upstream, "fetch", "--depth", "1", "origin", args.upstream_sha)
    git(upstream, "checkout", "--detach", args.upstream_sha)
    candidate_version = version_at(upstream, "HEAD")
    if candidate_version != args.upstream_version:
        raise RuntimeError("materialized upstream version does not match the checked candidate")
    write_revision(args.root / "desktop-revision.txt", args.revision)


def main():
    parser = argparse.ArgumentParser(description="Check and materialize an immutable upstream-triggered desktop release")
    parser.add_argument("mode", choices=("check", "materialize"))
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--repo", default="bin-bash-dev/ecological-footprint-desktop")
    parser.add_argument("--upstream-sha")
    parser.add_argument("--upstream-version")
    parser.add_argument("--revision", type=int)
    args = parser.parse_args()
    if args.mode == "check":
        check(args)
    else:
        if not args.upstream_sha or not args.upstream_version or not args.revision:
            parser.error("materialize requires --upstream-sha, --upstream-version and --revision")
        materialize(args)


if __name__ == "__main__":
    main()
