// Broker RPC handlers for macOS UI helpers, desktop automation / observation controls,
// host folder & capability permissions, and sandbox status queries.

import path from "node:path";
import { envName, ownPorts } from "../../../shared/brand.ts";
import { detectHostPlatform } from "../../../shared/host-platform.ts";
import { locateAgentDesktopOnHost } from "../../desktop/agent-desktop-parse.ts";
import { validateLocalLlmUrl } from "../../desktop/guardrails.ts";
import { browse, browseRoot, verifyFolder } from "../../files/picker.ts";
import { guestAvailable } from "../../guest/launch.ts";
import { type AutostartDeps, readAutostart, setAutostart } from "../autostart.ts";
import { requireChildVolume } from "../child-volumes.ts";
import type { DesktopAuthority } from "../desktop-authority.ts";
import { desktopEraseFilter, eraseDesktopScopes } from "../desktop-state.ts";
import type { DesktopSettings, HostPermissions, ObserverPermissions } from "../host-permissions.ts";
import { detectLinuxDesktopSession } from "../linux-desktop.ts";
import type { LinuxWindowOpacityController } from "../linux-window-opacity.ts";
import { isMacAppAdHocSigned, openMacWindow } from "../mac-ui.ts";
import type { BrokerSpawner } from "../spawner.ts";
import type { WinHostBridge } from "../win-host-bridge.ts";
import type { WindowsFolders } from "../windows-folders.ts";

export interface DesktopRpcDeps {
  dataDir: string;
  /** Started by the installed launcher or CLI, not by `npm start`, a service or a container. */
  launched: boolean;
  hostPermissions: HostPermissions;
  desktopAuthority: DesktopAuthority;
  spawner: BrokerSpawner;
  winHostBridge?: WinHostBridge;
  windowsFolders?: WindowsFolders;
  linuxWindowOpacity?: LinuxWindowOpacityController;
  effectiveCapabilities: () => ReturnType<HostPermissions["capabilities"]["valueOf"]>;
}

export async function dispatchDesktopAndPermissionsRpc(
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  deps: DesktopRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (method) {
    case "mac.openWindow":
      return { handled: true, result: openMacWindow(params.destination) };
    case "mac.appSigningStatus":
      return { handled: true, result: { adHocSigned: await isMacAppAdHocSigned() } };
    case "agentDesktop.location":
      return {
        handled: true,
        result: deps.winHostBridge?.connected
          ? await deps.winHostBridge.locateAgentDesktop(process.env[envName("AGENT_DESKTOP_PATH")])
          : locateAgentDesktopOnHost(process.env[envName("AGENT_DESKTOP_PATH")]),
      };
    case "agentDesktop.hostStatus": {
      const platform = detectHostPlatform();
      return {
        handled: true,
        result: {
          platform,
          winBridge: {
            required: platform === "win32" && process.platform === "linux",
            connected: Boolean(deps.winHostBridge?.connected),
          },
          ...(platform === "linux" ? { linuxSession: detectLinuxDesktopSession() } : {}),
        },
      };
    }
    case "agentDesktop.setHotkey": {
      const active = params.active === true;
      if (active && !deps.hostPermissions.observerPolicy.prompt) {
        return { handled: true, result: { ready: false } };
      }
      return {
        handled: true,
        result: {
          ready: deps.winHostBridge?.connected
            ? await deps.winHostBridge.setHotkeyWatch(active, params.focusOnHotkey !== false)
            : false,
        },
      };
    }
    case "agentDesktop.focusApp": {
      if (!deps.hostPermissions.observerPolicy.prompt && !deps.hostPermissions.desktopEnabled) {
        return { handled: true, result: { focused: false } };
      }
      return {
        handled: true,
        result: {
          focused: deps.winHostBridge?.connected ? await deps.winHostBridge.focusUnswitch() : false,
        },
      };
    }
    case "agentDesktop.setOverlay": {
      const active = params.active === true;
      if (active && !deps.hostPermissions.observerPolicy.prompt && !deps.hostPermissions.desktopEnabled) {
        return { handled: true, result: { rendered: false } };
      }
      if (!deps.winHostBridge?.connected) return { handled: true, result: { rendered: false } };
      const pill = {
        active,
        label: typeof params.label === "string" ? params.label.slice(0, 120) : "",
        keyText: typeof params.keyText === "string" ? params.keyText.slice(0, 40) : "",
        hintText: typeof params.hintText === "string" ? params.hintText.slice(0, 80) : "",
      };
      const rendered = params.style === "liveDesktop"
        ? await deps.desktopAuthority.setWinLivePill(pill)
        : await deps.winHostBridge.setOverlayState({ ...pill, style: params.style === "computerUse" ? "computerUse" : "observation" });
      return { handled: true, result: { rendered } };
    }
    case "agentDesktop.setWindowOpacity": {
      const raw = typeof params.opacity === "number" && Number.isFinite(params.opacity) ? params.opacity : 1;
      const opacity = Math.max(0.2, Math.min(1, raw));
      if (opacity < 0.99 && !deps.hostPermissions.desktopEnabled) {
        return { handled: true, result: { applied: false } };
      }
      if (deps.winHostBridge?.connected) {
        const applied = await deps.winHostBridge.setWindowOpacity(opacity);
        return { handled: true, result: { applied } };
      }
      if (detectHostPlatform() === "linux" && deps.linuxWindowOpacity) {
        const applied = await deps.linuxWindowOpacity.setOpacity(opacity);
        return { handled: true, result: { applied } };
      }
      return { handled: true, result: { applied: false } };
    }
    case "agentDesktop.setObservationWatch": {
      const active = params.active === true;
      if (active && (!deps.hostPermissions.observerPolicy.prompt || !deps.desktopAuthority.hasActiveObservationScope())) {
        return { handled: true, result: { ready: false } };
      }
      if (!deps.winHostBridge?.connected) return { handled: true, result: { ready: false } };
      const extraBlocked = [
        ...deps.hostPermissions.desktopPolicy.blocked,
        ...(Array.isArray(params.extraBlocked) ? params.extraBlocked.filter((v): v is string => typeof v === "string") : []),
      ];
      const ready = await deps.winHostBridge.setObservationWatch({
        active,
        shareTypedContext: params.shareTypedContext === true && deps.hostPermissions.observerPolicy.typed,
        extraBlocked,
        ownPorts: [...ownPorts()],
      });
      return { handled: true, result: { ready } };
    }
    case "agentDesktop.captureWindow": {
      if (
        !deps.hostPermissions.observerPolicy.prompt ||
        !deps.desktopAuthority.hasActiveObservationScope() ||
        !deps.winHostBridge?.connected
      ) {
        return { handled: true, result: { ok: false, reason: "disabled-or-unarmed" } };
      }
      const extraBlocked = [
        ...deps.hostPermissions.desktopPolicy.blocked,
        ...(Array.isArray(params.extraBlocked) ? params.extraBlocked.filter((v): v is string => typeof v === "string") : []),
      ];
      const redactRects = Array.isArray(params.redactRects)
        ? params.redactRects.filter(
            (r): r is { x: number; y: number; width: number; height: number } =>
              Boolean(r) &&
              typeof r === "object" &&
              typeof (r as { x?: unknown }).x === "number" &&
              typeof (r as { y?: unknown }).y === "number" &&
              typeof (r as { width?: unknown }).width === "number" &&
              typeof (r as { height?: unknown }).height === "number",
          )
        : undefined;
      return {
        handled: true,
        result: await deps.winHostBridge.captureWindow({
          ...(typeof params.app === "string" ? { app: params.app } : {}),
          ...(typeof params.maxSide === "number" ? { maxSide: params.maxSide } : {}),
          ...(typeof params.clickX === "number" ? { clickX: params.clickX } : {}),
          ...(typeof params.clickY === "number" ? { clickY: params.clickY } : {}),
          ...(redactRects ? { redactRects } : {}),
          extraBlocked,
          ownPorts: [...ownPorts()],
        }),
      };
    }
    case "agentDesktop.begin":
      return { handled: true, result: deps.desktopAuthority.begin(params.chatId, signal, params.observation === true, params.liveSessionId) };
    case "agentDesktop.actBatch":
      return { handled: true, result: await deps.desktopAuthority.runBatch(params, signal) };
    case "agentDesktop.captureLiveWindow":
      return { handled: true, result: await deps.desktopAuthority.captureLiveWindow(params, signal) };
    case "agentDesktop.liveActionState":
      return { handled: true, result: await deps.desktopAuthority.liveActionState(params, signal) };
    case "agentDesktop.setVoiceHold":
      return {
        handled: true,
        result: deps.desktopAuthority.setVoiceHold(params.chatId, params.held === true, {
          cancelActive: params.cancelActive === true,
        }),
      };
    case "agentDesktop.erase": {
      const matches = desktopEraseFilter(params.scope, params.chatKey);
      const reset = params.scope === undefined && params.chatKey === undefined;
      const include = (name: string) => matches(name) || (reset && (name === "agent-desktop" || name === "agent-tmp"));
      deps.desktopAuthority.erase(include);
      await deps.spawner.killDesktopChildrenMatching(include);
      if (deps.winHostBridge?.connected) {
        await deps.winHostBridge
          .killAgentDesktop(typeof params.scope === "string" && params.scope ? { scope: params.scope } : {})
          .catch(() => undefined);
        if (reset || typeof params.scope === "string") {
          await deps.winHostBridge.setObservationWatch({ active: false }).catch(() => undefined);
        }
        if (reset) {
          await deps.winHostBridge.setWindowOpacity(1.0).catch(() => undefined);
          await deps.desktopAuthority.setWinLivePill({ active: false });
        }
      }
      if (reset && deps.linuxWindowOpacity?.hasTrackedDimmedWindows) {
        await deps.linuxWindowOpacity.setOpacity(1.0).catch(() => undefined);
      }
      if (requireChildVolume(deps.dataDir, "work", false)) eraseDesktopScopes(path.join(deps.dataDir, "child-work"), include);
      return { handled: true, result: undefined };
    }
    case "claude.erase":
      return { handled: true, result: await deps.spawner.eraseClaudeData(params) };
    case "sandbox.codeStatus":
      return { handled: true, result: guestAvailable() };
    case "system.autostart":
    case "system.setAutostart": {
      const autostart: AutostartDeps = {
        launched: deps.launched,
        bridge: deps.winHostBridge,
        confirmAutostart: () => deps.hostPermissions.confirmAutostart(),
      };
      return {
        handled: true,
        result: await (method === "system.autostart" ? readAutostart(autostart) : setAutostart(params.enabled, autostart)),
      };
    }
    case "permissions.folder": {
      const mode = params.mode;
      if (typeof params.path !== "string" || (mode !== null && mode !== "read" && mode !== "write")) {
        throw new Error("Invalid folder permission.");
      }
      return { handled: true, result: await deps.hostPermissions.setFolder(params.path, mode) };
    }
    case "permissions.folders":
      return { handled: true, result: deps.hostPermissions.folderModes() };
    case "permissions.reconnectFolder": {
      const { path, mode } = params;
      if (typeof path !== "string" || (mode !== "read" && mode !== "write")) throw new Error("Invalid folder permission.");
      return { handled: true, result: await deps.hostPermissions.reconnectFolder(path, mode) };
    }
    case "permissions.restrictSharedFolders": {
      if (!Array.isArray(params.folders)) throw new Error("Invalid shared folder policy.");
      const folders = params.folders.map((item: unknown) => {
        if (!item || typeof item !== "object" || !("path" in item) || typeof item.path !== "string" ||
            !("mode" in item) || (item.mode !== "read" && item.mode !== "write")) {
          throw new Error("Invalid shared folder policy.");
        }
        return { path: item.path, mode: item.mode } as const;
      });
      return { handled: true, result: await deps.hostPermissions.restrictSharedFolders(folders) };
    }
    case "permissions.capabilities": {
      if (!Object.keys(params).length) return { handled: true, result: deps.effectiveCapabilities() };
      const desktop = params.desktop as Partial<DesktopSettings> | undefined;
      const observer = params.observer as Partial<ObserverPermissions> | undefined;
      if (
        desktop !== undefined &&
        (!desktop ||
          typeof desktop !== "object" ||
          Array.isArray(desktop) ||
          Object.keys(desktop).some((k) => !["enabled", "physical", "readOnly", "fullControl", "commitGate", "liveStreaming", "blocked"].includes(k)) ||
          [desktop.enabled, desktop.physical, desktop.readOnly, desktop.fullControl, desktop.commitGate, desktop.liveStreaming].some(
            (v) => v !== undefined && typeof v !== "boolean",
          ))
      ) {
        throw new Error("Invalid desktop permission.");
      }
      if (
        observer !== undefined &&
        (!observer ||
          typeof observer !== "object" ||
          Array.isArray(observer) ||
          Object.keys(observer).some((k) => !["prompt", "typed", "ghost", "clicks", "endpoint"].includes(k)) ||
          [observer.prompt, observer.typed, observer.ghost, observer.clicks].some((v) => v !== undefined && typeof v !== "boolean") ||
          (observer.endpoint !== undefined && typeof observer.endpoint !== "string"))
      ) {
        throw new Error("Invalid observer permission.");
      }
      if (observer?.endpoint) observer.endpoint = validateLocalLlmUrl(observer.endpoint, ownPorts());
      if (params.paused !== undefined && typeof params.paused !== "boolean") throw new Error("Invalid pause setting.");
      await deps.hostPermissions.setCapabilities(desktop, observer, params.paused);
      return { handled: true, result: deps.effectiveCapabilities() };
    }
    case "permissions.clear":
      return { handled: true, result: deps.hostPermissions.clear() };
    case "permissions.revokeDesktop":
      await deps.hostPermissions.revokeDesktopCapabilities();
      return { handled: true, result: deps.effectiveCapabilities() };
    case "icloud.probe":
      return {
        handled: true,
        result: (await import("../../connectors/direct/icloud-drive-probe.ts")).probeICloudDrive(),
      };
    case "folders.browse": {
      const asked = typeof params.path === "string" ? params.path : undefined;
      if (deps.windowsFolders?.holds(asked)) {
        return { handled: true, result: await deps.windowsFolders.browse(asked, root => deps.hostPermissions.allowBrowse(root)) };
      }
      const root = browseRoot(asked);
      await deps.hostPermissions.allowBrowse(root);
      if (browseRoot(root) !== root) throw new Error("The selected folder moved.");
      return { handled: true, result: browse(root) };
    }
    case "permissions.drive": {
      const mode = params.mode;
      if (mode !== null && mode !== "write" && mode !== "read") throw new Error("Invalid iCloud Drive permission.");
      return { handled: true, result: await deps.hostPermissions.driveAccess(mode) };
    }
    case "folders.verify":
      return { handled: true, result: await (deps.windowsFolders?.verify ?? verifyFolder)(String(params.path ?? "")) };
    case "sandbox.fileStatus":
      return { handled: true, result: deps.spawner.verifyFileSandbox() };
    default:
      return { handled: false };
  }
}
