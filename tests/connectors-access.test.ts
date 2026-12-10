import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appForSlug, isLasting, otherAppId, reviewKind, trustForSlug } from "../server/connectors/access.ts";

describe("connector access classification", () => {
  it("maps toolkit slugs strictly on word boundaries", () => {
    assert.equal(appForSlug("GMAIL_SEND_EMAIL"), "gmail");
    assert.equal(appForSlug("GOOGLECALENDAR_CREATE_EVENT"), "google-calendar");
    assert.equal(appForSlug("ONE_DRIVE_LIST_FILES"), "onedrive");
    assert.equal(appForSlug("ONEDRIVE_UPLOAD_FILE"), "onedrive");
    assert.equal(appForSlug("SLACK_POST_MESSAGE"), "slack");
    // Boundary check: SLACKBOT_SEND must NOT be misclassified as Slack.
    assert.equal(appForSlug("SLACKBOT_SEND"), undefined);
    assert.equal(appForSlug("GITHUB_CREATE_ISSUE"), undefined);
  });

  it("extracts stable identifiers for uncatalogued apps", () => {
    assert.equal(otherAppId("GITHUB_CREATE_ISSUE", ["github"]), "github");
    assert.equal(otherAppId("linear_list_projects", ["linear"]), "linear");
    assert.equal(otherAppId("___"), "unknown");
  });

  it("classifies read vs mutating action kinds conservatively", () => {
    assert.equal(reviewKind("GMAIL_LIST_MESSAGES", {}, trustForSlug("GMAIL_LIST_MESSAGES")), null);
    assert.equal(reviewKind("GOOGLEDRIVE_FIND_FILE", {}, trustForSlug("GOOGLEDRIVE_FIND_FILE")), null);
    assert.equal(reviewKind("GMAIL_SEND_EMAIL"), "send");
    assert.equal(reviewKind("SLACK_POST_MESSAGE"), "send");
    assert.equal(reviewKind("GOOGLEDRIVE_SHARE_FILE"), "share");
    assert.equal(reviewKind("GOOGLEDRIVE_ADD_PERMISSION"), "share");
    assert.equal(reviewKind("GMAIL_DELETE_MESSAGE"), "delete");
    assert.equal(reviewKind("GOOGLECALENDAR_CANCEL_EVENT"), "delete");
    assert.equal(reviewKind("GOOGLECALENDAR_CREATE_EVENT", { attendees: ["a@example.com"] }), "invite");
    assert.equal(reviewKind("GOOGLECALENDAR_CREATE_EVENT", { title: "Focus time" }), "write");
    // Unrecognized slugs are never assumed to be read-only.
    assert.equal(reviewKind("CUSTOM_FROBNICATE"), "write");
    // Execution verbs combined with read prefixes must NEVER downgrade to read-only.
    assert.equal(reviewKind("get_shell_output"), "write");
    assert.equal(reviewKind("fetch_eval"), "write");
    assert.equal(reviewKind("show_exec_result"), "write");
    // camelCase / PascalCase tool names must be tokenized accurately.
    assert.equal(reviewKind("deleteFile"), "delete");
    assert.equal(reviewKind("sendEmail"), "send");
    assert.equal(reviewKind("shareDocument"), "share");
    assert.equal(reviewKind("removeUser"), "delete");
    assert.equal(reviewKind("listFiles"), null);
    // Ambiguous / side-effectful names like query, fetch, and export must NOT silently pass as reads.
    assert.equal(reviewKind("queryDatabase"), "write");
    assert.equal(reviewKind("fetchUrl"), "write");
    assert.equal(reviewKind("export_all_data"), "write");
  });

  it("identifies lasting automation rules that always require confirmation", () => {
    assert.equal(isLasting("GMAIL_CREATE_FILTER"), true);
    assert.equal(isLasting("GMAIL_UPDATE_FORWARDING"), true);
    assert.equal(isLasting("SLACK_CREATE_WEBHOOK"), true);
    assert.equal(isLasting("GMAIL_LIST_FILTERS", trustForSlug("GMAIL_LIST_FILTERS")), false);
    assert.equal(isLasting("GMAIL_SEND_EMAIL"), false);
  });
});
