// The runtime's settings and the vault's signed rows are two records of one choice. A default or an older
// setting can allow a read or a routine edit the vault never confirmed, which shows up as another card. This names those gaps.
import { createHash } from "node:crypto";
import { isRoutineEdit } from "../../shared/account-changes.ts";
import type { DispatchPermission, DispatchPermissions } from "../../shared/dispatch-permissions.ts";
import { formatAccountLabel } from "../../shared/format.ts";
import { scheduledConnectorEnabled, SCHEDULED_PERMISSIONS, scheduledPermission, type ScheduledReadChoice } from "../../shared/scheduled-connectors.ts";
import type { Connection } from "../../shared/types/connections.ts";
import { scheduledReadChoice } from "../schedules/connectors.ts";
import { user, type UserState } from "../store/db.ts";
import { connectionIsOff } from "./connection-permissions.ts";
import { healthReadPolicy, scheduledHealthReadPolicy } from "./health-consent.ts";
import { effectivePluginRead, pluginReadPolicy } from "./plugin-consent.ts";

export const shortId = (value: string) => "#" + createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 10);

/** What the vault calls the account a saved row covers, without the app label or the user's own mailbox. */
export function rowAccount(row: DispatchPermission): { id?: string; ownMailbox: boolean } {
  const parts = row.account?.split(" · ") ?? [];
  const at = parts.findIndex(part => /^#[0-9a-f]{10}$/.test(part));
  return { id: parts[at], ownMailbox: at < 0 || parts.slice(at + 1).every(part => part === "me") };
}

/** The vault names hosted accounts by a shortened digest. Finds the label of one that is still connected. */
export function permissionAccountName(uid: string, row: DispatchPermission): string | undefined {
  // Hosted rows name Composio as their provider. Their account starts with the app.
  const app = row.app ?? row.changes?.app ?? (row.provider === "Composio" ? row.account?.split(" · ")[0] : row.provider);
  const { id } = rowAccount(row);
  const account = id && user(uid).connections.find(conn => conn.app === app)?.accounts
    ?.find(a => [a.id, a.composioId].some(value => value && shortId(value) === id));
  return account ? formatAccountLabel(account) : undefined;
}

type Match = (row: DispatchPermission) => boolean;

/** One predicate per account that this policy lets the assistant read without asking. */
function allowedAccounts(conn: Connection, everything: boolean): Match[] {
  return (conn.accounts ?? []).flatMap(account => {
    const id = conn.connector === "direct" ? account.id : account.composioId;
    if (!id || account.status !== "active") return [];
    if (!everything && !conn.accountReadGrants?.some(grant => grant.accountId === id && (grant.providerScope ?? "me") === "me")) return [];
    return [(row: DispatchPermission) => {
      const saved = rowAccount(row);
      return row.app === conn.app && row.accountReads === true && saved.id === shortId(id) && saved.ownMailbox;
    }];
  });
}

/** Apps with routine edits the vault would still stop. Edits allowed before they covered schedules were saved for chats alone. */
function unconfirmedEdits({ connections, settings }: UserState, saved: readonly DispatchPermission[], choice: (app: string) => ScheduledReadChoice): string[] {
  return connections.filter(conn => {
    // The files worker owns iCloud Drive's folder, so the vault never reviews it.
    if (conn.app === "icloud-drive" || conn.state !== "ready" || connectionIsOff(conn)) return false;
    const inTasks = scheduledConnectorEnabled(settings.scheduledConnectors, conn.app) && choice(conn.app) !== "ask";
    const rows = saved.filter(row => row.changes?.app === conn.app && row.changes.list.some(isRoutineEdit) && (!inTasks || row.reach === "everywhere"));
    return (conn.accounts ?? []).some(account => {
      const id = conn.connector === "direct" ? account.id : account.composioId;
      if (!id || account.status !== "active") return false;
      const allowed = conn.access === "write" || conn.standing.some(grant => isRoutineEdit(grant) && grant.accountId === id && grant.connectedAt === account.connectedAt);
      // A row without an account covers every account of one Composio sign-in.
      return allowed && !rows.some(row => [undefined, shortId(id)].includes(rowAccount(row).id));
    });
  }).map(conn => conn.app);
}

export function unconfirmedReads(uid: string, saved: readonly DispatchPermission[]): NonNullable<DispatchPermissions["unconfirmed"]> {
  const state = user(uid);
  const chats: string[] = [], schedules: string[] = [];
  const inChats: Match = row => !row.task && row.reach !== "schedules" && row.reach !== "pages";
  const inSchedules: Match = row => row.reach === "schedules" || row.reach === "everywhere";
  const missing = (needed: Match[], reaches: Match) => needed.some(match => !saved.some(row => match(row) && reaches(row)));
  const compare = (id: string, chat: Match[], scheduled: Match[]) => {
    if (missing(chat, inChats)) chats.push(id);
    if (scheduledConnectorEnabled(state.settings.scheduledConnectors, id) && missing(scheduled, inSchedules)) schedules.push(id);
  };
  for (const id of Object.keys(SCHEDULED_PERMISSIONS)) {
    // The files worker owns iCloud Drive's folder, so the vault never reviews it.
    if (scheduledPermission(id) !== "reads" || id === "icloud-drive") continue;
    if (id === "garmin" || id === "oura") {
      if (!state.enabledExtensions[id]) continue;
      const row: Match = item => item.app === id;
      const chat = healthReadPolicy(uid, id) === "allow", choice = scheduledHealthReadPolicy(uid, id);
      compare(id, chat ? [row] : [], choice === "allow" || (choice === "inherit" && chat) ? [row] : []);
    } else if (id === "openbudget") {
      if (!state.enabledExtensions[id] || !state.pluginSettings[id]?.enrollment) continue;
      const rows = ([["readPolicy", "Bank records"], ["investmentReadPolicy", "Investment records"]] as const).map(([key, category]) => ({
        key, row: ((item: DispatchPermission) => item.provider === "OpenBudget" && item.category === category) satisfies Match }));
      compare(id, rows.flatMap(({ key, row }) => pluginReadPolicy(uid, id, key) === "allow" ? [row] : []),
        rows.flatMap(({ key, row }) => effectivePluginRead(uid, id, key, true) === "allow" ? [row] : []));
    } else {
      const conn = state.connections.find(item => item.app === id);
      if (!conn || conn.state !== "ready" || connectionIsOff(conn)) continue;
      const allows = (conn.readPolicy ?? "allow") === "allow", choice = scheduledReadChoice(state, id);
      const chat = allowedAccounts(conn, allows);
      compare(id, chat, choice === "ask" ? [] : choice === "allow" ? allowedAccounts(conn, true) : chat);
    }
  }
  return { chats, schedules, edits: unconfirmedEdits(state, saved, app => scheduledReadChoice(state, app)) };
}
