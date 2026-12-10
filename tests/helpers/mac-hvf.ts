import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

let cachedNoHvf: boolean | null = null;

/**
 * Returns true ONLY when running on a virtualized macOS CI runner (`UNSWITCH_CI_ALLOW_NO_HVF=1`)
 * where Apple Hypervisor.framework is not exposed (`kern.hv_support != 1` or QEMU `-accel hvf`
 * exits with `HV_UNSUPPORTED`). Never skips on real Macs, local runs, Linux, or Windows.
 */
export function isMacCiWithoutHvf(): boolean {
  if (process.platform !== "darwin" || process.env.UNSWITCH_CI_ALLOW_NO_HVF !== "1") {
    return false;
  }
  if (cachedNoHvf !== null) return cachedNoHvf;

  try {
    const hv = execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_support"], { encoding: "utf8" }).trim();
    if (hv !== "1") {
      cachedNoHvf = true;
      return true;
    }
  } catch {
    cachedNoHvf = true;
    return true;
  }

  // Some virtualized Apple Silicon runners advertise kern.hv_support=1 yet fail hv_vm_create()
  // with HV_UNSUPPORTED. Probe the bundled QEMU binary directly with -accel hvf.
  const bundledQemu = path.resolve("packaging/qemu/build/qemu/qemu-system-aarch64");
  if (fs.existsSync(bundledQemu)) {
    const probe = spawnSync(
      bundledQemu,
      ["-M", "virt", "-accel", "hvf", "-cpu", "host", "-display", "none", "-nographic", "-monitor", "none", "-device", "invalid-probe-dev"],
      { encoding: "utf8", timeout: 5_000 },
    );
    const combined = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`;
    if (combined.includes("HV_UNSUPPORTED")) {
      cachedNoHvf = true;
      return true;
    }
  }

  cachedNoHvf = false;
  return false;
}
