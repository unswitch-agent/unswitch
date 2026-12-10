import { envName } from "./brand.ts";

export type HostPlatform = "darwin" | "win32" | "linux";

/**
 * Resolves the user's actual host operating system.
 * When Unswitch runs inside its managed `Unswitch` WSL 2 distro (or with the Windows host
 * bridge active), `process.platform` is `"linux"` while the desktop host is `"win32"`.
 */
export function detectHostPlatform(
  platform: string = typeof process !== "undefined" ? process.platform : "linux",
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): HostPlatform {
  const override = env[envName("HOST_PLATFORM")]?.trim();
  if (override === "darwin" || override === "win32" || override === "linux") {
    return override;
  }
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  if (platform === "linux" && (env.WSL_DISTRO_NAME === "Unswitch" || env[envName("WIN_HOST_BRIDGE")] === "1")) {
    return "win32";
  }
  return "linux";
}

/** Platform-appropriate CLI installation command for `agent-desktop`. */
export function defaultAgentDesktopInstallCommand(platform: string): string {
  return platform === "darwin"
    ? "brew install vercel-labs/tap/agent-desktop"
    : "npm install -g agent-desktop";
}
