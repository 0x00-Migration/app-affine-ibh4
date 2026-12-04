#!/usr/bin/env python3
"""构建 AFFiNE 迁移应用的 linux/amd64 运行时（必须在 Linux x86_64 上运行）。

组成（全部固定版本）：
  - AFFiNE 0.27.4（ghcr.io/toeverything/affine:0.27.4，含 Node、前端静态资源与 Rust N-API 扩展）
  - PostgreSQL 17.12（源码构建，含 pgvector 0.8.7）
  - Redis 7.4.12（源码构建，MALLOC=libc）

输出：
  public/runtime/rootfs.tar.gz
  public/runtime/manifest.json

依赖：Python 标准库 + curl/tar/make/gcc（ubuntu-24.04 自带，另需 bison/flex）。

如果本机已有一份可用的运行时目录，可用 AFFINE_ROOTFS_SRC 指向它，
跳过下载与编译，直接打包（便于离线 / CI 复用缓存）：

  AFFINE_ROOTFS_SRC=/path/to/rootfs python3 scripts/fetch-runtime.py
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

AFFINE_VERSION = "0.27.4"
PG_VERSION = "17.12"
REDIS_VERSION = "7.4.12"
PGVECTOR_VERSION = "0.8.7"

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path(os.environ.get("AFFINE_RUNTIME_CACHE", ROOT / ".cache" / "runtime")).resolve()
BLOBS = CACHE / "blobs"
BUILD = CACHE / "build"
ROOTFS = CACHE / "rootfs"
OUT = ROOT / "public" / "runtime"
GHCR = "https://ghcr.io"
REPO = "toeverything/affine"


def log(message: str) -> None:
    print(f"[affine-runtime] {message}", flush=True)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def http(url: str, headers: dict[str, str] | None = None, timeout: int = 300):
    request = urllib.request.Request(url, headers=headers or {})
    return urllib.request.urlopen(request, timeout=timeout)


def curl(url: str, dest: Path, headers: dict[str, str] | None = None, attempts: int = 12) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0:
        return
    tmp = dest.with_suffix(dest.suffix + ".part")
    for attempt in range(1, attempts + 1):
        try:
            with http(url, headers) as response, open(tmp, "wb") as output:
                shutil.copyfileobj(response, output, 1 << 20)
            tmp.rename(dest)
            return
        except Exception as error:  # noqa: BLE001
            log(f"下载失败（{attempt}/{attempts}）：{url}：{error}")
            tmp.unlink(missing_ok=True)
    raise SystemExit(f"无法下载 {url}")


def ghcr_token() -> str:
    with http(f"{GHCR}/token?service=ghcr.io&scope=repository:{REPO}:pull") as response:
        return json.load(response)["token"]


def registry_manifest() -> tuple[str, dict, list[dict]]:
    token = ghcr_token()
    accept = (
        "application/vnd.oci.image.index.v1+json,"
        "application/vnd.oci.image.manifest.v1+json,"
        "application/vnd.docker.distribution.manifest.v2+json,"
        "application/vnd.docker.distribution.manifest.list.v2+json"
    )
    headers = {"Authorization": f"Bearer {token}", "Accept": accept}
    with http(f"{GHCR}/v2/{REPO}/manifests/{AFFINE_VERSION}", headers) as response:
        index = json.load(response)
    if "manifests" in index:
        amd64 = next(item for item in index["manifests"] if item.get("platform", {}).get("architecture") == "amd64")
        with http(f"{GHCR}/v2/{REPO}/manifests/{amd64['digest']}", headers) as response:
            manifest = json.load(response)
    else:
        manifest = index
    return token, manifest, manifest.get("layers", [])


def registry_blob(token: str, digest: str) -> Path:
    dest = BLOBS / digest.replace(":", "_")
    curl(f"{GHCR}/v2/{REPO}/blobs/{digest}", dest, {"Authorization": f"Bearer {token}"})
    return dest


def _target(root: Path, name: str) -> Path | None:
    name = name.lstrip("./")
    if not name or name == ".":
        return None
    base = os.path.abspath(root)
    path = os.path.normpath(os.path.join(base, name))
    if path != base and not path.startswith(base + os.sep):
        raise SystemExit("bad path " + name)
    return Path(path)


def _rm(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISDIR(info.st_mode):
        shutil.rmtree(path, ignore_errors=True)
    else:
        path.unlink(missing_ok=True)


def extract_layer(blob: Path, root: Path) -> None:
    with tarfile.open(blob, "r:*") as tar:
        members = tar.getmembers()
        for member in members:
            base = os.path.basename(member.name)
            if base == ".wh..wh..opq":
                directory = _target(root, os.path.dirname(member.name))
                if directory and directory.is_dir():
                    for child in directory.iterdir():
                        _rm(child)
            elif base.startswith(".wh."):
                victim = _target(root, os.path.join(os.path.dirname(member.name), base[4:]))
                if victim:
                    _rm(victim)
        for member in members:
            base = os.path.basename(member.name)
            if base.startswith(".wh."):
                continue
            dest = _target(root, member.name)
            if dest is None:
                continue
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif member.issym():
                dest.parent.mkdir(parents=True, exist_ok=True)
                _rm(dest)
                try:
                    os.symlink(member.linkname, dest)
                except FileExistsError:
                    pass
            elif member.islnk():
                dest.parent.mkdir(parents=True, exist_ok=True)
                _rm(dest)
                try:
                    os.link(_target(root, member.linkname), dest)
                except (FileNotFoundError, FileExistsError):
                    pass
            elif member.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                _rm(dest)
                source = tar.extractfile(member)
                if source is None:
                    continue
                with open(dest, "wb") as output:
                    shutil.copyfileobj(source, output, 1 << 20)
                os.chmod(dest, (member.mode & 0o777) | 0o600)


def layer_marker(digest: str) -> Path:
    return CACHE / "layers" / digest.replace(":", "_")


def extract_affine() -> dict:
    ROOTFS.mkdir(parents=True, exist_ok=True)
    BLOBS.mkdir(parents=True, exist_ok=True)
    token, manifest, layers = registry_manifest()
    for layer in layers:
        digest = layer["digest"]
        marker = layer_marker(digest)
        if marker.exists():
            continue
        blob = registry_blob(token, digest)
        log(f"解包层 {digest[:19]}…")
        extract_layer(blob, ROOTFS)
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text("ok\n")
    app = ROOTFS / "app" / "dist" / "main.js"
    if not app.exists():
        raise SystemExit("AFFiNE 镜像里找不到 /app/dist/main.js")
    return manifest


def build_postgres() -> None:
    tar_path = CACHE / "src" / f"postgresql-{PG_VERSION}.tar.gz"
    curl(f"https://ftp.postgresql.org/pub/source/v{PG_VERSION}/postgresql-{PG_VERSION}.tar.gz", tar_path)
    src = BUILD / f"postgresql-{PG_VERSION}"
    prefix = ROOTFS / "postgres"
    if not (prefix / "bin" / "postgres").exists():
        if src.exists():
            shutil.rmtree(src)
        BUILD.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tar_path) as tar:
            tar.extractall(BUILD)
        subprocess.run(
            [
                "./configure",
                f"--prefix={prefix}",
                "--without-readline",
                "--without-zlib",
                "--without-icu",
                "--without-lz4",
                "--without-zstd",
                "--disable-nls",
            ],
            cwd=src,
            check=True,
        )
        subprocess.run(["make", f"-j{os.cpu_count() or 4}"], cwd=src, check=True)
        subprocess.run(["make", "install"], cwd=src, check=True)


def build_pgvector() -> None:
    tar_path = CACHE / "src" / f"pgvector-{PGVECTOR_VERSION}.tar.gz"
    curl(f"https://github.com/pgvector/pgvector/archive/refs/tags/v{PGVECTOR_VERSION}.tar.gz", tar_path)
    src = BUILD / f"pgvector-{PGVECTOR_VERSION}"
    if not src.exists():
        BUILD.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tar_path) as tar:
            tar.extractall(BUILD)
    prefix = ROOTFS / "postgres"
    subprocess.run(
        ["make", "install", f"PG_CONFIG={prefix / 'bin' / 'pg_config'}"],
        cwd=src,
        check=True,
    )


def build_redis() -> None:
    tar_path = CACHE / "src" / f"redis-{REDIS_VERSION}.tar.gz"
    curl(f"https://download.redis.io/releases/redis-{REDIS_VERSION}.tar.gz", tar_path)
    src = BUILD / f"redis-{REDIS_VERSION}"
    dest = ROOTFS / "redis"
    if not (dest / "redis-server").exists():
        if src.exists():
            shutil.rmtree(src)
        BUILD.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tar_path) as tar:
            tar.extractall(BUILD)
        subprocess.run(["make", f"-j{os.cpu_count() or 4}", "MALLOC=libc", "BUILD_TLS=no"], cwd=src, check=True)
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src / "src" / "redis-server", dest / "redis-server")
        shutil.copy2(src / "src" / "redis-cli", dest / "redis-cli")


def trim() -> None:
    # 静态资源里的 source map 不参与运行
    for path in (ROOTFS / "app" / "static").rglob("*.map"):
        path.unlink(missing_ok=True)
    # 镜像里的构建缓存与文档
    for relative in ["app/.git", "app/packages", "app/node_modules/.cache"]:
        shutil.rmtree(ROOTFS / relative, ignore_errors=True)


def pack() -> tuple[int, str]:
    OUT.mkdir(parents=True, exist_ok=True)
    target = OUT / "rootfs.tar.gz"
    tmp = target.with_suffix(".tar.gz.part")
    log("打包 rootfs.tar.gz（约 1–3 分钟）…")
    with open(tmp, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for dirpath, dirnames, filenames in os.walk(ROOTFS):
                rel_dir = os.path.relpath(dirpath, ROOTFS)
                if rel_dir == ".":
                    rel_dir = ""
                links = sorted(name for name in dirnames if os.path.islink(os.path.join(dirpath, name)))
                dirnames[:] = sorted(name for name in dirnames if name not in links)
                names = [os.path.join(rel_dir, name) if rel_dir else name for name in links]
                names += [os.path.join(rel_dir, name) if rel_dir else name for name in sorted(filenames)]
                if rel_dir:
                    names.insert(0, rel_dir)
                for name in names:
                    full = ROOTFS / name
                    info = tar.gettarinfo(str(full), arcname=name)
                    info.uid = info.gid = 0
                    info.uname = info.gname = "root"
                    info.mtime = 1700000000
                    if info.isreg():
                        with open(full, "rb") as handle:
                            tar.addfile(info, handle)
                    else:
                        tar.addfile(info)
    tmp.rename(target)
    return target.stat().st_size, sha256(target)


def main() -> int:
    if sys.platform != "linux" or os.uname().machine not in ("x86_64", "amd64"):
        raise SystemExit("必须在 Linux x86_64 上运行")

    source = os.environ.get("AFFINE_ROOTFS_SRC")
    manifest = None
    if source:
        global ROOTFS
        ROOTFS = Path(source).resolve()
        if not (ROOTFS / "app" / "dist" / "main.js").exists():
            raise SystemExit(f"AFFINE_ROOTFS_SRC 不像 AFFiNE 运行时：{ROOTFS}")
        log(f"复用已有运行时：{ROOTFS}")
    else:
        log(f"拉取 AFFiNE {AFFINE_VERSION}")
        manifest = extract_affine()

        log(f"构建 PostgreSQL {PG_VERSION}")
        build_postgres()
        log(f"构建 pgvector {PGVECTOR_VERSION}")
        build_pgvector()
        log(f"构建 Redis {REDIS_VERSION}")
        build_redis()

        trim()
    size, digest = pack()
    manifest_data = {
        "app": "affine",
        "affineVersion": AFFINE_VERSION,
        "postgres": PG_VERSION,
        "pgvector": PGVECTOR_VERSION,
        "redis": REDIS_VERSION,
        "imageConfig": (manifest or {}).get("config", {}).get("digest"),
        "rootfsBytes": sum(path.stat().st_size for path in ROOTFS.rglob("*") if path.is_file()),
        "archiveBytes": size,
        "archiveSha256": digest,
        "node": subprocess.run(
            [str(ROOTFS / "usr" / "local" / "bin" / "node"), "--version"],
            capture_output=True,
            text=True,
            check=False,
        ).stdout.strip(),
        "nativeExtension": "app/dist/server-native.x64.node",
    }
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "manifest.json").write_text(json.dumps(manifest_data, indent=2) + "\n")
    log(f"完成：{OUT / 'rootfs.tar.gz'}（{size / 1048576:.0f} MB）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
