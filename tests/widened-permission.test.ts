// "Always allow" answers a call that is already waiting. Saving it must complete that call,
// and every other permission change made in the meantime must still stop it.
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { getBrokerClient, withChatDispatch } from "../server/broker/client.ts";
import { commitConnectionPolicy } from "../server/connectors/connection-permissions.ts";
import { setHealthReadPolicies, withHealthGate } from "../server/connectors/health-consent.ts";
import { buildDirectMailTools } from "../server/connectors/direct/mail.ts";
import { syncDirectAccountsFromBroker } from "../server/connectors/direct/store.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { RunSession } from "../server/engine/session.ts";
import { permissionRevision, widenPermission } from "../server/security/permission-revision.ts";
import { changeBrowserSite } from "../server/store/browser-sites.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { pairedReadFixture } from "./helpers/paired-read.ts";
import { waitsForApproval } from "./helpers/wait-for-approval.ts";

const refused = /permission.*changed|changed.*permission|expired/i;
const tool = (over: Partial<ToolSpec>): ToolSpec => ({ name: "fixture_read", label: "Read", description: "Read", parameters: {},
  running: () => "Reading", run: () => ({ text: "ok", summary: "Read" }), ...over });

async function call(t: TestContext, spec: ToolSpec, args: Record<string, unknown> = {}) {
  const chat: Chat = { id: "first", title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false, waiting: null,
    pinned: false, memoryPaused: true, preview: "", privateSources: [] };
  const run = new RunSession(LOCAL_USER, chat, { provider: "fixture", id: "fixture", name: "Fixture" }, [spec]);
  t.after(() => run.stop());
  const work = run.callTool("fixture", spec.name, args, AbortSignal.timeout(5000));
  while (await waitsForApproval(run, work)) {
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card && run.decide({ partId: card.id, decision: "approve", via: "click" }));
  }
  return work;
}

// The real mail tools. The signed card reaches the runtime through the real session route while the request waits.
// A draft looks up its folder before it is reviewed, so the choice can also arrive in the middle of the review.
for (const [phase, name, args] of [
  ["read", "imap_mail_search", { query: "invoice" }],
  ["folder lookup before a draft", "imap_mail_draft", { to: "friend@example.test", subject: "Planning", body: "Hello" }],
] as const) {
  it("Always allow on the broker's account card completes the mail " + phase + " it interrupted", { timeout: 10000 }, async t => {
    const { sign, list, account, conn, calls } = await pairedReadFixture(t, true);
    conn.live = true;
    await syncDirectAccountsFromBroker();
    calls.mock.mockImplementation(async (...params: unknown[]) => JSON.stringify(params).includes('"placement"')
      ? { folder: "Drafts", kind: "share" } : name === "imap_mail_draft" ? { note: "Saved" } : []);
    const spec = buildDirectMailTools("imap-mail").find(s => s.name === name);
    assert.ok(spec);
    const answers: string[] = [];
    const state = { done: false };
    const work = withChatDispatch("first", () => call(t, spec, { ...args, account: "reader@example.test" })).finally(() => { state.done = true; });
    while (!state.done) {
      const { pending } = await list();
      if (pending) {
        const action = pending.onceOnly ? "once" : "always";
        answers.push(action);
        await sign("permissions/dispatch", { action, permission: pending });
      }
      await new Promise(resolve => setImmediate(resolve));
    }
    const result = await work;
    assert.equal(result.isError, false, result.text);
    assert.equal(answers.filter(a => a === "always").length, 1);
    assert.deepEqual(conn.accountReadGrants, [{ accountId: account.id, connectedAt: account.connectedAt }]);
  });
}

const settings = () => user(LOCAL_USER).settings;
const site = { origin: "https://listings.example.test", permission: "actions" } as const;
const owners = {
  "Garmin reads": { spec: (run: ToolSpec["run"]) => withHealthGate("garmin", [tool({ run })])[0]!,
    widen: () => setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "allow" }),
    revoke: () => setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "chat" }) },
  "a browser site": { spec: (run: ToolSpec["run"]) => tool({ run, dispatchPolicyKey: () => JSON.stringify([permissionRevision(settings()), settings().browserSitePermissions]) }),
    widen: () => changeBrowserSite(LOCAL_USER, site, true), revoke: () => changeBrowserSite(LOCAL_USER, site, false) },
};
for (const [name, { spec, widen, revoke }] of Object.entries(owners)) {
  for (const [change, survives] of [["widen", true], ["revoke", false], ["revoke then widen", false], ["widen then revoke", false]] as const) {
    it(name + ": " + change + " while a call waits " + (survives ? "completes" : "stops") + " it", { timeout: 10000 }, async t => {
      await pairedReadFixture(t);
      await revoke();
      if (change === "revoke") await widen();
      const result = await call(t, spec(async () => {
        if (change.startsWith("revoke")) await (change === "revoke" ? revoke() : (await widen(), revoke()));
        if (change.includes("widen")) await widenPermission<unknown>(widen);
        if (change.endsWith("then revoke")) await revoke();
        // Any provider request rechecks the live permissions first. This one needs no account.
        await getBrokerClient().call("web.send", { id: "missing" }).catch((error: Error) => { if (refused.test(error.message)) throw error; });
        return { text: "ok", summary: "Read" };
      }));
      assert.equal(result.isError, !survives, result.text);
      if (!survives) assert.match(result.text, refused);
      await revoke();
    });
  }
}

it("a save that fails, or an unrelated account change, never adopts new permissions", { timeout: 10000 }, async t => {
  const { conn } = await pairedReadFixture(t);
  for (const save of [
    () => { commitConnectionPolicy(conn, { access: "read" }); throw new Error("disk"); },
    undefined,
  ]) {
    commitConnectionPolicy(conn, { access: "ask" });
    const result = await call(t, tool({ app: "imap-mail", review: () => ({ outcome: "allow", readOnly: true }), run: async () => {
      if (save) assert.throws(() => widenPermission(save), /disk/);
      else commitConnectionPolicy(conn, { access: "read" });
      await getBrokerClient().call("web.send", { id: "missing" });
      return { text: "ok", summary: "Read" };
    } }));
    assert.match(result.text, refused);
  }
});
