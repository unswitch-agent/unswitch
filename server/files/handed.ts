// The names of the skills for the file menus of this computer. The vault process, which runs outside the sandbox, writes them.
import { skillsToStart } from "../../shared/saved-skills.ts";
import { getBrokerClient } from "../broker/client.ts";
import { shownSkills } from "../saved-skills/store.ts";
import { LOCAL_USER, user } from "../store/db.ts";

/**
 * The skills that can be started, last used first, unless the person keeps them out of the menus. The menu on a Mac asks
 * for the names each time and keeps none, so there is nothing to turn off there.
 */
export function skillsInMenus(userId: string): { id: string; name: string }[] {
  if (process.platform !== "darwin" && user(userId).settings.skillsInFileMenus === false) return [];
  return skillsToStart(shownSkills(userId)).map(({ id, name }) => ({ id, name }));
}

let last = "", kept: "windows" | "linux" | undefined;
/** The system whose file menu gets the names from here. A Mac asks for them while its menu opens. */
export const fileMenusKept = () => kept;

/** Called at the start and after every change. A menu that can't be written never gets in the way of the change itself. */
export function refreshFileMenus(userId = LOCAL_USER): void {
  const menu = { skills: skillsInMenus(userId), locale: user(userId).settings.locale };
  const now = JSON.stringify(menu);
  if (now === last) return;
  last = now;
  void getBrokerClient().call<"windows" | "linux" | null>("handed.menus", menu).then(written => { kept = written ?? undefined; }, () => {
    last = "";
    console.warn("[files] The file menus could not be updated.");
  });
}
