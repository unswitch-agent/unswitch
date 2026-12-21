// Runs one step of formal/change-machine.ts through the real session, permission store and disclosure broker.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before } from "node:test";
import { transition, type Change, type Check, type Grants, type Step } from "../../formal/change-machine.ts";
import { composioSpecs } from "../../server/connectors/composio/index.ts";
import { commitConnectionPolicy } from "../../server/connectors/connection-permissions.ts";
import { reviewDirectAction, syncDirectConnections, upsertDirectSecretAsync } from "../../server/connectors/direct/store.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { RunSession } from "../../server/engine/session.ts";
import { _reloadFromDiskForTest, DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../../server/store/db.ts";
import { recipientSendScopes } from "../../shared/sensitive-changes.ts";
import { offerTrust } from "../../shared/consent-registry.ts";
import { isDirectApp, type ActionKind, type AppId, type ApprovalPart, type Chat, type DirectAppId } from "../../shared/types.ts";
import { confirmedBatch } from "./batch-receipt.ts";
import { startTestBroker } from "./broker-harness.ts";
import { hostedExamples } from "./hosted-operation-examples.ts";
import { waitsForApproval } from "./wait-for-approval.ts";

const uid = LOCAL_USER;
const BATCH = "COMPOSIO_MULTI_EXECUTE_TOOL";
let verdict: Exclude<Check, "matched"> = "low";
const PRIVATE = "fixture_12001";
const withPrivateValue = (args: Record<string, unknown>) =>
  JSON.parse(JSON.stringify(args).replaceAll("Minutes", "Minutes " + PRIVATE)) as Record<string, unknown>;
const broker = startTestBroker({
  dataDir: mkdtempSync(join(DATA_DIR, "change-broker-")), classifyDisclosureForTest: async () => verdict,
});
after(() => broker.close());

// Literal expectations, so a production change cannot move its own goalposts.
const standing = new Set<string>([
  "GMAIL_BATCH_MODIFY_MESSAGES", "GMAIL_ADD_LABEL_TO_EMAIL", "GMAIL_MODIFY_THREAD_LABELS",
  "GMAIL_CREATE_LABEL", "OUTLOOK_UPDATE_EMAIL", "SLACK_SET_READ_CURSOR_IN_A_CONVERSATION",
  "NOTION_UPDATE_PAGE", "NOTION_UPDATE_ROW_DATABASE", "GOOGLECALENDAR_PATCH_EVENT",
  "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN", "GOOGLESHEETS_VALUES_UPDATE",
  "GOOGLESHEETS_CREATE_GOOGLE_SHEET1", "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", "GOOGLESLIDES_CREATE_PRESENTATION",
  "ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA",
]);

export interface Subject { name: string; app: AppId; change: Change; tool: string; args: Record<string, unknown>; specs: (sent: () => void) => ToolSpec[] }

// Meetings that record, or that people can enter unapproved, need their own permission.
const openMeetings: Record<string, [string, ActionKind, Record<string, unknown>][]> = {
  "google-meet": [["GOOGLEMEET_CREATE_MEET", "share", { config: { accessType: "OPEN" } }]],
  "microsoft-teams": [["MICROSOFT_TEAMS_CREATE_MEETING", "write", { subject: "Minutes", start_date_time: "2026-12-12T08:00:00Z",
    end_date_time: "2026-12-12T09:00:00Z", record_automatically: true }]],
  zoom: [["ZOOM_CREATE_A_MEETING", "write", { topic: "Minutes", settings__join__before__host: true }]],
};
const examples = [...Object.entries(hostedExamples).map(([app, list]) => [app, list, ""] as const),
  ...Object.entries(openMeetings).map(([app, list]) => [app, list, " open"] as const)];
const hosted: Subject[] = examples.flatMap(([app, list, suffix]) => list.flatMap(([slug, decision, args = {}]) => {
  if (decision === "automatic" || decision === "handoff") return [];
  return [{
    name: slug + suffix, app: app as AppId, tool: BATCH,
    change: { kind: decision, approval: standing.has(slug) ? "standing" as const : "sensitive" as const,
      publishes: slug === "GOOGLECALENDAR_CREATE_EVENT", text: JSON.stringify(args).includes("Minutes") },
    args: { tools: [{ tool_slug: slug, account: "fixture@example.test", arguments: args }] },
    specs: (sent: () => void) => composioSpecs(uid, [{
      name: BATCH,
      inputSchema: { type: "object" as const, properties: { tools: { items: { properties: { account: { type: "string" } } } } } },
    }], async (_name, input) => { sent(); return confirmedBatch(input); }),
  }];
}));

type DirectScope = NonNullable<NonNullable<Parameters<typeof reviewDirectAction>[4]>["sensitive"]>;
function direct(app: DirectAppId, change: Change, sensitive?: DirectScope): Subject {
  return {
    name: app + "." + change.kind + "." + change.approval, app, change, tool: "fixture_change", args: { text: "Minutes" },
    specs: sent => [{
      name: "fixture_change", app, label: "Change", description: "Change", live: true, parameters: {}, running: () => "Changing",
      review: (_args, ctx) => reviewDirectAction(ctx.userId, app, change.kind,
        () => ({ kind: change.kind, app, title: "Change", fields: [] }),
        { ...ctx, accountId: connection(app).accounts![0]!.id, sensitive }),
      run: () => { sent(); return { text: "Done", summary: "Done" }; },
    }],
  };
}
// Calendars and iCloud Drive check the real request against the reviewed event or folder, so a
// fixture request cannot be delivered. They share this gate but are not replayed here.
const mail = ["icloud-mail", "proton-mail", "yahoo-mail", "imap-mail"] as const;
const directSubjects = mail.flatMap(app => [
  direct(app, { kind: "write", approval: "standing", publishes: false, text: true }),
  direct(app, { kind: "share", approval: "sensitive", publishes: true, text: true }, [{ effect: "moveMail", target: "Archive" }]),
  direct(app, { kind: "delete", approval: "sensitive", publishes: true, text: true }, [{ effect: "trashMail", target: "Trash" }]),
  direct(app, { kind: "send", approval: "sensitive", publishes: true, text: true }, recipientSendScopes(["guest@example.test"])),
]);
before(async () => {
  for (const app of mail) {
    await upsertDirectSecretAsync(uid, { app, email: "fixture@example.test", password: "fixture",
      ...(app === "imap-mail" ? { imapHost: "imap.example.test", smtpHost: "smtp.example.test" } : {}), });
  }
});

const connection = (app: AppId) => user(uid).connections.find(c => c.app === app)!;

export function connect({ app }: Subject) {
  resetUser(uid);
  if (isDirectApp(app)) syncDirectConnections(uid, app);
  const conn = connection(app);
  Object.assign(conn, { state: "ready", live: true, access: "ask", readPolicy: "allow", disclosurePolicy: "ask", standing: [],
    userDisabled: false, uninstalled: false, disconnected: false,
    ...(isDirectApp(app) ? {} : { accounts: [{ id: "fixture-local", composioId: "ca_fixture", label: "fixture@example.test", connectedAt: 1, status: "active" }] }) });
  flush();
}

let serial = 0;
/** One step through the real session. The card, the saved grants and the delivery must all match the model. */
export async function replay(subject: Subject, held: Grants, step: Step, trace: string): Promise<Grants> {
  const { change, app } = subject;
  const expected = transition(change, held, step);
  let sent = 0;
  if (step === "restart") _reloadFromDiskForTest();
  else if (step === "revoke-action") commitConnectionPolicy(connection(app), { standing: [] });
  else if (step === "revoke-trust") commitConnectionPolicy(connection(app), { disclosurePolicy: "ask" });
  else {
    const matched = step.check === "matched";
    verdict = step.check === "matched" ? "low" : step.check;
    const account = connection(app).accounts![0]!;
    const chat: Chat = { id: "change-" + ++serial, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null,
      running: false, waiting: null, pinned: false, memoryPaused: true, preview: "",
      privateSources: step.source === "none" ? [] : [step.source === "own" ? app + ":" + (account.composioId ?? account.id) : "notes"] };
    user(uid).chats.push(chat);
    const run = new RunSession(uid, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, subject.specs(() => { sent++; }));
    if (matched) run.recordPromptSource("notes", false, PRIVATE);
    const work = run.callTool(chat.id, subject.tool, matched ? withPrivateValue(subject.args) : subject.args, AbortSignal.timeout(4000));
    const cards = () => run.current.parts?.filter((p): p is ApprovalPart => p.type === "approval") ?? [];
    try {
      if (await waitsForApproval(run, work)) {
        const card = cards().find(p => p.status === "pending");
        assert.ok(card, trace);
        const shown = card.remember && card.remember.kind + (offerTrust(card.remember) ? "+trust" : "");
        assert.equal(card.canAlways ? shown : "once", expected.card, trace);
        assert.equal(sent, 0, trace);
        assert.ok(run.decide({ partId: card.id, decision: step.answer === "deny" ? "deny" : "approve",
          via: step.answer === "voice" ? "voice" : "click", always: step.answer === "always" }), trace);
      }
      assert.equal(await waitsForApproval(run, work), false, trace + " asked twice in one call");
      const result = await work;
      assert.equal(result.isError, !expected.delivers, trace + " " + result.text);
      assert.equal(cards().length, expected.card ? 1 : 0, trace);
      if (cards()[0]) assert.equal(!!cards()[0]!.savedConsent, step.answer === "always", trace);
    } finally { run.stop(); await work; }
  }
  assert.equal(sent, Number(expected.delivers), trace);
  const conn = connection(app);
  assert.deepEqual({ action: conn.standing.length > 0, trust: conn.disclosurePolicy === "trust" }, expected.next, trace);
  return expected.next;
}

export const subjects = [...hosted, ...directSubjects];
