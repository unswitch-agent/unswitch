import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appForSlug, classifyAction, otherAppId, trustForSlug } from "../server/connectors/access.ts";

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
    assert.equal(classifyAction("GMAIL_LIST_MESSAGES", {}, trustForSlug("GMAIL_LIST_MESSAGES")).kind, null);
    assert.equal(classifyAction("GOOGLEDRIVE_FIND_FILE", {}, trustForSlug("GOOGLEDRIVE_FIND_FILE")).kind, null);
    assert.equal(classifyAction("GMAIL_SEND_EMAIL").kind, "send");
    assert.equal(classifyAction("SLACK_POST_MESSAGE").kind, "send");
    assert.equal(classifyAction("GOOGLEDRIVE_SHARE_FILE").kind, "share");
    assert.equal(classifyAction("GOOGLEDRIVE_ADD_PERMISSION").kind, "share");
    assert.equal(classifyAction("GMAIL_DELETE_MESSAGE").kind, "delete");
    assert.equal(classifyAction("GOOGLECALENDAR_CANCEL_EVENT").kind, "delete");
    assert.equal(classifyAction("GOOGLECALENDAR_CREATE_EVENT", { attendees: ["a@example.com"] }).kind, "invite");
    assert.equal(classifyAction("GOOGLECALENDAR_CREATE_EVENT", { title: "Focus time" }).kind, "write");
    // Unrecognized slugs are never assumed to be read-only.
    assert.equal(classifyAction("CUSTOM_FROBNICATE").kind, "write");
    // Execution verbs combined with read prefixes must NEVER downgrade to read-only.
    assert.equal(classifyAction("get_shell_output").kind, "write");
    assert.equal(classifyAction("fetch_eval").kind, "write");
    assert.equal(classifyAction("show_exec_result").kind, "write");
    // camelCase / PascalCase tool names must be tokenized accurately.
    assert.equal(classifyAction("deleteFile").kind, "delete");
    assert.equal(classifyAction("sendEmail").kind, "send");
    assert.equal(classifyAction("shareDocument").kind, "share");
    assert.equal(classifyAction("removeUser").kind, "delete");
    assert.equal(classifyAction("listFiles").kind, null);
    // Ambiguous / side-effectful names like query, fetch, and export must NOT silently pass as reads.
    assert.equal(classifyAction("queryDatabase").kind, "write");
    assert.equal(classifyAction("fetchUrl").kind, "write");
    assert.equal(classifyAction("export_all_data").kind, "write");
  });

  it("identifies lasting automation rules that always require confirmation", () => {
    assert.equal(classifyAction("GMAIL_CREATE_FILTER").lasting, true);
    assert.equal(classifyAction("GMAIL_UPDATE_FORWARDING").lasting, true);
    assert.equal(classifyAction("SLACK_CREATE_WEBHOOK").lasting, true);
    assert.equal(classifyAction("GMAIL_LIST_FILTERS", {}, trustForSlug("GMAIL_LIST_FILTERS")).lasting, false);
    assert.equal(classifyAction("GMAIL_SEND_EMAIL").lasting, false);
  });
});
