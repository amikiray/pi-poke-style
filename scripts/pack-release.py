#!/usr/bin/env python3
import os, tarfile, zipfile
from datetime import date
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parent = root.parent
out_dir = parent / "pi-poke-release"
out_dir.mkdir(exist_ok=True)
stamp = date.today().isoformat()
tgz = out_dir / f"pi-poke-style-0.1.0-{stamp}.tgz"
zip_path = out_dir / f"pi-poke-style-0.1.0-{stamp}.zip"

def skip(name: str) -> bool:
    parts = Path(name).parts
    return "node_modules" in parts or ".git" in parts

with tarfile.open(tgz, "w:gz") as tar:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules")]
        for name in filenames:
            path = Path(dirpath) / name
            arc = Path("pi-poke-style") / path.relative_to(root)
            tar.add(path, arcname=str(arc))

with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules")]
        for name in filenames:
            path = Path(dirpath) / name
            arc = Path("pi-poke-style") / path.relative_to(root)
            z.write(path, arcname=str(arc))

print("wrote", tgz)
print("wrote", zip_path)
