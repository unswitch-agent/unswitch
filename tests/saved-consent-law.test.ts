// Exhaustive check of the saved-consent law over every subject the registries can offer:
//   not covered -> commit -> covered -> still covered after a disk reload,
// and a commit covers nothing except its own subject and the listed, deliberate implications.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { registerBuiltInPlugins, SERVER_PLUGINS } from "../plugins/index.ts";
import { SHOP_TARGET } from "../plugins/shop/settings.ts";
import { otherAppChatGrantKey } from "../server/connectors/composio/chat-grant.ts";
import { scopedProviderAccount } from "../server/connectors/composio/operations.ts";
import { reviewHealthRead } from "../server/connectors/health-consent.ts";
import { reviewPluginRead } from "../server/connectors/plugin-consent.ts";
import { planAccountReads } from "../server/connectors/read-policy.ts";
import { commitConsent, consentCovered, SAVED_CONSENTS, type ConsentEvidence } from "../server/engine/remember.ts";
import { addVerifiedFolder, folderWriteOffer } from "../server/files/grants.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { exactWebPermission } from "../server/security/web-policy-ops.ts";
import { _reloadFromDiskForTest, DATA_DIR, flush, LOCAL_USER, resetUser, user, type UserState } from "../server/store/db.ts";
import { isAttachmentStorageApp } from "../shared/attachment-storage.ts";
import { BROWSER_SITE_PERMISSIONS } from "../shared/browser-navigation.ts";
import { DISCLOSURE_TRUST_OWNERS, isLookupDisclosurePlugin, offerTrust, PLUGIN_READ_POLICIES, type DisclosurePlugin, type DisclosureTrustTarget,
  type PluginReadPolicyKey, type ReadPolicyPlugin, type RememberOffer } from "../shared/consent-registry.ts";
import { STANDING_GRANT_KINDS } from "../shared/connector-policy-tables.mjs";
import { sensitiveChanges, supportedChanges, type SensitiveScope } from "../shared/sensitive-changes.ts";
import { sensitiveDecision, standingGrant } from "../shared/standing-grants.ts";
import { APP_IDS, BUILT_IN_CONNECTOR_IDS, DIRECT_APP_IDS, MODEL_DISCLOSURE_CATEGORIES, type AppId, type WebPermission } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const uid = LOCAL_USER;
const model = "fixture-provider";
const chatId = "chat_fixture";
const folderPath = join(realpathSync(DATA_DIR), "..", "unswitch-law-" + process.pid);
const direct = new Set<string>(DIRECT_APP_IDS);
const accountId = (app: AppId) => direct.has(app) ? "direct_" + app : "ca_" + app.replaceAll("-", "_");

interface Subject {
  id: string;
  offer: RememberOffer;
  evidence: () => ConsentEvidence;
  /** Broker-owned scopes are written before the runtime confirms them. */
  prepare?: () => void;
  /** The production review for this subject, where one can run without a provider. */
  asks?: () => boolean;
}

/** Turned on, connected and ready, with every reusable permission still at "ask". */
let ready: UserState | undefined;
function reset() {
  const state = resetUser(uid);
  if (ready) return void Object.assign(state, structuredClone(ready));
  for (const conn of state.connections) {
    Object.assign(conn, {
      state: "ready", live: true, access: "ask", readPolicy: "each", disclosurePolicy: undefined, standing: [],
      accounts: [{ id: accountId(conn.app), ...(direct.has(conn.app) ? {} : { composioId: accountId(conn.app) }),
        connectedAt: 10, status: "active", label: "fixture@example.test" }],
    });
  }
  state.otherApps = ["fixture_a", "fixture_b"].map(id => ({ id, name: id, access: "ask" as const, seenAt: 5 }));
  state.mcpServers = ["mcp_a", "mcp_b"].map(id => ({ id, name: id, enabled: true, transport: "stdio" as const, command: "fixture", access: "ask" as const, createdAt: 1 }));
  state.chats.push({ id: chatId, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false,
    waiting: null, pinned: false, memoryPaused: true, preview: "" });
  for (const id of Object.keys(SERVER_PLUGINS)) state.enabledExtensions[id] = true;
  state.pluginSettings.telegram = { enrollment: "fixture-telegram", readSince: 10 };
  state.pluginSettings.openbudget = { enrollment: "fixture-openbudget" };
  state.pluginSettings.clawcall = { enrollment: "fixture-clawcall", readSince: 10 };
  for (const id of ["music", "podcast", "standup"]) state.pluginSettings[id] = { quality: "hyper" };
  for (const id of ["garmin", "oura"]) {
    state.pluginSettings[id] = { consentGeneration: "fixture-" + id };
    setScheduledAccess(state, id, true);
  }
  setScheduledAccess(state, "composio", true);
  addVerifiedFolder(uid, folderPath, "write");
  ready = structuredClone(state);
}

const connection = (app: AppId) => user(uid).connections.find(c => c.app === app)!;

function subjects(audioTarget: string) {
  const out: { [Kind in keyof typeof SAVED_CONSENTS]: Subject[] } = {
    standing: [], sensitive: [], "account-read-auto": [], "attachment-storage": [], "disclosure-trust": [], "plugin-read-auto": [],
    "health-read-auto": [], "folder-write": [], "model-disclosure": [], "browser-site": [], "web-scope": [], "other-app-chat": [],
  };
  const combine = (offer: Extract<RememberOffer, { kind: "standing" | "sensitive" }>, id: string, grants: ConsentEvidence["grants"]) => {
    add(offer, id, { grants });
    add({ ...offer, trust: { kind: "connection", app: offer.app as AppId, label: offer.app } }, id + "+trust", { grants });
  };
  const add = (offer: RememberOffer, id: string, evidence: Partial<ConsentEvidence> | (() => Partial<ConsentEvidence>) = {}, extra: Partial<Subject> = {}) =>
    out[offer.kind].push({ offer, id: offer.kind + ":" + id, ...extra,
      evidence: () => ({ scheduled: false, ...(typeof evidence === "function" ? evidence() : evidence) }) });

  for (const app of APP_IDS) {
    for (const kind of STANDING_GRANT_KINDS) {
      const grant = standingGrant(connection(app), kind);
      if (grant) combine({ kind: "standing", app }, app + ":" + kind, [{ ...grant, app }]);
    }
    for (const effect of supportedChanges(app)) {
      // Cards name the target of a targeted effect. Only Settings can widen one to the whole account.
      const targets = !sensitiveChanges[effect].targeted ? [null]
        : effect === "sendMail" ? ["one@example.test", "two@example.test"] : ["target-one", "target-two"];
      for (const target of targets) {
        const scope: SensitiveScope = { effect, target };
        const { missing } = sensitiveDecision(connection(app), undefined, [scope]);
        assert.equal(missing.length, 1, app + ":" + effect + " must offer a saved permission");
        combine({ kind: "sensitive", app, scopes: [scope] }, [app, effect, target ?? "*"].join(":"),
          missing.map(grant => ({ ...grant, app })));
      }
    }
    const read = { app, accountId: accountId(app), connectedAt: 10, label: "fixture@example.test", operation: "read", args: {},
      ...(scopedProviderAccount(app) ? { providerScope: "me" } : {}) };
    const plan = (extra: object = {}) => planAccountReads([{ ...read, ...extra }], user(uid).connections, user(uid).chats.find(c => c.id === chatId)!).reviews;
    const [review] = plan();
    assert.equal(review?.accountConsent?.offer.kind, "account-read-auto", app + " must offer Always allow for reads");
    add(review.accountConsent!.offer, app, { account: review.accountConsent }, { asks: () => plan().length > 0 });
    if (isAttachmentStorageApp(app)) {
      const grant = { accountId: read.accountId, connectedAt: 10 };
      const offer = { kind: "attachment-storage" as const, app };
      add(offer, app, { account: { offer, grant } });
    }
    add({ kind: "disclosure-trust", target: { kind: "connection", app, label: app } }, "connection:" + app);
  }

  const trust = (target: DisclosureTrustTarget, id: string, evidence: Partial<ConsentEvidence> = {}, extra: Partial<Subject> = {}) =>
    add({ kind: "disclosure-trust", target }, target.kind + ":" + id, evidence, extra);
  for (const app of user(uid).otherApps) {
    trust({ kind: "other-app", id: app.id, label: app.id }, app.id);
    for (const account of [undefined, "work"]) {
      const chatGrant = { chatId, key: otherAppChatGrantKey(app, account)!, revision: 0 };
      add({ kind: "other-app-chat", target: { kind: "other-app", id: app.id, label: app.id, account } }, app.id + ":" + (account ?? "default"), { chatGrant });
    }
  }
  for (const server of user(uid).mcpServers) trust({ kind: "mcp", serverId: server.id, label: server.id }, server.id);
  for (const scheduled of [false, true]) trust({ kind: "composio", label: "Composio", ...(scheduled ? { scheduled } : {}) }, scheduled ? "scheduled" : "chat", { scheduled });
  for (const id of Object.keys(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints) as DisclosurePlugin[]) {
    const target = isLookupDisclosurePlugin(id) ? "fixture-target-" + id : id === "shop" ? SHOP_TARGET : audioTarget;
    trust({ kind: "plugin", pluginId: id, label: id }, id, { target });
  }
  for (const connector of BUILT_IN_CONNECTOR_IDS) {
    trust({ kind: "web", connector, label: connector }, connector, {}, {
      prepare: () => { (user(uid).settings.webDisclosure ??= {})[connector] = "trust"; flush(); },
    });
  }

  for (const [id, keys] of Object.entries(PLUGIN_READ_POLICIES) as [ReadPolicyPlugin, readonly PluginReadPolicyKey[]][]) {
    for (const policyKey of keys) {
      add({ kind: "plugin-read-auto", target: { pluginId: id, policyKey, label: id } }, id + ":" + policyKey, {},
        { asks: () => reviewPluginRead(context(false), id, { title: "Read", fields: [] }, policyKey).outcome === "ask" });
    }
  }
  for (const provider of ["garmin", "oura"] as const) {
    for (const scheduled of [false, true]) {
      add({ kind: "health-read-auto", target: { provider, label: provider, ...(scheduled ? { scheduled } : {}) } }, provider + ":" + (scheduled ? "scheduled" : "chat"),
        { scheduled }, { asks: () => reviewHealthRead(provider, provider, context(scheduled)).outcome === "ask" });
    }
  }
  for (const scheduled of [false, true]) {
    add({ kind: "folder-write", path: folderPath, scheduled }, scheduled ? "scheduled" : "chat", () => ({
      scheduled, folder: folderWriteOffer(user(uid).folders[0]!, join(folderPath, "note.txt")).folderPermission,
    }));
  }
  add({ kind: "model-disclosure", scope: "sensitive" }, "sensitive", { modelProvider: model });
  for (let mask = 1; mask < 2 ** MODEL_DISCLOSURE_CATEGORIES.length; mask++) {
    const scope = MODEL_DISCLOSURE_CATEGORIES.filter((_, i) => mask & (1 << i));
    add({ kind: "model-disclosure", scope }, scope.join("+"), { modelProvider: model });
  }
  for (const origin of ["https://one.example.com", "https://two.example.com"]) {
    // The kernel never lets a card offer "resources". It has its own checkbox on a site opening.
    for (const permission of BROWSER_SITE_PERMISSIONS.filter(p => p !== "resources")) add({ kind: "browser-site", site: { origin, permission } }, origin + ":" + permission);
  }
  const web: WebPermission[] = [{ kind: "searches" }, { kind: "domain", value: "https://one.example.com" },
    exactWebPermission("page", "https://one.example.com/a"), exactWebPermission("query", "fixture")];
  for (const primary of web) {
    add({ kind: "web-scope", primary, alternatives: [] }, primary.kind, { web: primary },
      { prepare: () => { user(uid).settings.webPermissions = [primary]; flush(); } });
  }
  return out;
}

const context = (scheduled: boolean) => ({ userId: uid, chatId, chatTitle: "Fixture", projectId: null, memoryAllowed: false, scheduled });
const covered = (s: Subject) => consentCovered(uid, s.offer.kind, s.offer, s.evidence());

/** Broader choices that are meant to answer a narrower question. Anything else is over-granting. */
function implies(saved: Subject, other: Subject): boolean {
  const a = saved.offer;
  const b = other.offer;
  // A combined choice is exactly its two halves.
  const halves = ({ id, offer }: Subject) => {
    const trust = offerTrust(offer);
    return trust ? [id.replace("+trust", ""), "disclosure-trust:connection:" + trust.app] : [id];
  };
  if (offerTrust(a) || offerTrust(b)) return halves(other).every(half => halves(saved).includes(half));
  if (a.kind === "model-disclosure" && b.kind === "model-disclosure") {
    const covers = a.scope;
    return Array.isArray(covers) && Array.isArray(b.scope) && b.scope.every(c => covers.includes(c));
  }
  // Scheduled runs inherit the chat choice until they have their own. The reverse never holds.
  if (a.kind === "health-read-auto" && b.kind === "health-read-auto") return a.target.provider === b.target.provider && !a.target.scheduled;
  if (a.kind === "folder-write" && b.kind === "folder-write") return !a.scheduled;
  return a.kind === "disclosure-trust" && b.kind === "disclosure-trust" && a.target.kind === "composio" && b.target.kind === "composio" && !a.target.scheduled;
}

it("every reusable offer is honoured after it is saved, survives a reload and covers nothing else", { timeout: 300_000 }, async t => {
  mkdirSync(folderPath, { recursive: true });
  t.after(() => rmSync(folderPath, { recursive: true, force: true }));
  registerBuiltInPlugins();
  const broker = startTestBroker();
  t.after(broker.close);
  await broker.client.call("web.initialize", { apps: [] });
  await broker.vault.writeSecret("elevenlabs", "fixture-audio-credential");
  reset();
  const byKind = subjects("elevenlabs:" + broker.vault.credentialIdentity("elevenlabs"));
  for (const [kind, list] of Object.entries(byKind)) assert.ok(list.length, "No subjects for " + kind);
  const all = Object.values(byKind).flat();
  assert.equal(new Set(all.map(s => s.id)).size, all.length);

  const failures: string[] = [];
  const check = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  for (const subject of all) {
    reset();
    for (const other of all) check(!covered(other), other.id + " is covered before any choice");
    if (subject.asks) check(subject.asks(), subject.id + " does not ask before it is saved");
    subject.prepare?.();
    try {
      check(await commitConsent(uid, subject.offer.kind, subject.offer, subject.evidence()), subject.id + " was not reported as saved");
    } catch (error) {
      failures.push(subject.id + " threw: " + String(error));
      continue;
    }
    for (const phase of ["now", "after reload"]) {
      if (phase === "after reload") _reloadFromDiskForTest();
      if (subject.asks) check(!subject.asks(), subject.id + " still asks " + phase);
      for (const other of all) {
        const expected = other === subject || implies(subject, other);
        check(covered(other) === expected, `${subject.id} -> ${other.id}: expected ${expected} ${phase}`);
      }
    }
  }
  assert.deepEqual(failures.slice(0, 40), [], failures.length + " violations");
  t.diagnostic(`${all.length} subjects across ${Object.keys(byKind).length} offer kinds, ${all.length ** 2 * 3} coverage checks`);
});

it("replacing an account withdraws every permission saved for it", async () => {
  reset();
  const bound = subjects("unused");
  const list = [...bound.standing, ...bound.sensitive, ...bound["account-read-auto"], ...bound["attachment-storage"]];
  for (const s of list) {
    reset();
    await commitConsent(uid, s.offer.kind, s.offer, s.evidence());
    assert.equal(covered(s), true, s.id);
    if (!("app" in s.offer)) assert.fail(s.id);
    const conn = connection(s.offer.app as AppId);
    conn.accounts![0]!.connectedAt = 11;
    assert.equal(covered(s), false, s.id + " survived a replaced account");
    // The replacement's own request must not be answered by the grant left from the old enrollment.
    const { grants, account, ...rest } = s.evidence();
    const renewed = { ...rest, grants: grants?.map(g => ({ ...g, connectedAt: 11 })),
      account: account && { ...account, grant: { ...account.grant, connectedAt: 11 } } };
    assert.equal(consentCovered(uid, s.offer.kind, s.offer, renewed), false, s.id + " was inherited by a new account");
  }
});

it("a save that its own gate would not honour is never reported as saved", async () => {
  reset();
  const offer: RememberOffer = { kind: "disclosure-trust", target: { kind: "web", connector: "web_fetch", label: "Web" } };
  assert.equal(await commitConsent(uid, offer.kind, offer, { scheduled: false }), false);
  const read: RememberOffer = { kind: "account-read-auto", app: "gmail" };
  assert.equal(await commitConsent(uid, read.kind, read, { scheduled: false }), false);
  // A guarded writer that silently declines must not produce a "saved" receipt.
  const [review] = subjects("unused")["account-read-auto"];
  assert.equal(await commitConsent(uid, review!.offer.kind, review!.offer, { ...review!.evidence(), save: () => {} }), false);
});
