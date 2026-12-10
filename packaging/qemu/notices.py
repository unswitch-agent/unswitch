"""Collect redistribution notices from the verified QEMU and library sources."""

import json
import shutil
from pathlib import Path


def stage_notices(destination, qemu_source, source_url, origins):
    notices = destination / "notices"
    notices.mkdir(exist_ok=True)
    for filename in ("COPYING", "COPYING.LIB"):
        shutil.copyfile(qemu_source / filename, notices / ("QEMU-" + filename))
    for filename in ("COPYING", "COPYING.GPLv2", "COPYING.UBDL"):
        shutil.copyfile(qemu_source / "roms/ipxe" / filename, notices / ("iPXE-" + filename))
    shutil.copyfile(qemu_source / "pc-bios/README", notices / "firmware-README")
    (notices / "QEMU-source.txt").write_text(source_url + "\n")
    inventory = [
        "QEMU system emulator and efi-virtio.rom (iPXE)",
        f"Source for the packaged QEMU and its firmware: {source_url}",
        "Firmware provenance and upstream license notices: firmware-README, iPXE-COPYING*.",
        "QEMU notices: QEMU-COPYING and QEMU-COPYING.LIB.",
        "",
    ]
    recipes = Path(__file__).resolve().parent
    pins = json.loads((recipes / "dependencies.json").read_text())
    for filename in ("build.sh", "build-deps.sh", "dependencies.json"):
        shutil.copyfile(recipes / filename, notices / filename)
    native = (qemu_source.parent / "native").resolve(strict=True)
    dylib_metadata = {}
    for library, original in sorted(origins.items()):
        relative = original.relative_to(native)
        component = relative.parts[0]
        if len(relative.parts) != 3 or relative.parts[1] != "lib" or component not in pins:
            raise ValueError(f"Unrecognized QEMU library: {original}")
        pin = pins[component]
        source = qemu_source.parent / "source" / f"{component}-{pin['version']}"
        folder = notices / component
        folder.mkdir(exist_ok=True)
        for filename in pin["notices"]:
            shutil.copyfile(source / filename, folder / Path(filename).name)
        dylib_metadata[library] = {
            "component": component,
            **{key: pin[key] for key in ("version", "sourceUrl", "sourceSha256")},
        }
        inventory.extend([
            f"{library}: {component} {pin['version']}",
            f"Corresponding source: {pin['sourceUrl']}",
            f"Source archive SHA-256: {pin['sourceSha256']}",
            f"Upstream notices: {component}/. Build recipe: build.sh and build-deps.sh.",
            "",
        ])
    (notices / "THIRD_PARTY_NOTICES.txt").write_text("\n".join(inventory))
    return dylib_metadata
