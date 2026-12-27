import assert from "node:assert/strict";
import { it } from "node:test";
import { auditSkillConnectionCopy, auditSkillRequirements } from "../scripts/skill-connection-audit.ts";
import { getExtensionDetail, listExtensions, readReadyExtension, searchReadyExtensionsAsync } from "../server/core/plugins.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { CONNECTION_GROUPS, resolveRequirement } from "../shared/connection-requirements.ts";
import { APP_IDS, type AppId } from "../shared/types/connections.ts";

const workflows = ["inbox-triage", "meeting-prep", "weekly-review"];

function setup(...ready: AppId[]) {
  const state = resetUser(LOCAL_USER);
  for (const id of workflows) state.enabledExtensions[id] = true;
  for (const c of state.connections) if (ready.includes(c.app)) c.state = "ready";
  return state;
}

it("rejects provider pins and invalid raw skill requirements before loading or translating them", () => {
  assert.deepEqual(auditSkillRequirements(["email", "calendar", "drive", "google-docs"]), []);
  for (const app of Object.values(CONNECTION_GROUPS).flat()) {
    assert.match(auditSkillRequirements([app]).join(), /pinning/);
  }
  assert.match(auditSkillRequirements("[email]").join(), /indented list/);
  assert.match(auditSkillRequirements(["emial"]).join(), /unknown/);
  assert.match(auditSkillRequirements(["email", "email"]).join(), /duplicate/);
  assert.match(auditSkillConnectionCopy("triage", ["email"], '["имейл", "gmail"]').join(), /generic/);
  assert.match(auditSkillConnectionCopy("prep", ["calendar"], "Connect Google Calendar").join(), /generic/);
  assert.match(auditSkillConnectionCopy("drafts", [], "Do you use Gmail or Microsoft 365 for drafts?").join(), /mailbox/);
  assert.match(auditSkillConnectionCopy("drafts", [], "Reply in the thread on Gmail and on Microsoft 365.").join(), /mailbox/);
  assert.match(auditSkillConnectionCopy("drafts", [], "Outlook или Yahoo Mail").join(), /mailbox/);
  assert.match(auditSkillConnectionCopy("drafts", [], "Offer build-connector").join(), /unknown/);
  assert.deepEqual(auditSkillConnectionCopy("unswitch-guide", [], "Choose Gmail or Microsoft 365 for a custom domain."), []);
});

it("requires an explicit decision about skill support when the connector catalog changes", () => {
  const standalone: AppId[] = [
    "google-docs", "google-sheets", "google-slides", "slack", "notion", "google-meet", "microsoft-teams", "zoom",
  ];
  const grouped = new Set<AppId>(Object.values(CONNECTION_GROUPS).flat());
  assert.deepEqual(APP_IDS.filter(app => !grouped.has(app)).sort(), standalone.sort(),
    "Add new providers to CONNECTION_GROUPS or classify them as standalone apps");
});

it("checks each supported provider independently, including Outlook in both roles and unrelated apps in neither", () => {
  const mail = new Set(["gmail", "outlook", "imap-mail", "icloud-mail", "proton-mail", "yahoo-mail"]);
  const calendars = new Set(["google-calendar", "outlook", "mac-calendar", "caldav-calendar", "icloud-calendar"]);
  assert.deepEqual(new Set(CONNECTION_GROUPS.email), mail);
  assert.deepEqual(new Set(CONNECTION_GROUPS.calendar), calendars);
  assert.deepEqual(new Set(CONNECTION_GROUPS.drive), new Set(["google-drive", "onedrive", "icloud-drive", "dropbox"]));

  const state = setup();
  for (const app of APP_IDS) {
    for (const c of state.connections) c.state = c.app === app ? "ready" : "needs-setup";
    for (const id of workflows) {
      const expected = mail.has(app) && (id === "inbox-triage" || calendars.has(app));
      const detail = getExtensionDetail(LOCAL_USER, id);
      assert.deepEqual(detail?.requires.slice().sort(), id === "inbox-triage" ? ["email"] : ["calendar", "email"]);
      assert.equal(detail?.state, expected ? "ready" : "needs-attention", id + " with " + app);
      assert.equal(readReadyExtension(LOCAL_USER, id).ok, expected, id + " with " + app);
    }
    assert.equal(resolveRequirement("gmail", state.connections).ready.length, Number(app === "gmail"));
    assert.equal(resolveRequirement("drive", state.connections).ready.length, Number(["google-drive", "onedrive", "icloud-drive", "dropbox"].includes(app)));
  }
});

it("accepts mixed providers and rechecks availability for search, load and scheduled runs", async () => {
  const state = setup("imap-mail", "caldav-calendar", "gmail");
  const scheduled = (id: string) => readReadyExtension(LOCAL_USER, id, undefined, { scheduled: true }).ok;
  const search = async (scheduled: boolean) => (await searchReadyExtensionsAsync(LOCAL_USER, {
    query: "IMAP inbox", category: "productivity", scheduled,
  })).matches.map(m => m.id);
  setScheduledAccess(state, "gmail", false);
  assert.ok(workflows.every(scheduled));
  assert.ok((await search(true)).includes("inbox-triage"));
  setScheduledAccess(state, "caldav-calendar", false);
  assert.deepEqual(workflows.filter(scheduled), ["inbox-triage"]);
  setScheduledAccess(state, "imap-mail", false);
  assert.deepEqual(workflows.filter(scheduled), []);
  assert.ok(!(await search(true)).includes("inbox-triage"));
  assert.ok((await search(false)).includes("inbox-triage"));
  setScheduledAccess(state, "gmail", true);
  assert.ok(scheduled("inbox-triage"));
  setScheduledAccess(state, "composio", false);
  assert.equal(scheduled("inbox-triage"), false);
  setScheduledAccess(state, "imap-mail", true);
  assert.ok(scheduled("inbox-triage"));

  const imap = state.connections.find(c => c.app === "imap-mail")!;
  imap.state = "disabled";
  assert.equal(scheduled("inbox-triage"), false);
  state.connections.find(c => c.app === "gmail")!.state = "needs-attention";
  assert.ok(listExtensions(LOCAL_USER).filter(s => workflows.includes(s.id)).every(s => s.state === "needs-attention"));
  assert.ok(!(await search(false)).includes("inbox-triage"));
  imap.state = "ready";
  assert.ok(workflows.every(id => readReadyExtension(LOCAL_USER, id).ok));
});
