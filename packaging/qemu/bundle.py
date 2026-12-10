"""Relocate the native QEMU executable and its dynamic libraries into one directory and emit release.json."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

from notices import stage_notices


def run(*args):
    return subprocess.check_output(args, text=True)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def stage(source, destination):
    shutil.copyfile(source, destination)
    destination.chmod(0o755)
    # Rewriting Mach-O load commands invalidates any existing signature.
    subprocess.run(["codesign", "--remove-signature", destination], capture_output=True)
    libs = run("otool", "-L", source).splitlines()[1:]
    for entry in libs:
        ref = entry.strip().split(" (compatibility version", 1)[0]
        if ref.startswith(("/System/Library/", "/usr/lib/")):
            continue
        original = Path(ref)
        if not original.is_absolute():
            raise ValueError("Unresolved library install name: " + ref)
        resolved = original.resolve(strict=True)
        name = original.name
        if name in origins and resolved != origins[name]:
            raise ValueError("Conflicting library install names: " + name)
        if name not in origins:
            origins[name] = resolved
            original_hashes[name] = sha256_file(resolved)
            stage(resolved, output / name)
        if destination.name == name:
            run("install_name_tool", "-id", "@loader_path/" + name, destination)
        else:
            run("install_name_tool", "-change", ref, "@loader_path/" + name, destination)


source, output, qemu_source = map(Path, sys.argv[1:4])
source_url = sys.argv[4]
qemu_version = sys.argv[5] if len(sys.argv) > 5 else ""
tarball_sha256 = sys.argv[6] if len(sys.argv) > 6 else ""
minos = sys.argv[7] if len(sys.argv) > 7 else ""

output.mkdir(parents=True, exist_ok=True)
origins = {}
original_hashes = {}
stage(source.resolve(strict=True), output / "qemu-system-aarch64")
qemu_bytes = (output / "qemu-system-aarch64").read_bytes()
if b"/usr/local/share/qemu" not in qemu_bytes or b"/opt/homebrew/share/qemu" in qemu_bytes:
    raise ValueError(
        "qemu-system-aarch64 datadir does not match qemu-bundle/usr/local/share/qemu "
        "(ensure configure passes --prefix=/usr/local)"
    )
for library in sorted(output.glob("*.dylib")):
    # The unguarded GLib call would crash on macOS versions that predate pipe2.
    if library.name.startswith("libglib-") and int(minos.split(".")[0]) < 27 and "_pipe2" in run("nm", "-u", library).split():
        raise ValueError("GLib references pipe2 on a deployment target older than macOS 27")
    run("codesign", "--force", "--sign", "-", library)
run("codesign", "--force", "--sign", "-", "--entitlements",
    Path(__file__).with_name("qemu.entitlements"), output / "qemu-system-aarch64")

dylib_meta = stage_notices(output, qemu_source, source_url, origins)

# Emit a release manifest covering build scripts, QEMU version/tarball SHA, relocated source-built libraries,
# and per-file SHA-256 digests so packaging/mac/build.sh verifies parity before signing (F17, F104).
here = Path(__file__).resolve().parent
script_names = ["build.sh", "build-deps.sh", "dependencies.json", "bundle.py", "notices.py", "qemu.entitlements"]
scripts = {name: sha256_file(here / name) for name in script_names}

sums = {}
for item in sorted(output.rglob("*")):
    if item.is_symlink():
        raise ValueError(f"Unexpected symlink in QEMU bundle: {item}")
    if item.is_file() and item.name != "release.json":
        rel = item.relative_to(output).as_posix()
        sums[rel] = sha256_file(item)

dylibs = {}
for name, meta in sorted(dylib_meta.items()):
    dylibs[name] = {
        **meta,
        "originalSha256": original_hashes[name],
        "sha256": sums[name],
    }

manifest = {
    "version": qemu_version,
    "sourceUrl": source_url,
    "tarballSha256": tarball_sha256.lower(),
    "minos": minos,
    "scripts": scripts,
    "dylibs": dylibs,
    "sums": sums,
}
(output / "release.json").write_text(json.dumps(manifest, indent=2) + "\n")
