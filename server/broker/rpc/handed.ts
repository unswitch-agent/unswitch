// Broker RPC handlers for what the launcher says: files sent from the file manager, the menus there, and waiting for notifications.

import path from "node:path";
import { envName, type Locale, normalizeLocale } from "../../../shared/brand.ts";
import type { WebPushDeps } from "../web-push.ts";
import { BrokerAlerts } from "./alerts.ts";
import { linuxDesktop, type MenuSkill, menuSkills, windowsMenu, writeLinuxMenus } from "../file-menu.ts";
import { PICTURES_FOLDER } from "../../../shared/file-menus.mjs";
import { HandedFiles, picturesIn, windowsPictures, windowsSource } from "../handed-files.ts";
import { finderMenu } from "../mac-ui.ts";
import type { WinHostBridge } from "../win-host-bridge.ts";

export class BrokerHandedFiles {
  private readonly files: HandedFiles;
  private readonly alerts: BrokerAlerts;

  constructor(private readonly deps: WebPushDeps & { winHostBridge?: WinHostBridge }) {
    const launcher = deps.winHostBridge;
    this.files = new HandedFiles(launcher && windowsSource(launcher), Date.now, launcher ? windowsPictures(launcher) : picturesIn(path.join(deps.dataDir, PICTURES_FOLDER)));
    this.alerts = new BrokerAlerts(deps);
  }

  clear(): void {
    this.files.clear();
  }

  async dispatch(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<{ handled: true; result: unknown } | { handled: false }> {
    const { sessions } = this.deps;
    switch (method) {
      case "handed.offer": {
        const body = String(params.body ?? ""), auth = sessions.verifyLauncherMessage("files", String(params.nonce ?? ""), String(params.proof ?? ""), body);
        if (!auth.ok) return { handled: true, result: auth };
        const answer = await this.files.offer(body);
        return { handled: true, result: answer ? { ok: true, answer, proof: sessions.signLauncherAnswer("files", auth.nonce, answer) } : { ok: false, status: 400, error: "Nothing to take." } };
      }
      case "handed.skills": {
        const auth = sessions.verifyLauncherMessage("skills", String(params.nonce ?? ""), String(params.proof ?? ""), "");
        if (!auth.ok) return { handled: true, result: auth };
        const answer = JSON.stringify(menuSkills(params.skills));
        return { handled: true, result: { ok: true, answer, proof: sessions.signLauncherAnswer("skills", auth.nonce, answer) } };
      }
      case "handed.take":
        return { handled: true, result: (sessions.hasLiveSession(String(params.session ?? "")) && this.files.take(params.id, params.session)) || null };
      case "handed.read":
        return { handled: true, result: { b64: (await this.files.read(params.id, params.session, params.index, params.offset, signal)).toString("base64") } };
      case "handed.menus":
        return { handled: true, result: await this.writeMenus(menuSkills(params.skills), normalizeLocale(typeof params.locale === "string" ? params.locale : undefined)) };
      case "handed.finderMenu":
        return { handled: true, result: await finderMenu() };
      default:
        return this.alerts.dispatch(method, params);
    }
  }

  /** Windows keeps the list with its launcher. On Linux it is written here, by the copy that a launcher started. */
  private async writeMenus(skills: MenuSkill[], locale: Locale): Promise<"windows" | "linux" | null> {
    if (this.deps.winHostBridge) {
      await this.deps.winHostBridge.setFileMenu(windowsMenu(skills, locale));
      return "windows";
    }
    const command = process.env[envName("CLI_PATH")];
    if (process.platform !== "linux" || !command || !path.isAbsolute(command)) return null;
    writeLinuxMenus(linuxDesktop(), command, path.join(this.deps.dataDir, "broker-private/launcher.sock"), skills, locale);
    return "linux";
  }
}
