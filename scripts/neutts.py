# [INPUT]: 固定版本的官方 wheel、获授权的两个 GGUF。
# [OUTPUT]: 生成各端共用的数据包。桌面另取当前平台的原生库。
# [POS]: 构建期读取已下载的权重。客户端不读取账号或令牌。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
from pathlib import Path
import argparse
import tarfile
import hashlib
import json
import os
import shutil
import tempfile
import urllib.request
import zipfile

CACHE = Path.home() / "Library/Caches/sip-build/neutts-2.0.1"
PACK = "NeuTTS-Mini-1.sipvoice"
PACK_SHA = "554a5b363beb5c7937691e5645939b93d84c1a37a0e50a91a8d0cbe3e8db802c"
WHEELS = {
    "macos": ("macosx_11_0_arm64", "70d7bbab02e3ddc6d646acc1afeb31b5015ab15a8fbcc936f87f1574d814b8dc"),
    "windows": ("win_amd64", "32365bbc0da068cff984c03591e3e5c38aeb89910306ea00002c4676917115b9"),
    "linux": ("manylinux_2_27_x86_64.manylinux_2_28_x86_64", "fcd679b7a0c96fd3c76f417a00dfbf998758d9ea111354b85f90563f12f3c3d9"),
    "linux-arm64": ("manylinux_2_27_aarch64.manylinux_2_28_aarch64", "0342b5bb11134322873d29cf8ab0f118139b65dd06a362fc28c40d9a77aa3dc7"),
}
MODELS = {
    "neutts-backbone-q8_0.gguf": "03385d49ed39ff33cb560cb996b4d687c2bd504d9f9cc4bc1e829ee6deb7c119",
    "neutts-decoder-q8_0.gguf": "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d",
}


def checked(file, sha):
    if hashlib.sha256(file.read_bytes()).hexdigest() != sha:
        raise ValueError(f"摘要不符 {file.name}")
    return file


def wheel(target):
    platform, sha = WHEELS[target]
    name = f"neutts-2.0.1-py3-none-{platform}.whl"
    cache = CACHE / name
    if not cache.exists():
        CACHE.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen("https://pypi.org/pypi/neutts/2.0.1/json", timeout=30) as r:
            url = next(x["url"] for x in json.load(r)["urls"] if x["filename"] == name)
        if not url.startswith("https://files.pythonhosted.org/"):
            raise ValueError("不是官方文件源")
        with tempfile.TemporaryDirectory(dir=CACHE) as temp:
            tmp = Path(temp)/name
            with urllib.request.urlopen(url, timeout=90) as r, tmp.open("wb") as f:
                shutil.copyfileobj(r, f)
            checked(tmp, sha).replace(cache)
    return zipfile.ZipFile(checked(cache, sha))


def pack(models, output):
    # 固定时间、顺序和存储方式，使授权用户能独立复现同一摘要。
    files = {name: checked(models/name, sha).read_bytes() for name,sha in MODELS.items()}
    for name in ("LICENSE", "THIRD_PARTY_NOTICES.md"):
        files["model/"+name] = (models/name).read_bytes()
    with wheel("macos") as z:
        for name in z.namelist():
            if name.startswith(("neutts/neutts-data/", "neutts/voices/")) or "/licenses/" in name:
                if not name.endswith("/"):
                    files[name.split("/",1)[1]] = z.read(name)
    with zipfile.ZipFile(output, "w") as z:
        for name, content in sorted(files.items()):
            meta = zipfile.ZipInfo(name)
            meta.create_system = 3
            meta.external_attr = 0o100644 << 16
            z.writestr(meta, content)
    checked(output, PACK_SHA)
    print(output, output.stat().st_size, PACK_SHA)


def stage(target, dest, resources=None):
    resources = resources or dest
    dest.mkdir(parents=True, exist_ok=True)
    name = {"macos": "libneutts.dylib", "windows": "neutts.dll"}.get(target, "libneutts.so")
    with wheel(target) as z:
        (dest/name).write_bytes(z.read("neutts/"+name))
        for entry in z.namelist():
            if "/licenses/" in entry and not entry.endswith("/"):
                path = resources/"NeuTTS"/entry.split("/licenses/", 1)[1]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(z.read(entry))
    if os.getenv("SIP_NEUTTS_PACK"):
        data = checked(Path(os.environ["SIP_NEUTTS_PACK"]), PACK_SHA)
        shutil.copyfile(data, resources/PACK)
    return dest/name


def inject(archive):
    # 只处理本次工具链生成的归档。在计算安装包摘要之前加入运行库。
    if archive.is_dir():
        exe, = (p for p in archive.rglob("Sip") if p.is_file() and not p.is_symlink())
        stage("linux", exe.parent)
        return
    with tempfile.TemporaryDirectory(dir=archive.parent) as tmp:
        root = Path(tmp)
        if archive.suffix == ".zip":
            stage("windows", root)
            with zipfile.ZipFile(archive, "a", compression=zipfile.ZIP_DEFLATED) as z:
                exe, = (Path(n) for n in z.namelist() if Path(n).name.lower() == "sip.exe")
                for file in sorted(root.rglob("*")):
                    if file.is_file():
                        z.write(file, (exe.parent/file.relative_to(root)).as_posix())
        else:
            with tarfile.open(archive, "r:gz") as z:
                z.extractall(root, filter="data")
            if not (root/"Sip/Sip").is_file():
                raise ValueError("缺少 Sip/Sip")
            stage("linux", root/"Sip")
            with tarfile.open(root/"new.tar.gz", "w:gz") as z:
                z.add(root/"Sip", arcname="Sip")
            (root/"new.tar.gz").replace(archive)


if __name__ == "__main__":
    p=argparse.ArgumentParser()
    p.add_argument("models", type=Path, nargs="?")
    p.add_argument("--inject", type=Path)
    p.add_argument("--out", type=Path, default=Path(PACK))
    args=p.parse_args()
    if args.inject:
        inject(args.inject)
    elif args.models:
        pack(args.models, args.out)
    else:
        p.error("请指定本机模型目录或 --inject")
