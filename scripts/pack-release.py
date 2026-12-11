#!/usr/bin/env python3
import json, os, tarfile, zipfile
from datetime import date
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parent = root.parent
out_dir = parent / "pi-poke-release"
out_dir.mkdir(exist_ok=True)
version = json.loads((root / "package.json").read_text())["version"]
stamp = date.today().isoformat()
tgz = out_dir / f"pi-poke-style-{version}-{stamp}.tgz"
zip_path = out_dir / f"pi-poke-style-{version}-{stamp}.zip"

SKIP_DIRS = {".git", "node_modules", ".pi-vendor", "integrations", "dist", "build", "coverage"}

def should_skip(path: Path) -> bool:
    return any(part in SKIP_DIRS for part in path.parts)

with tarfile.open(tgz, "w:gz") as tar:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith('.pi')]
        for name in filenames:
            path = Path(dirpath) / name
            if should_skip(path.relative_to(root)):
                continue
            if name in ("package-lock.json",):
                continue
            arc = Path("pi-poke-style") / path.relative_to(root)
            tar.add(path, arcname=str(arc))

with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith('.pi')]
        for name in filenames:
            path = Path(dirpath) / name
            if should_skip(path.relative_to(root)):
                continue
            if name in ("package-lock.json",):
                continue
            arc = Path("pi-poke-style") / path.relative_to(root)
            z.write(path, arcname=str(arc))

print("wrote", tgz)
print("wrote", zip_path)
