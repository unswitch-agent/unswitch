import assert from "node:assert/strict";
import { it } from "node:test";
import type { AppId } from "../shared/types.ts";
import { connectorWebTargets } from "../shared/web-policy.ts";
import { evaluateWebRules } from "../server/security/web-policy-eval.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { localReadLookup } from "../server/connectors/composio/catalog.ts";
import { plannedCalls } from "../server/connectors/composio/dispatch.ts";
import { matchBuiltInConnectors } from "../server/connectors/composio/lookup.ts";
import { catalogEffect, effectiveAccountScope, unsupportedDelivery } from "../server/connectors/composio/operations.ts";
import { withoutZoomCredentials } from "../server/connectors/composio/payload.ts";
import { citationKeys, ReadReferences } from "../server/connectors/composio/read-references.ts";
import { consentLinks } from "../server/connectors/composio/tool-response.ts";
import { appForSlug, isBuiltInToolkit, isBuiltInToolkitHandle, otherAppId } from "../server/connectors/composio/toolkits.ts";

it("discovers meeting apps locally and keeps other Zoom products separate", () => {
  resetUser(LOCAL_USER);
  for (const [query, app] of [["Meet", "google-meet"], ["MS Teams", "microsoft-teams"], ["Zoom Meetings", "zoom"]]) {
    assert.equal(matchBuiltInConnectors(LOCAL_USER, query)[0]?.builtInApp, app);
  }
  const guide = (use_case: string) => localReadLookup({ queries: [{ use_case }] });
  assert.match(guide("list Google Meet transcripts")!, /GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES/);
  assert.match(guide("read Teams chats")!, /MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES/);
  assert.match(guide("list Zoom meetings")!, /ZOOM_LIST_MEETINGS/);
  assert.equal(guide("list GitHub teams"), undefined);
  assert.equal(guide("list ZoomInfo contacts"), undefined);
  assert.equal(appForSlug("MICROSOFT_TEAMS_LIST_ONLINE_MEETINGS", ["microsoft"]), "microsoft-teams");
  for (const id of ["zoom_phone", "zoom_chat", "zoom_contact_center"]) {
    const slug = id.toUpperCase() + "_LIST_USERS";
    assert.equal(guide("list " + id.replaceAll("_", " ") + " users"), undefined);
    assert.equal(isBuiltInToolkit(id), false);
    assert.equal(isBuiltInToolkitHandle(id + "_fixture"), false);
    assert.equal(appForSlug(slug, [id]), undefined);
    assert.equal(otherAppId(slug, [id]), id);
  }
});

it("protects meeting API and web endpoints from raw web access without blocking unrelated sites", () => {
  const services = (["google-meet", "microsoft-teams", "zoom"] as const)
    .flatMap(app => connectorWebTargets[app].map(target => ({ app, name: app, target })));
  const decision = (url: string) => evaluateWebRules(url, "GET", [], services, []).decision;
  for (const target of [
    "meet.google.com/abc-defg-hij", "meet.googleapis.com/v2/conferenceRecords", "zoom.us/j/1", "api.zoom.us/v2/users/me/meetings",
    "teams.microsoft.com/l/chat", "teams.cloud.microsoft", "graph.microsoft.com/v1.0/me/chats", "graph.microsoft.com/v1.0/me/onlineMeetings",
  ]) assert.equal(decision("https://" + target), "deny", target);
  assert.equal(decision("https://zoom.us.example.test/j/1"), "review");
  assert.equal(decision("https://graph.microsoft.com/v1.0/me/drive"), "review");
});

it("accepts provider consent only with the matching app and a single Composio callback", () => {
  const providers = [
    ["google-meet", "googlemeet", "https://accounts.google.com/o/oauth2/v2/auth"],
    ["microsoft-teams", "microsoft_teams", "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"],
    ["zoom", "zoom", "https://zoom.us/oauth/authorize"],
  ] as const;
  const callback = encodeURIComponent("https://backend.composio.dev/oauth/callback");
  const names = new Map<AppId, string>();
  for (const [app, toolkit, base] of providers) {
    const url = base + "?client_id=fixture&response_type=code&redirect_uri=" + callback;
    const links = (redirect_url: string, toolkit_slug: string = toolkit) => consentLinks({ toolkit_slug, redirect_url }, names);
    assert.deepEqual(links(url).map(link => link.app), [app]);
    assert.deepEqual(links(url, app === "zoom" ? "googlemeet" : "zoom"), []);
    assert.deepEqual(links(url.replace(callback, "https://other.example.test/callback")), []);
    assert.deepEqual(links(url + "&redirect_uri=https://other.example.test/callback"), []);
    assert.deepEqual(links(url.replace(new URL(base).hostname, "login.example.test")), []);
  }
});

it("limits Teams posts to reviewed text, checks meeting audiences and blocks Zoom download tokens", () => {
  const post = "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE";
  const [chat, meeting] = plannedCalls({ tools: [
    { tool_slug: post, arguments: { chat_id: "19:fixture@thread.v2", content: "Minutes" } },
    { tool_slug: "MICROSOFT_TEAMS_CREATE_MEETING", arguments: { subject: "Project", start_date_time: "2026-12-12T08:00:00Z", end_date_time: "2026-12-12T09:00:00Z" } },
  ] });
  assert.equal(chat.args.content_type, "text");
  assert.equal(meeting.args.record_automatically, false);
  assert.equal(unsupportedDelivery(post, chat.args), undefined);
  for (const extra of [{ content_type: "html" }, { attachments: [{}] }, { mentions: [{}] }, { hostedContents: [{}] }]) {
    assert.match(unsupportedDelivery(post, { ...chat.args, ...extra })!, /plain text/);
  }
  assert.equal(catalogEffect(meeting.slug, { ...meeting.args, participants: [{}] }), "share");
  assert.equal(catalogEffect("GOOGLEMEET_CREATE_MEET", { config: { accessType: "OPEN" } }), "share");
  assert.equal(catalogEffect("ZOOM_CREATE_A_MEETING", { settings__meeting__invitees: [{ email: "guest@example.test" }] }), "invite");
  assert.match(unsupportedDelivery("ZOOM_GET_MEETING_RECORDINGS", { include_fields: "download_access_token" })!, /Zoom/);
  for (const app of ["microsoft-teams", "zoom"] as const) {
    assert.equal(effectiveAccountScope(app, {}), "me");
    assert.notEqual(effectiveAccountScope(app, { user_id: "another" }), "me");
    assert.throws(() => effectiveAccountScope(app, { user_id: "me", userId: "another" }));
  }
});

it("keeps Zoom join links and drops host credentials before generating any output", () => {
  const data = { start_url: "https://zoom.us/s/1?zak=fixture_private", join_url: "https://zoom.us/j/1", hostKey: "fixture_private" };
  for (const row of [data, JSON.stringify(data)]) {
    const payload = { data: { results: [
      { response: { data: row, data_preview: row, download_access_token: "fixture_private" } },
      { response: { data: { subject: "Unrelated" } } },
    ] } };
    const result = withoutZoomCredentials({ text: JSON.stringify(payload), structured: payload });
    assert.match(result.text, /zoom\.us\/j\/1/);
    assert.match(result.text, /Unrelated/);
    assert.doesNotMatch(result.text, /fixture_private|start_url|hostKey/);
    assert.deepEqual(result.structured, JSON.parse(result.text));
  }
  const text = withoutZoomCredentials({ text: "Host link " + data.start_url, structured: undefined }).text;
  assert.doesNotMatch(text, /fixture_private/);
});

it("reuses only structured meeting, transcript and message IDs from the right account and successful steps", () => {
  const refs = new ReadReferences();
  const list = { slug: "GOOGLEMEET_LIST_CONFERENCE_RECORDS", args: {} };
  const transcripts = { slug: "GOOGLEMEET_GET_TRANSCRIPTS_BY_CONFERENCE_RECORD_ID", args: { conference_record_id: "fixture" } };
  const entries = { slug: "GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES", args: { conference_record_id: "fixture", transcript_id: "valid" } };
  const chats = { slug: "MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS", args: {} };
  const messages = { slug: "MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES", args: { chat_id: "19:fixture@thread.v2", user_id: "me" } };
  const zoom = { slug: "ZOOM_LIST_MEETINGS", args: {} };
  const details = { slug: "ZOOM_GET_A_MEETING", args: { meeting_id: "99999999991" } };
  const calls = [list, transcripts, chats, zoom];
  const rows = [
    { conferenceRecords: [{ name: "conferenceRecords/fixture" }] },
    { transcripts: [{ name: "conferenceRecords/fixture/transcripts/valid" }, { name: "conferenceRecords/other/transcripts/wrong" }] },
    { value: [{ id: messages.args.chat_id, topic: "untrusted" }] },
    { meetings: [{ id: 99999999991 }] },
  ];
  const results = calls.map((call, index) => ({ index, tool_slug: call.slug, response: { successful: true, data: rows[index] } }));
  refs.observeBatch(["meet", "meet", "teams", "zoom"], calls, { successful: true, data: { results } });
  assert.ok(refs.permits("meet", transcripts, "conference_record_id", "fixture"));
  assert.ok(refs.permits("meet", entries, "transcript_id", "valid"));
  assert.ok(!refs.permits("meet", entries, "transcript_id", "wrong"));
  assert.ok(refs.permits("teams", messages, "chat_id", messages.args.chat_id));
  assert.ok(!refs.permits("teams", messages, "chat_id", "untrusted"));
  assert.ok(refs.permits("zoom", details, "meeting_id", details.args.meeting_id));
  assert.ok(!refs.permits("another", details, "meeting_id", details.args.meeting_id));
  assert.deepEqual(citationKeys(zoom, rows[3]), citationKeys(details, { id: 99999999991 }));
  const message = { value: [{ id: "1796200000001" }] };
  assert.notDeepEqual(citationKeys(messages, message), citationKeys({ ...messages, args: { chat_id: "19:other@thread.v2" } }, message));
  results[3].response.successful = false;
  refs.observeBatch(["meet", "meet", "teams", "another"], calls, { data: { results, success_count: 3, error_count: 1 } });
  assert.ok(!refs.permits("another", details, "meeting_id", details.args.meeting_id));
});
