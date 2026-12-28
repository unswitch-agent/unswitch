// Saved "Always allow" choices for account changes, kept by the broker.
// The runtime's word is never evidence. A row starts from a signed click, and every request is
// classified here again from its real method, arguments and enrolled account before a row can cover it.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAccountChanges, isRoutineEdit, validAccountChange, type AccountChange, type AccountChanges } from "../../shared/account-changes.ts";
import type { DispatchPermission } from "../../shared/dispatch-permissions.ts";
import { isRecord } from "../../shared/record.ts";
import { recipientSendScopes, sensitiveChanges, supportsWholeAccount, type SensitiveChange } from "../../shared/sensitive-changes.ts";
import { APP_IDS, isDirectApp, type ActionKind, type AppId } from "../../shared/types/policy-primitives.ts";
import { catalogEffect, hasAlternateAccount } from "../connectors/composio/operations.ts";
import { parameterCoverage } from "../connectors/composio/parameters.ts";
import { hostedChangeScopes } from "../connectors/composio/sensitive-changes.ts";
import { appForSlug } from "../connectors/composio/toolkits.ts";
import { checkedDropboxRequest, dropboxScopes, changesDropbox } from "../connectors/direct/dropbox-protocol.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { CHANGE_GRANTS_KEY } from "../store/vault-paths.ts";
import { composioGrantIdentity, digest, type ReadScopes } from "./read-scopes.ts";

/** `account` is a digest, or "*" for routine edits in every account of one Composio sign-in.
 * A routine edit is one choice for chats and scheduled tasks, and the runtime still stops it in tasks set to Ask first.
 * Any other change covers chats alone until a card that names scheduled tasks saves it with `schedules`. */
interface Row { id: string; app: AppId; account: string; connectedAt?: number; enrollment: string; change: AccountChange; schedules?: true }
interface HostedCall { slug: string; account?: string; args: Record<string, unknown> }
const EVERY = "*";
const MAX_ROWS = 512;

function scoped(effect: SensitiveChange, target: unknown): AccountChange[] | undefined {
  if (target !== null && (typeof target !== "string" || !target)) return;
  return [{ kind: sensitiveChanges[effect].kind, sensitive: { effect, target } }];
}

/** The change one hosted call makes. Undefined means a person must review it. */
function hostedChange(call: HostedCall): AccountChanges | undefined {
  const app = appForSlug(call.slug);
  if (!app || !call.account || /^(default|acct|alias):/.test(call.account) || parameterCoverage(call.slug, call.args) !== "verified" || hasAlternateAccount(app, call.args)) return;
  const kind = catalogEffect(call.slug, call.args);
  if (!kind) return;
  const scopes = hostedChangeScopes(call.slug, call.args, kind);
  const changes = scopes ? scopes.flatMap(s => scoped(s.effect, s.target) ?? []) : [{ kind }];
  return changes.length === (scopes?.length ?? 1) ? accepted({ app, fingerprint: digest(call.account), changes }) : undefined;
}

function mailChange(args: Record<string, unknown>, op: unknown, kind: ActionKind) {
  const placement = isRecord(args.reviewedPlacement) ? args.reviewedPlacement : undefined;
  const folder = placement?.folder ?? "";
  // Files taken from another message were not part of the saved choice.
  if (op === "send" && args.forward !== undefined) return;
  if (op === "send") return recipientSendScopes([args.to, args.cc, args.bcc]).flatMap(s => scoped(s.effect, s.target) ?? []);
  // The choice was made for words. A file is reviewed each time, because a shared folder shows it to others.
  if (op === "draft") return args.attachments === undefined && args.forward === undefined ? scoped("folderDraft", folder) : undefined;
  if (op === "delete") return args.permanently_delete === true ? scoped("deleteMail", null) : scoped("trashMail", folder);
  if (op !== "update") return;
  if (!placement) return [{ kind }];
  if (placement.disposition === "unverified") return;
  return scoped(placement.disposition === "junk" ? "junkMail" : placement.kind === "delete" ? "trashMail" : "moveMail", folder);
}

function calendarChange(params: Record<string, unknown>, kind: ActionKind) {
  if (typeof params.url !== "string") return;
  if (kind === "delete") return scoped("calendarDelete", params.url);
  const headers = isRecord(params.headers) ? params.headers : {};
  if (!Object.entries(headers).some(([key, value]) => key.toLowerCase() === "if-none-match" && value === "*")) return scoped("calendarUpdate", params.url);
  const calendar = new URL(".", params.url).href;
  return [...scoped("calendarPublish", calendar) ?? [], ...(kind === "invite" ? scoped("calendarInvite", calendar) ?? [] : [])];
}

function macChange(mac: Record<string, unknown>, account: string) {
  // A saved choice was made for one event without guests.
  if (mac.span !== undefined || mac.guests !== undefined) return;
  return mac.op === "create" ? scoped("calendarPublish", account)
    : mac.op === "edit" ? scoped("calendarUpdate", mac.key) : mac.op === "delete" ? scoped("calendarDelete", mac.key) : undefined;
}

/** The broker compares the reviewed places with Dropbox again before it runs the request. */
function dropboxChange({ app: _app, ...params }: Record<string, unknown>, kind: ActionKind) {
  const request = checkedDropboxRequest(params);
  if (!changesDropbox(request)) return;
  const scopes = dropboxScopes(request);
  return scopes.length ? scopes.flatMap(s => scoped(s.effect, s.target) ?? []) : [{ kind }];
}

/** The change a direct account request makes. `effect` comes from the broker's own reading of the request. */
export function directChange(effect: string, params: Record<string, unknown>): AccountChanges | undefined {
  const app = APP_IDS.find(id => id === params.app);
  if (!app || typeof params.accountId !== "string" || typeof params.connectedAt !== "number") return;
  const kind = (["write", "invite", "delete", "send"] as const).find(k => k === effect);
  if (!kind) return;
  const changes = app === "dropbox" ? dropboxChange(params, kind) : isRecord(params.mac) ? macChange(params.mac, params.accountId)
    : params.op !== undefined ? mailChange(isRecord(params.args) ? params.args : {}, params.op, kind) : calendarChange(params, kind);
  return changes && accepted({ app, fingerprint: digest(params.accountId), connectedAt: params.connectedAt, changes });
}

/** How a saved or offered change reads in the app. An account digest is shortened, and the "*" of routine edits names no account. */
function changePermission(id: string, { app, fingerprint, changes, schedules }: AccountChanges): DispatchPermission {
  return { id, provider: app, purpose: "Change", category: "Account changes", ...(fingerprint === EVERY ? {} : { account: "#" + fingerprint.slice(0, 10) }),
    ...(schedules ? { reach: "everywhere" as const } : {}), changes: { app, list: changes } };
}

const accepted = (value: AccountChanges) => isAccountChanges(value) ? value : undefined;

const covers = (saved: AccountChange, needed: AccountChange) => saved.kind === needed.kind &&
  saved.sensitive?.effect === needed.sensitive?.effect && (saved.sensitive?.target === needed.sensitive?.target ||
    Boolean(needed.sensitive && saved.sensitive?.target === null && supportsWholeAccount(needed.sensitive.effect)));

export class ChangeGrants {
  /** Withdrawing an app's permissions also voids a signed choice that has not been committed yet. */
  private generations = new Map<string, number>();
  constructor(private vault: EncryptedVaultStore, private reads: ReadScopes) {}

  private rows(): Row[] {
    const raw = this.vault.readBlob<Row[]>(CHANGE_GRANTS_KEY);
    const valid = Array.isArray(raw) && raw.length <= MAX_ROWS ? raw.filter(row => isRecord(row) && typeof row.id === "string" &&
      typeof row.account === "string" && typeof row.enrollment === "string" && validAccountChange(row.app, row.change)) : [];
    // Rows saved before v0.1.21, or on a card that also sent something, do not say that a routine edit covers tasks.
    // Reading it here keeps the check, the saved list and the next save in agreement.
    return valid.map(row => isRoutineEdit(row.change) ? { ...row, schedules: true } : row);
  }

  private enrollment(app: AppId, account: string, connectedAt?: number) {
    const identity = account === EVERY ? !isDirectApp(app) && composioGrantIdentity(this.vault)
      : this.reads.card({ app, fingerprint: account, connectedAt })?.enrollment();
    return identity ? digest([identity]) : undefined;
  }

  /** Choices for an account that has since been replaced can never match again, so they are not listed. */
  saved() {
    return this.vault.locked ? [] : this.rows().filter(row => row.enrollment === this.enrollment(row.app, row.account, row.connectedAt));
  }

  list(): DispatchPermission[] {
    return this.saved().map(({ id, account: fingerprint, change, ...row }) => changePermission(id, { ...row, fingerprint, changes: [change] }));
  }

  /** Remove the row that Settings showed. The runtime drops its copy too, unless the row named no single account. */
  revoke(shown: unknown): { receipt?: AccountChanges } | undefined {
    const id = this.list().find(row => isDeepStrictEqual(row, shown))?.id;
    const row = id && this.saved().find(saved => saved.id === id);
    if (!row) return;
    this.remove(saved => saved.id === id);
    return row.account === EVERY ? {} : { receipt: { app: row.app, fingerprint: row.account, connectedAt: row.connectedAt, changes: [row.change] } };
  }

  hosted(calls: HostedCall[]): AccountChanges[] | undefined {
    const needed: AccountChanges[] = [];
    for (const call of calls) {
      const change = hostedChange(call);
      if (!change) return;
      needed.push(change);
    }
    return needed.length ? needed : undefined;
  }

  /** One account's changes can be offered together. A request across accounts keeps its one-time review. */
  offer(needed: AccountChanges[] | undefined, schedules = false): AccountChanges | undefined {
    const [first] = needed ?? [];
    if (!first || !needed?.every(n => n.app === first.app && n.fingerprint === first.fingerprint) ||
        !this.enrollment(first.app, first.fingerprint, first.connectedAt)) return;
    const changes: AccountChange[] = [];
    for (const change of needed.flatMap(n => n.changes)) {
      if (!this.covering(first, change, schedules) && !changes.some(c => covers(c, change))) changes.push(change);
    }
    return accepted({ ...first, changes, ...(schedules || changes.every(isRoutineEdit) ? { schedules: true } : {}) });
  }

  /** The choice a stopped automatic run leaves behind. It lapses with the account, its permissions or the vault session it came from. */
  refusal(offer: AccountChanges, live: () => boolean, changed: () => void) {
    const { app, fingerprint, connectedAt } = offer;
    const generation = this.generations.get(app), enrollment = this.enrollment(app, fingerprint, connectedAt);
    return {
      permission: changePermission(randomUUID(), offer),
      current: () => !this.vault.locked && live() && Boolean(enrollment) && generation === this.generations.get(app) &&
        enrollment === this.enrollment(app, fingerprint, connectedAt),
      save: () => { this.save(offer); changed(); return offer; },
    };
  }

  private covering(needed: AccountChanges, change: AccountChange, schedules: boolean) {
    return this.rows().find(row => row.app === needed.app && covers(row.change, change) && (!schedules || row.schedules === true) &&
      (row.account === needed.fingerprint || (row.account === EVERY && isRoutineEdit(change))) &&
      row.enrollment === this.enrollment(row.app, row.account, row.connectedAt));
  }

  /** A check that keeps passing only while every change stays covered by a saved row. */
  covered(needed: AccountChanges[] | undefined, schedules = false): (() => void) | undefined {
    if (!needed?.length || this.vault.locked) return;
    const all = () => !this.vault.locked && needed.every(n => n.changes.length > 0 && n.changes.every(change => this.covering(n, change, schedules)));
    return all() ? () => { if (!all()) throw new Error("The saved change permission was revoked."); } : undefined;
  }

  save(value: AccountChanges) { this.add(value.app, value.fingerprint, value.connectedAt, value.changes, value.schedules); }

  private add(app: AppId, account: string, connectedAt: number | undefined, changes: readonly AccountChange[], schedules?: true) {
    const enrollment = this.enrollment(app, account, connectedAt);
    if (this.vault.locked || !enrollment) throw new Error("The account changed. Review the request again.");
    const same = (row: Row, change: AccountChange) => row.app === app && row.account === account &&
      row.change.kind === change.kind && row.change.sensitive?.effect === change.sensitive?.effect && row.change.sensitive?.target === change.sensitive?.target;
    const rows = this.rows();
    const live = new Set(this.saved().map(row => row.id));
    const kept = rows.filter(row => live.has(row.id) || !changes.some(change => same(row, change)));
    const added = changes.filter(change => !kept.some(row => same(row, change) && (row.schedules || !schedules)));
    if (!added.length) return;
    // The wider choice replaces the chat-only row for the same change, so revoking it leaves nothing behind.
    const next = [...kept.filter(row => !added.some(change => same(row, change))), ...added.map(change => ({ id: randomUUID(), app, account,
      ...(connectedAt === undefined ? {} : { connectedAt }), enrollment, change, ...(schedules ? { schedules } : {}) }))];
    if (next.length > MAX_ROWS) throw new Error("Remove a saved permission in Settings before adding another.");
    this.vault.commitPolicyBlobs({ [CHANGE_GRANTS_KEY]: next }, {});
  }

  remove(drop: (row: Row) => boolean) {
    const rows = this.rows();
    const kept = rows.filter(row => !drop(row));
    if (kept.length === rows.length) return;
    const patch = { [CHANGE_GRANTS_KEY]: kept };
    this.vault.commitPolicyBlobs(patch, patch);
  }

  /** Everything, or the apps reached through one provider. */
  clear(provider?: "Composio") {
    for (const app of APP_IDS) if (!provider || !isDirectApp(app)) this.generations.set(app, (this.generations.get(app) ?? 0) + 1);
    this.remove(row => !provider || !isDirectApp(row.app));
  }

  private bind(app: AppId, live: () => boolean, save: () => void) {
    const generation = this.generations.get(app);
    return () => {
      if (!live() || generation !== this.generations.get(app)) throw new Error("The permission changed. Review the request again.");
      save();
    };
  }

  /** Always allow on a chat card or a stopped run. The runtime accepts the decision only if it names what that card offered. */
  card(body: unknown, live: () => boolean) {
    if (!isRecord(body) || body.decision !== "approve" || body.always !== true || body.via !== "click" || !isAccountChanges(body.changeAccess)) return;
    const value = body.changeAccess;
    if (!this.enrollment(value.app, value.fingerprint, value.connectedAt)) return;
    return this.bind(value.app, live, () => this.save(value));
  }

  /** Settings withdrawals take effect as soon as the signature is verified. A new choice waits for the route to accept it. */
  settings(method: string, pathname: string, body: unknown, live: () => boolean) {
    const [, id, rest] = /^\/api\/connections\/([\w-]+)(?:\/(.+))?$/.exec(pathname) ?? [];
    const app = APP_IDS.find(name => name === id);
    if (!app) return;
    const drop = (match: (row: Row) => boolean) => {
      this.generations.set(app, (this.generations.get(app) ?? 0) + 1);
      this.remove(row => row.app === app && match(row));
    };
    const everything = () => drop(() => true);
    if (method === "PATCH" && (!rest || rest === "sensitive-changes")) {
      if (!isRecord(body)) return everything();
      const allow = rest ? sensitiveEdit(body) : standingEdit(body.standingDecision);
      if (allow) {
        const { accountId, connectedAt, changes } = allow;
        const account = digest(accountId);
        if (allow.allow) {
          const value = accepted({ app, fingerprint: account, connectedAt, changes, ...(changes.every(isRoutineEdit) ? { schedules: true } : {}) });
          return value && this.enrollment(app, account, connectedAt) ? this.bind(app, live, () => this.save(value)) : undefined;
        }
        // Bulk removal clears a kind of change for every destination in the account.
        return drop(row => row.account === account && changes.some(change => rest
          ? row.change.sensitive?.effect === change.sensitive?.effect
          : row.change.kind === change.kind && row.change.sensitive?.effect === change.sensitive?.effect && row.change.sensitive?.target === change.sensitive?.target));
      }
      if (rest || body.standingDecision !== undefined) return everything();
      if (body.access === undefined) return;
      if (body.access !== "ask" && body.access !== "write") return everything();
      drop(row => !row.change.sensitive);
      if (body.access !== "write" || !this.routine(app).length) return;
      return this.bind(app, live, () => {
        for (const { account, connectedAt } of this.routine(app)) this.add(app, account, connectedAt, [{ kind: "write" }], true);
      });
    }
    if ((method === "DELETE" && rest) || (method === "POST" && (rest === "disconnect" || rest === "enabled"))) everything();
  }

  /** "Allow routine edits" covers every account of the app that is signed in now. */
  private routine(app: AppId): { account: string; connectedAt?: number }[] {
    if (!isDirectApp(app)) return this.enrollment(app, EVERY) ? [{ account: EVERY }] : [];
    return this.reads.settings(app, undefined).flatMap(({ target }) => "fingerprint" in target ? [{ account: target.fingerprint, connectedAt: target.connectedAt }] : []);
  }
}

type Edit = { allow: boolean; accountId: string; connectedAt: number; changes: AccountChange[] };

function standingEdit(value: unknown): Edit | undefined {
  if (!isRecord(value) || typeof value.allow !== "boolean" || typeof value.accountId !== "string" || typeof value.connectedAt !== "number") return;
  const { kind, sensitive } = value;
  const change = isRecord(sensitive) ? { kind, sensitive: { effect: sensitive.effect, target: sensitive.target } } : { kind };
  return APP_IDS.some(app => validAccountChange(app, change))
    ? { allow: value.allow, accountId: value.accountId, connectedAt: value.connectedAt, changes: [change as AccountChange] } : undefined;
}

function sensitiveEdit(body: Record<string, unknown>): Edit | undefined {
  const { allow, accountId, connectedAt, effects } = body;
  if (typeof allow !== "boolean" || typeof accountId !== "string" || typeof connectedAt !== "number" || !Array.isArray(effects)) return;
  const changes = effects.flatMap(effect => Object.hasOwn(sensitiveChanges, String(effect)) ? scoped(effect as SensitiveChange, null) ?? [] : []);
  return changes.length && changes.length === effects.length ? { allow, accountId, connectedAt, changes } : undefined;
}
