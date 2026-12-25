#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TOOLS = {
    "libreoffice": {
        "url": "https://download.documentfoundation.org/libreoffice/stable/26.8.4/win/x86_64/LibreOffice_26.8.4_Win_x86-64.msi",
        "sha256": "ee44cbdb322e78eb730ccc4f6a3363443f71918b8ac7970dd3297a44da4588db",
        "archive": "libreoffice.msi",
        "binary": "program/soffice.exe",
    },
    "poppler": {
        "url": "https://github.com/oschwartz10612/poppler-windows/releases/download/v26.09.0-0/Release-26.09.0-0.zip",
        "sha256": "7a6f256a0ddf7536182246a5733331bf4677cbcc34f4663774947ad34556c8d0",
        "archive": "poppler.zip",
        "binary": "poppler-26.09.0/Library/bin/pdftocairo.exe",
    },
   "libwebp": {
        "url": "https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-1.6.0-windows-x64.zip",
        "sha256": "48886f506b21f62e4661f0f4cbfca19800897c385128e8902542d29a950c93f1",
        "archive": "libwebp.zip",
       "binary": "libwebp-1.6.0-windows-x64/bin/cwebp.exe",
   },
    "ffmpeg": {
        "url": "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-full_build.zip",
        "sha256": "f9a83be8f97b8989a223a15e4af234accd0842bacf7c126af5a3aae759785e48",
        "archive": "ffmpeg.zip",
        "binary": "ffmpeg-9.1-full_build/bin/ffmpeg.exe",
    },
}

NOTO_FONT = {
    "url": "https://raw.githubusercontent.com/google/fonts/main/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf",
    "sha256": "a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da",
}


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(url, destination, expected):
    if destination.exists() and sha256(destination) == expected:
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": "ecological-footprint-desktop-build"})
    with urllib.request.urlopen(request, timeout=120) as response, destination.open("wb") as target:
        shutil.copyfileobj(response, target, 1024 * 1024)
    actual = sha256(destination)
    if actual != expected:
        raise RuntimeError(f"SHA-256 mismatch for {url}: {actual} != {expected}")


def extract_zip(archive, destination):
    destination.mkdir(parents=True, exist_ok=True)
    root = destination.resolve()
    with zipfile.ZipFile(archive) as bundle:
        for member in bundle.infolist():
            target = destination / member.filename
            resolved = target.resolve()
            if resolved != root and root not in resolved.parents:
                raise RuntimeError(f"archive member escapes destination: {member.filename}")
            if (member.external_attr >> 16) & 0o120000 == 0o120000:
                raise RuntimeError(f"archive symlinks are not accepted: {member.filename}")
        bundle.extractall(destination)


def install_noto_font(downloads):
    archive = downloads / "NotoSansSC.ttf"
    download(NOTO_FONT["url"], archive, NOTO_FONT["sha256"])
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA is required for per-user font installation")
    import ctypes
    import winreg

    target = Path(local_app_data) / "Microsoft/Windows/Fonts/NotoSansSC.ttf"
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists() or sha256(target) != NOTO_FONT["sha256"]:
        shutil.copy2(archive, target)
    key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts")
    with key:
        winreg.SetValueEx(key, "Noto Sans SC (TrueType)", 0, winreg.REG_SZ, str(target))
    if ctypes.windll.gdi32.AddFontResourceW(str(target)) < 1:
        raise RuntimeError(f"AddFontResourceW failed for {target}")
    return str(target)


def main():
    parser = argparse.ArgumentParser(description="Install hash-pinned portable courseware build tools")
    parser.add_argument("--destination", type=Path, default=ROOT / "build/tools")
    args = parser.parse_args()
    if os.name != "nt":
        raise RuntimeError("the portable courseware tool bundle currently targets Windows build runners")
    destination = args.destination.resolve()
    downloads = destination / "downloads"
    result = {}
    for name, specification in TOOLS.items():
        archive = downloads / specification["archive"]
        download(specification["url"], archive, specification["sha256"])
        tool_root = destination / name
        binary = tool_root / specification["binary"]
        if not binary.exists():
            if archive.suffix == ".zip":
                extract_zip(archive, tool_root)
            else:
                tool_root.mkdir(parents=True, exist_ok=True)
                subprocess.run([
                    "msiexec.exe", "/a", str(archive), "/qn", f"TARGETDIR={tool_root}",
                ], check=True)
        if not binary.exists():
            raise RuntimeError(f"expected tool was not installed: {binary}")
        if name == "ffmpeg" and not (binary.parent / "ffprobe.exe").exists():
            raise RuntimeError(f"ffprobe.exe is missing beside {binary}")
        result[name] = str(binary)
    result["notoSansSC"] = install_noto_font(downloads)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
