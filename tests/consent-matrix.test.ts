import { deferred } from "./helpers/deferred.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
// Comprehensive end-to-end consent & sensitive-data trust verification across:
// 1. Obsidian Notes & local shared folders (including Obsidian's auto-created memory and external mail context)
// 2. Listed connected apps (Composio & Direct) with standardized disclosurePolicy ("ask" | "trust")
// 3. Built-in web tools (web_search, web_fetch, web_request) with broker-authoritative vault persistence
// 4. Selected chat model permissions (memory, tools, files, and sensitive-data check across providers)
// 5. Other Composio apps, Custom MCP servers, Podcast ElevenLabs, voice restrictions, and scheduled runs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Hono } from "hono";
import type { Exposure } from "../shared/disclosure.ts";
import type { ApprovalPart, Chat, FolderGrant } from "../shared/types.ts";
import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { buildDirectMailTools } from "../server/connectors/direct/mail.ts";
import { removeAllDirectAccountsAsync, upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { addMcpServer, customMcpToolSpecs, reviewMcpCall, updateMcpServer } from "../server/connectors/mcp.ts";
import { RunSession } from "../server/engine/session.ts";
import { _setSandboxStatusForTest, resetFileHelper } from "../server/files/sandbox/index.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { configureNotesPreferenceAsync } from "../server/notes/store.ts";
import { buildNotesTools } from "../server/notes/tools.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { folderRoutes } from "../server/routes/folders.ts";
import { mcpRoutes } from "../server/routes/mcp.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import * as gate from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { WEB_REQUEST, WEB_TOOLS } from "../server/tools/web.ts";
import { podcastPlugin } from "../plugins/podcast/server.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function freshChat(id: string, privateSources: string[] = []): Chat {
  return {
    id,
    title: "Consent Matrix",
    projectId: null,
    createdAt: 1,
    updatedAt: 1,
    model: null,
    pinned: false,
    memoryPaused: false,
    privateSources,
    running: false,
    waiting: null,
    preview: "",
  };
}

function pendingCard(session: RunSession): ApprovalPart | undefined {
  return (session.current.parts ?? []).findLast((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
}

async function waitForCard(session: RunSession, timeoutMs = 1500): Promise<ApprovalPart> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const card = pendingCard(session);
    if (card) return card;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("Timed out waiting for a pending approval card");
}

function allCards(session: RunSession): ApprovalPart[] {
  return (session.current.parts ?? []).filter((p): p is ApprovalPart => p.type === "approval");
}

describe("1. Obsidian vault & local shared folder consents", () => {
  const vaultDir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-consent-obs-")));
  const subReadDir = join(vaultDir, "ReadOnlySub");
  const subAskDir = join(vaultDir, "AskSub");
  mkdirSync(join(vaultDir, ".obsidian"), { recursive: true });
  mkdirSync(subReadDir, { recursive: true });
  mkdirSync(subAskDir, { recursive: true });
  writeFileSync(join(vaultDir, "To-Do.md"), "# To-Do\n\n- [ ] Existing task\n", "utf8");
  writeFileSync(join(vaultDir, "Scratch.md"), "# Scratch\n", "utf8");
  writeFileSync(join(subReadDir, "Locked.md"), "# Locked\n", "utf8");
  writeFileSync(join(subAskDir, "Careful.md"), "# Careful\n", "utf8");

  after(() => {
    resetFileHelper();
    _setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "test cleanup" });
    rmSync(vaultDir, { recursive: true, force: true });
  });

  it("honors Obsidian writePolicy: 'never' even with Obsidian's auto-memory and Gmail in chat, while keeping hard safety rails", async () => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker({ confirmHostPermission: async () => {} });
    _setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "active" });
    try {
      // Configure Obsidian through the real store flow (which auto-creates the always: true Obsidian memory!).
      const cfg = await configureNotesPreferenceAsync(LOCAL_USER, { provider: "obsidian", path: vaultDir });
      // Re-assert test OS sandbox flag in case the nested Seatbelt probe was unavailable inside an outer sandbox.
      _setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "active" });
      assert.equal(cfg.config.provider, "obsidian");
      const state = user(LOCAL_USER);
      const vaultGrant = state.folders.find((f) => f.path === vaultDir)!;
      assert.ok(vaultGrant, "Obsidian setup must create a FolderGrant for the vault");
      assert.equal(vaultGrant.writePolicy, "ask", "new folders start at Ask before changes");

      // Add nested stricter subfolders inside the vault.
      const roSub: FolderGrant = { id: "fld_ro_sub", name: "ReadOnlySub", path: subReadDir, mode: "read", writePolicy: "ask", addedAt: 1 };
      const askSub: FolderGrant = { id: "fld_ask_sub", name: "AskSub", path: subAskDir, mode: "write", writePolicy: "ask", addedAt: 1 };
      state.folders.push(roSub, askSub);

      // Simulate a realistic chat ("Update my to do items from my unread emails"):
      // Obsidian's own auto-created memory taints "memory", and reading unread emails taints "gmail" + externalUntrustedRead!
      const chat = freshChat("chat-obsidian-never", ["memory", "older-chat", "gmail"]);
      state.chats.push(chat);
      const specs = [...buildNotesTools(LOCAL_USER), ...FILE_TOOLS].map((s) =>
        s.name.startsWith("notes_") || s.name.startsWith("files_")
          ? {
              ...s,
              targetIdentity: async (a: Record<string, unknown>) => {
                const raw = String(a.path ?? "");
                const full = isAbsolute(raw) ? raw : join(vaultDir, raw);
                if (s.name === "notes_organize" && a.action === "create_folder") return "";
                return JSON.stringify({ path: full, kind: "file", exists: true, mode: 0o644, size: 32, notesRoot: vaultDir });
              },
              run: async () => ({ text: "ok", summary: "ok" }),
            }
          : s,
      );
      const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-test", name: "Test" }, specs);
      session.begin();

      // A. Under writePolicy: "ask", notes_write AND notes_organize MUST offer "Don't ask again" for the vault even with memory + gmail!
      const askWrite = session.callTool("nw-ask", "notes_write", { path: "To-Do.md", content: "- [ ] Reply to Bob\n", mode: "append" });
      const card1 = await waitForCard(session);
      assert.equal(card1.canAlways, true, "Obsidian write card must offer Don't ask again even with memory+gmail in chat");
      assert.equal(card1.folderScope, vaultDir);

      // Spoken consent with always: true MUST be rejected and NEVER mutate writePolicy.
      assert.equal(session.decide({ partId: card1.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(session.decide({ partId: card1.id, decision: "approve", via: "voice" }), true);
      assert.equal((await askWrite).isError, false);
      assert.equal(vaultGrant.writePolicy, "ask", "spoken approval must never flip writePolicy to never");

      // notes_organize (create_folder) under writePolicy: "ask" also offers Don't ask again for the vault!
      const askOrg = session.callTool("no-ask", "notes_organize", { action: "create_folder", path: "InboxSub" });
      const card2 = await waitForCard(session);
      assert.equal(card2.canAlways, true, "notes_organize must offer Don't ask again for the Obsidian vault");
      assert.equal(card2.folderScope, vaultDir);

      // Clicking "Don't ask again" flips vaultGrant.writePolicy to "never"!
      assert.equal(session.decide({ partId: card2.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await askOrg).isError, false);
      assert.equal(vaultGrant.writePolicy, "never", "clicking Don't ask again must set vault writePolicy to never");

      // B. Now with writePolicy: "never", ALL ordinary Obsidian writes/organize/files_edit/files_write pass WITHOUT asking,
      //    EVEN with memory + older-chat + gmail in privateSources!
      const beforeCards = allCards(session).length;
      assert.equal((await session.callTool("nw-never", "notes_write", { path: "To-Do.md", content: "- [ ] From Gmail", mode: "append" })).isError, false);
      assert.equal((await session.callTool("no-mkdir-never", "notes_organize", { action: "create_folder", path: "EmailTasks" })).isError, false);
      assert.equal((await session.callTool("no-rename-never", "notes_organize", { action: "rename", path: "Scratch.md", new_path: "Archive.md" })).isError, false);
      assert.equal((await session.callTool("fw-never", "files_write", { path: join(vaultDir, "Summary.md"), content: "# Summary" })).isError, false);
      assert.equal(
        (await session.callTool("fe-never", "files_edit", {
          path: join(vaultDir, "To-Do.md"),
          edits: [{ old_text: "Existing task", new_text: "Updated task" }],
        })).isError,
        false,
      );
      assert.equal(allCards(session).length, beforeCards, "zero approval cards should appear when vault writePolicy is never");

      // C. Hard safety rails STILL hold under writePolicy: "never"!
      // 1. Active Obsidian/Markdown syntax (dataviewjs / remote tracking pixel) is REFUSED.
      assert.equal((await session.callTool("bad-dv", "notes_write", { path: "To-Do.md", content: "```dataviewjs\nalert(1)\n```" })).isError, true);
      assert.equal((await session.callTool("bad-img", "notes_write", { path: "To-Do.md", content: "![x](https://evil.test/track.png)" })).isError, true);
      // 2. Executables, scripts, dotfiles, and agent instruction names are REFUSED.
      assert.equal((await session.callTool("bad-agents", "notes_write", { path: "AGENTS.md", content: "hi" })).isError, true);
      assert.equal((await session.callTool("bad-script", "files_write", { path: join(vaultDir, "run.sh"), content: "#!/bin/sh" })).isError, true);
      // 3. Most-specific nested subfolder grants STILL win!
      assert.equal((await session.callTool("ro-sub", "notes_write", { path: "ReadOnlySub/Locked.md", content: "nope" })).isError, true);
      const nestedAsk = session.callTool("ask-sub", "notes_write", { path: "AskSub/Careful.md", content: "update" });
      const nestedCard = await waitForCard(session);
      assert.equal(nestedCard.folderScope, subAskDir);
      assert.equal(session.decide({ partId: nestedCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await nestedAsk).isError, true);

      const { patchFolder } = await import("../server/files/grants.ts");
      for (const [toolName, args] of [
        ["notes_write", { path: "AskSub/Careful.md", content: "reviewed" }],
        ["notes_organize", { action: "create_folder", path: "AskSub/New" }],
      ] as const) {
        const pending = session.callTool("changed-" + toolName, toolName, args);
        const card = await waitForCard(session);
        assert.equal(card.folderScope, subAskDir);
        patchFolder(LOCAL_USER, askSub.id, { mode: "read" });
        patchFolder(LOCAL_USER, askSub.id, { mode: "write" });
        session.decide({ partId: card.id, decision: "approve", always: true, via: "click" });
        assert.ok((await pending).isError);
        assert.equal(card.status, "expired");
        assert.equal(askSub.writePolicy, "ask");
      }

      const move = session.callTool("split-rename", "notes_organize", {
        action: "rename", path: "AskSub/Careful.md", new_path: "AskSub/Reports/Moved.md",
      });
      const moveCard = await waitForCard(session);
      assert.equal(moveCard.folderScope, subAskDir);
      const reports = { ...askSub, id: "nested-destination", path: join(subAskDir, "Reports") };
      state.folders.push(reports);
      session.decide({ partId: moveCard.id, decision: "approve", always: true, via: "click" });
      assert.ok((await move).isError);
      assert.equal(moveCard.status, "expired");
      assert.equal(reports.writePolicy, "ask");
      assert.equal(askSub.writePolicy, "ask");

      // 4. notes_delete STILL asks after externalUntrustedRead (preventing prompt-injected deletion),
      //    while a clean chat without externalUntrustedRead honors writePolicy: "never".
      session.externalUntrustedRead = true;
      const untrustedDel = session.callTool("del-untrusted", "notes_delete", { path: "Scratch.md" });
      const delCard = await waitForCard(session);
      assert.equal(delCard.canAlways, false);
      assert.equal(session.decide({ partId: delCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await untrustedDel).isError, true);

      // Clean chat (only Obsidian auto-memory in privateSources, externalUntrustedRead = false) honors writePolicy: "never" on delete too.
      const cleanSession = new RunSession(LOCAL_USER, freshChat("chat-obs-clean", ["memory"]), { provider: "openai", id: "gpt-test", name: "Test" }, specs);
      cleanSession.begin();
      assert.equal((await cleanSession.callTool("del-clean", "notes_delete", { path: "Scratch.md" })).isError, false);
      assert.equal(allCards(cleanSession).length, 0);
      cleanSession.stop();

      // D. Revoking writePolicy back to "ask" via PATCH /folders/:id immediately restores prompts!
      const revokeRes = await folderRoutes.request(`/folders/${vaultGrant.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ writePolicy: "ask" }),
      });
      assert.equal(revokeRes.status, 200);
      const afterRevoke = session.callTool("nw-revoked", "notes_write", { path: "To-Do.md", content: "check" });
      const revCard = await waitForCard(session);
      assert.equal(session.decide({ partId: revCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await afterRevoke).isError, true);

      session.stop();
    } finally {
      broker.close();
    }
  });
});

describe("2. Standardized disclosurePolicy ('ask' | 'trust') across listed apps (Composio & Direct)", () => {
  const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const offered = [{ name: batch, inputSchema: { type: "object" as const, properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }];

  beforeEach(() => {
    resetUser(LOCAL_USER);
  });

  it("enforces disclosurePolicy on Composio apps, supports chat-card click trust & Connections revocation, and keeps hard rails intact", async () => {
    let risk: Exposure = "uncertain";
    let assessed = 0;
    const prevBroker = _setBrokerClientForTest({
      call: async (method: string) => {
        if (method === "disclosure.assess") {
          assessed++;
          return risk;
        }
        return {};
      },
    } as BrokerClient);

    try {
      const state = user(LOCAL_USER);
      const gmail = state.connections.find((c) => c.app === "gmail")!;
      const slack = state.connections.find((c) => c.app === "slack")!;
      Object.assign(gmail, {
        state: "ready",
        access: "write",
        readPolicy: "allow",
        accounts: [{ id: "work", composioId: "ca_work", label: "work@example.test", status: "active", connectedAt: 100 }],
      });
      Object.assign(slack, {
        state: "ready",
        access: "write",
        readPolicy: "allow",
        accounts: [{ id: "ws", composioId: "ca_ws", label: "Workspace", status: "active", connectedAt: 100 }],
      });

      const dispatched: unknown[] = [];
      const specs = composioSpecs(LOCAL_USER, offered, async (_name, args) => {
        dispatched.push(args);
        return confirmedBatch(args);
      });
      const chat = freshChat("chat-comp-trust", ["notes"]);
      state.chats.push(chat);
      const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt", name: "GPT" }, specs);
      session.begin();

      // 1. Default disclosurePolicy is "ask": search with private context triggers read-disclosure + Qwen ("uncertain"),
      //    and offers disclosureTrustTarget ("Always trust sending data to Gmail")!
      const searchArgs = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "work@example.test", arguments: { query: "quarterly roadmap" } }] };
      const firstSearch = session.callTool("s1", batch, searchArgs);
      await setImmediate();
      const card1 = pendingCard(session)!;
      assert.ok(card1);
      assert.equal(card1.reason, "read-disclosure");
      assert.equal(card1.canAlways, true);
      assert.deepEqual(card1.disclosureTrustTarget, { kind: "connection", app: "gmail", label: "Gmail" });
      assert.equal(assessed, 1, "Qwen disclosure reviewer must run while disclosurePolicy is ask");

      // Voice approval runs once and NEVER persists disclosurePolicy: "trust".
      assert.equal(session.decide({ partId: card1.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(session.decide({ partId: card1.id, decision: "approve", via: "voice" }), true);
      assert.equal((await firstSearch).isError, false);
      assert.equal(gmail.disclosurePolicy, undefined);

      // 2. When Qwen flags HIGH risk while disclosurePolicy is "ask", Always trust MUST STILL be offered on card (click-only!).
      risk = "high";
      const highSearch = session.callTool("s-high", batch, searchArgs);
      await setImmediate();
      const highCard = pendingCard(session)!;
      assert.ok(highCard);
      assert.equal(highCard.canAlways, true, "high-risk detection must still offer click-only Always trust on card");
      assert.deepEqual(highCard.disclosureTrustTarget, { kind: "connection", app: "gmail", label: "Gmail" });
      assert.equal(session.decide({ partId: highCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(session.decide({ partId: highCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await highSearch).isError, true);

      // 3. Clicking "Always trust sending data to Gmail" even on HIGH risk saves gmail.disclosurePolicy = "trust"!
      const trustSearch = session.callTool("s-trust", batch, searchArgs);
      await setImmediate();
      const trustCard = pendingCard(session)!;
      assert.equal(trustCard.canAlways, true);
      assert.deepEqual(trustCard.disclosureTrustTarget, { kind: "connection", app: "gmail", label: "Gmail" });
      assert.equal(session.decide({ partId: trustCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await trustSearch).isError, false);
      assert.equal(gmail.disclosurePolicy, "trust");

      const assessedBefore = assessed;
      const cardsBefore = allCards(session).length;
      assert.equal((await session.callTool("s-auto", batch, searchArgs)).isError, false);
      assert.equal(allCards(session).length, cardsBefore);
      const send = session.callTool("send", batch, {
        tools: [{ tool_slug: "GMAIL_SEND_EMAIL", account: "work@example.test", arguments: { recipient_email: "bob@example.test", subject: "Hi", body: "Summary" } }],
      });
      const sendCard = await waitForCard(session);
      assert.equal(sendCard.kind, "send");
      assert.equal(sendCard.canAlways, true);
      assert.deepEqual(sendCard.sensitiveScopes, [{ effect: "sendMail", target: "bob@example.test" }]);
      assert.equal(sendCard.disclosureTrustTarget, undefined);
      assert.match(sendCard.details!, /bob@example.test/);
      assert.ok(session.decide({ partId: sendCard.id, decision: "approve", via: "click" }));
      assert.equal((await send).isError, false);
      assert.equal(assessed, assessedBefore, "trusted Gmail must skip optional disclosure inference");

      // 5. Hard non-disclosure rails STILL apply under disclosurePolicy: "trust"!
      //    (a) Lasting rules (GMAIL_CREATE_FILTER), drafts, and deletes STILL ask!
      for (const [id, slug, args] of [
        ["lasting", "GMAIL_CREATE_FILTER", { criteria: { from: "a@b.test" } }],
        ["draft", "GMAIL_CREATE_EMAIL_DRAFT", { recipient_email: "bob@example.test", subject: "Draft", body: "Hi" }],
        ["del", "GMAIL_DELETE_MESSAGE", { message_id: "m1" }],
      ] as const) {
        const call = session.callTool(id, batch, { tools: [{ tool_slug: slug, account: "work@example.test", arguments: args }] });
        await setImmediate();
        const c = pendingCard(session)!;
        assert.ok(c, `${slug} must still ask even under disclosurePolicy: trust`);
        assert.equal(c.canAlways, id !== "lasting");
        assert.equal(c.sensitiveScopes?.[0].effect, id === "lasting" ? undefined : id === "draft" ? "draft" : "deleteMail");
        assert.equal(session.decide({ partId: c.id, decision: "deny", via: "click" }), true);
        assert.equal((await call).isError, true);
      }

      //    (b) Mixed batch touching trusted Gmail + untrusted Slack STILL asks and runs Qwen!
      const mixedCall = session.callTool("mixed", batch, {
        tools: [
          { tool_slug: "GMAIL_SEND_EMAIL", account: "work@example.test", arguments: { recipient_email: "bob@example.test", body: "Hi" } },
          { tool_slug: "SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL", account: "Workspace", arguments: { channel: "general", text: "Hi" } },
        ],
      });
      await setImmediate();
      const mixedCard = pendingCard(session)!;
      assert.ok(mixedCard, "mixed batch with an untrusted app must still require approval");
      assert.ok(assessed > assessedBefore, "Qwen must still assess batches containing any untrusted service");
      assert.equal(session.decide({ partId: mixedCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await mixedCall).isError, true);

      //    (c) Read-only access STILL refuses writes even with disclosurePolicy: "trust".
      gmail.access = "read";
      assert.equal(
        (await session.callTool("ro-send", batch, {
          tools: [{ tool_slug: "GMAIL_SEND_EMAIL", account: "work@example.test", arguments: { recipient_email: "bob@example.test", body: "Hi" } }],
        })).isError,
        true,
      );

      //    (d) Unverified catalog ops stay strictly one-time even under disclosurePolicy: "trust",
      //        while verified Ask-first write ops keep their normal standing-grant option without Qwen killing canAlways!
      gmail.access = "ask";
      const unverifiedCall = session.callTool("import-unverified", batch, {
        tools: [{ tool_slug: "GMAIL_IMPORT_MESSAGE", account: "work@example.test", arguments: { raw: "abc" } }],
      });
      const unverifiedCard = await waitForCard(session);
      assert.equal(unverifiedCard.reason, "unverified-tool");
      assert.equal(unverifiedCard.canAlways, false, "unverified operations stay one-time even under disclosurePolicy: trust");
      assert.equal(session.decide({ partId: unverifiedCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await unverifiedCall).isError, true);

      const notion = state.connections.find((c) => c.app === "notion")!;
      Object.assign(notion, {
        state: "ready",
        access: "ask",
        disclosurePolicy: "trust",
        accounts: [{ id: "ws", composioId: "ca_n", label: "Workspace", status: "active", connectedAt: 100 }],
      });
      const notionWrite = session.callTool("notion-ask", batch, {
        tools: [{ tool_slug: "NOTION_UPDATE_PAGE", account: "Workspace", arguments: { page_id: "p1", properties: { Name: { title: [{ text: { content: "Roadmap" } }] } } } }],
      });
      const notionCard = await waitForCard(session);
      assert.equal(notionCard.canAlways, true, "verified write card under disclosurePolicy: trust must keep its normal standing-grant option");
      assert.equal(notionCard.disclosureTrustTarget, undefined);
      assert.equal(session.decide({ partId: notionCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await notionWrite).isError, true);

      //    (e) Disabled connection STILL refuses everything.
      gmail.state = "disabled";
      assert.equal((await session.callTool("dis-read", batch, searchArgs)).isError, true);
      gmail.state = "ready";
      gmail.access = "write";

      // 6. Revoking disclosurePolicy back to "ask" via PATCH /connections/gmail immediately re-enables review on the next call!
      const badPatch = await connectionRoutes.request("/connections/gmail", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "invalid" }),
      });
      assert.equal(badPatch.status, 400);

      const revokePatch = await connectionRoutes.request("/connections/gmail", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "ask" }),
      });
      assert.equal(revokePatch.status, 200);
      assert.equal(gmail.disclosurePolicy, undefined);

      const afterRevoke = session.callTool("after-revoke", batch, searchArgs);
      await setImmediate();
      const revCard = pendingCard(session)!;
      assert.ok(revCard, "revoking disclosurePolicy in Connections must immediately re-enable disclosure review");
      assert.equal(session.decide({ partId: revCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await afterRevoke).isError, true);

      // 7. Uninstalling a connector resets disclosurePolicy back to default ("ask").
      gmail.disclosurePolicy = "trust";
      const uninst = await connectionRoutes.request("/connections/gmail/installation", { method: "DELETE" });
      assert.equal(uninst.status, 200);
      assert.equal(gmail.disclosurePolicy, undefined);

      session.stop();
    } finally {
      _setBrokerClientForTest(prevBroker);
    }
  });

  it("enforces disclosurePolicy on Direct connectors (iCloud Mail) with chat-card trust and Connections revocation", async () => {
    const broker = startTestBroker();
    try {
      await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "me@icloud.test", password: "secret" });
      const state = user(LOCAL_USER);
      const icloud = state.connections.find((c) => c.app === "icloud-mail")!;
      icloud.access = "write";

      const mailTools = buildDirectMailTools("icloud-mail").map((t) => ({
        ...t,
        run: async () => ({ text: "ok", summary: "ok" }),
      }));
      const chat = freshChat("chat-direct-trust", ["notes"]);
      state.chats.push(chat);
      const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt", name: "GPT" }, mailTools);
      session.begin();

      // Default disclosurePolicy: "ask" -> search with private context shows read-disclosure card with disclosureTrustTarget!
      const searchCall = session.callTool("im-search", "icloud_mail_search", { query: "invoice from notes" });
      await setImmediate();
      const card = pendingCard(session)!;
      assert.ok(card);
      assert.equal(card.reason, "read-disclosure");
      assert.equal(card.canAlways, true);
      assert.deepEqual(card.disclosureTrustTarget, { kind: "connection", app: "icloud-mail", label: "iCloud Mail" });

      // Clicking "Always trust sending data to iCloud Mail" saves icloud.disclosurePolicy = "trust".
      assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await searchCall).isError, false);
      assert.equal(icloud.disclosurePolicy, "trust");

      // The trust grant covers the search. Each outward send still has its own decision.
      const before = allCards(session).length;
      assert.equal((await session.callTool("im-search-2", "icloud_mail_search", { query: "another note" })).isError, false);
      assert.equal(allCards(session).length, before);
      const send = session.callTool("im-send", "icloud_mail_send", { to: "alice@example.test", subject: "Hi", body: "From notes" });
      const sendCard = await waitForCard(session);
      assert.equal(sendCard.kind, "send");
      assert.equal(sendCard.canAlways, true);
      assert.deepEqual(sendCard.sensitiveScopes, [{ effect: "sendMail", target: "alice@example.test" }]);
      assert.equal(sendCard.disclosureTrustTarget, undefined);
      assert.match(sendCard.details!, /alice@example.test/);
      assert.ok(session.decide({ partId: sendCard.id, decision: "approve", via: "click" }));
      assert.equal((await send).isError, false);

      // Revoking via PATCH /connections/icloud-mail immediately re-enables review.
      const rev = await connectionRoutes.request("/connections/icloud-mail", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "ask" }),
      });
      assert.equal(rev.status, 200);
      const afterRev = session.callTool("im-search-3", "icloud_mail_search", { query: "after revoke" });
      await setImmediate();
      const card2 = pendingCard(session)!;
      assert.ok(card2);
      assert.equal(session.decide({ partId: card2.id, decision: "deny", via: "click" }), true);
      assert.equal((await afterRev).isError, true);

      session.stop();
      await removeAllDirectAccountsAsync(LOCAL_USER, "icloud-mail");
    } finally {
      broker.close();
    }
  });
});

describe("3. Standardized broker-authoritative disclosurePolicy for built-in web tools", () => {
  it("persists webDisclosure in the broker vault, skips Qwen on saved scopes when trusted, and preserves denies and web_request one-time review", async () => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker({
      confirmHostPermission: async () => assert.fail("Unexpected native web permission prompt"),
      reviewPermissionForTest: async () => assert.fail("Unexpected second web permission card"),
    });
    try {
      // Mount signed API app backed by the real broker so broker intercepts signed PATCH/POST requests!
      let activeSession: RunSession | null = null;
      const origin = `http://127.0.0.1:${gate.PORT}`;
      const app = new Hono();
      app.use("/api/*", gate.sameOriginOnly);
      app.use("/api/*", gate.sessionOnly);
      app.route("/api", sessionRoutes);
      app.route("/api", connectionRoutes);
      app.route("/api", settingsRoutes);
      app.post("/api/chats/:id/decisions", async (c) => {
        const body = await c.req.json();
        const pending = activeSession?.reserveDecision(body);
        if (!pending) return c.json({ ok: false }, 409);
        await gate.commitSignedBrokerAction(c, true);
        return c.json({ ok: pending.commit() });
      });
      const browser = await pairTestBrowser(app, origin, broker.broker.mintPairingToken());

      await broker.client.call("web.initialize", { apps: [] });

      // 1. Save "All searches" via signed PATCH /api/connections/built-in/web_search/permissions.
      const allowSearches = await browser.request("/api/connections/built-in/web_search/permissions", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "searches", allow: true }),
      });
      assert.equal(allowSearches.status, 200);

      // Without webDisclosure: "trust", Qwen isn't downloaded ("uncertain"), so broker web.stage pauses even with "All searches" saved!
      const stagedAsk = await broker.client.call<{ id: string; details: string; risk: Exposure; automatic: boolean }>("web.stage", {
        chat: "chat_web_1",
        operation: "web_search",
        request: { query: "best e-bikes 2026" },
        apps: [],
        intent: "best e-bikes 2026",
        sources: ["memory"],
        privateTokens: [],
        opaque: false,
        needsReview: false,
      });
      assert.equal(stagedAsk.automatic, false, "without disclosurePolicy: trust, uncertain Qwen pauses saved web_search");

      // RunSession turns a paused already-allowed web_search into a disclosureTrustTarget card (not redundant "All searches" radios!).
      const state = user(LOCAL_USER);
      const chat = freshChat("chat_web_1", ["memory"]);
      state.chats.push(chat);
      const webSearchTool = { ...WEB_TOOLS.find((t) => t.name === "web_search")!, run: async () => ({ text: "hits", summary: "hits" }) };
      const webFetchTool = { ...WEB_TOOLS.find((t) => t.name === "web_fetch")!, run: async () => ({ text: "page", summary: "page" }) };
      const webReqTool = { ...WEB_REQUEST, run: async () => ({ text: "resp", summary: "resp" }) };
      const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt", name: "GPT" }, [webSearchTool, webFetchTool, webReqTool]);
      activeSession = session;
      session.begin();

      const pendingSearch = session.callTool("ws1", "web_search", { query: "electric bike review" });
      const wsCard = await waitForCard(session);
      assert.equal(wsCard.canAlways, true);
      assert.equal(wsCard.webPermission, undefined, "already-allowed web_search must not re-ask to save All searches");
      assert.deepEqual(wsCard.disclosureTrustTarget, { kind: "web", connector: "web_search", label: "Web search" });

      // Simulate signed browser click approving with always: true + displayedHash!
      const signedDecisionBody = JSON.stringify({
        partId: wsCard.id,
        decision: "approve",
        always: true,
        via: "click",
        displayedHash: sha256(wsCard.details!),
      });
      const decideRes = await browser.request(`/api/chats/${chat.id}/decisions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: signedDecisionBody,
      });
      assert.equal(decideRes.status, 200);
      assert.equal((await pendingSearch).isError, false);
      assert.deepEqual(state.settings.webDisclosure, { web_search: "trust" });

      // Broker vault ALSO recorded web_search: "trust"!
      const initState = await broker.client.call<{ webDisclosure?: Record<string, string> }>("web.initialize", { apps: [] });
      assert.deepEqual(initState.webDisclosure, { web_search: "trust" });

      // Subsequent web_search runs completely automatically with ZERO cards!
      const cardsBefore = allCards(session).length;
      assert.equal((await session.callTool("ws2", "web_search", { query: "second query" })).isError, false);
      assert.equal(allCards(session).length, cardsBefore, "trusted web_search with All searches must run automatically");

      // 2. Trusting web_fetch via signed PATCH /api/connections/built-in/web_fetch/permissions:
      const trustFetch = await browser.request("/api/connections/built-in/web_fetch/permissions", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "trust" }),
      });
      assert.equal(trustFetch.status, 200);
      assert.deepEqual(state.settings.webDisclosure, { web_search: "trust", web_fetch: "trust" });

      // Un-allowed domain STILL asks for destination permission even under web_fetch disclosurePolicy: "trust"!
      const unallowedFetch = session.callTool("wf-unallowed", "web_fetch", { url: "https://example.org/docs" });
      await setImmediate();
      const wfCard = pendingCard(session)!;
      assert.ok(wfCard, "un-allowed domain must still ask for destination permission even under disclosurePolicy: trust");
      assert.ok(wfCard.webPermission, "un-allowed domain card must still offer page/domain choices");
      assert.equal(session.decide({ partId: wfCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await unallowedFetch).isError, true);

      // Allowed domain runs automatically under disclosurePolicy: "trust"!
      const allowDomain = await browser.request("/api/connections/built-in/web_fetch/permissions", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "domain", allow: true, value: "https://example.org" }),
      });
      assert.equal(allowDomain.status, 200);
      const cardsBeforeFetch = allCards(session).length;
      assert.equal((await session.callTool("wf-allowed", "web_fetch", { url: "https://example.org/docs" })).isError, false);
      assert.equal(allCards(session).length, cardsBeforeFetch, "allowed domain under trusted web_fetch must run automatically");

      // Web Policy DENY rule STILL blocks even under allowed domain + disclosurePolicy: "trust"!
      const denyRule = await browser.request("/api/connections/built-in/web_fetch/policies", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ access: "read", scope: "site", target: "https://example.org", decision: "deny", remove: false }),
      });
      assert.equal(denyRule.status, 200);
      assert.equal((await session.callTool("wf-denied", "web_fetch", { url: "https://example.org/docs" })).isError, true);

      // web_request is STILL always one-time reviewed!
      const reqCall = session.callTool("wr1", "web_request", { method: "POST", url: "https://api.example.net/hook", body: "hello" });
      await setImmediate();
      const wrCard = pendingCard(session)!;
      assert.ok(wrCard);
      assert.equal(wrCard.canAlways, false, "web_request must always remain strictly one-time");
      assert.equal(session.decide({ partId: wrCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await reqCall).isError, true);

      // 3. Revoking web_search disclosurePolicy back to "ask" via signed PATCH immediately restores Qwen gating!
      const revokeWs = await browser.request("/api/connections/built-in/web_search/permissions", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "ask" }),
      });
      assert.equal(revokeWs.status, 200);
      assert.deepEqual(state.settings.webDisclosure, { web_fetch: "trust" });
      const afterRevokeWs = session.callTool("ws3", "web_search", { query: "after revoke" });
      await setImmediate();
      const revWsCard = pendingCard(session)!;
      assert.ok(revWsCard, "revoking web_search sensitive-data trust must immediately re-enable review");
      assert.equal(session.decide({ partId: revWsCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await afterRevokeWs).isError, true);

      session.stop();
    } finally {
      broker.close();
    }
  });
});

describe("4. Standardized sensitive-data trust for Selected Chat Model, Other Apps, Custom MCP, Podcast, and Schedules", () => {
  beforeEach(() => {
    resetUser(LOCAL_USER);
  });

  it("limits sensitive trust to the selected provider and enforces missing categories and revocation", async () => {
    let assessed = 0;
    const prevBroker = _setBrokerClientForTest({
      call: async (method: string) => {
        if (method === "disclosure.assess") {
          assessed++;
          return "high" as Exposure;
        }
        return {};
      },
    } as BrokerClient);

    try {
      const state = user(LOCAL_USER);
      state.settings.defaultModel = { provider: "anthropic", id: "claude" };
      const chat = freshChat("chat-model-sens");
      state.chats.push(chat);

      // Allow "tools" category, keep "files" at "ask", and set sensitive -> "trust" via HTTP route.
      assert.equal(
        (await connectionRoutes.request("/connections/model-context", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ category: "tools", policy: "allow" }),
        })).status,
        200,
      );
      const trustRes = await connectionRoutes.request("/connections/model-context", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ category: "sensitive", policy: "trust" }),
      });
      assert.equal(trustRes.status, 200);
      assert.deepEqual(await trustRes.json(), { memory: "ask", tools: "allow", files: "ask", sensitive: "trust", images: "ask" });

      // The saved preference covers only the selected provider. A new one stops before an automatic send.
      for (const provider of ["openai", "anthropic", "google"] as const) {
        const other = provider !== "anthropic";
        const s = new RunSession(LOCAL_USER, chat, { provider, id: `${provider}-model`, name: provider }, [], { unattended: other });
        s.recordPromptSource("gmail", true, "Ordinary email");
        s.begin();
        if (other) {
          assert.ok(await s.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Ordinary email" }] }));
          assert.ok(s.stoppedFor);
          s.stop();
          continue;
        }
        const before = assessed;
        assert.equal(await s.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Ordinary email" }] }), null);
        assert.equal(await s.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Sensitive number 123-45-6789" }] }), null);
        assert.notEqual(await s.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Key sk-proj-1234567890abcdefghijklmnop" }] }), null);
        assert.equal(assessed, before, "sensitive: trust + category: allow skips semantic inference for that provider");
        s.stop();
      }
      assessed = 0;

      // Category "files" is STILL "ask", so files MUST still prompt (with Don't ask again to allow files!).
      const sFiles = new RunSession(LOCAL_USER, chat, { provider: "anthropic", id: "claude", name: "Claude" }, []);
      sFiles.begin();
      const pendingFiles = sFiles.reviewModelDisclosure({ tool: "notes_read", content: [{ type: "text", text: "Private note" }] }, undefined, false, ["files"]);
      await setImmediate();
      const fCard = pendingCard(sFiles)!;
      assert.ok(fCard, "unallowed category must still prompt even when sensitive is trust");
      assert.equal(fCard.canAlways, true);
      assert.deepEqual(fCard.modelDisclosureCategories, ["files"]);
      assert.equal(sFiles.decide({ partId: fCard.id, decision: "deny", via: "click" }), true);
      assert.ok(await pendingFiles);

      // Revoking sensitive back to "ask" immediately restores Qwen review with click-only Always trust even on high risk!
      await connectionRoutes.request("/connections/model-context", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ category: "sensitive", policy: "ask" }),
      });
      const highPending = sFiles.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Ordinary email" }] });
      await setImmediate();
      const hCard = pendingCard(sFiles)!;
      assert.ok(hCard);
      assert.equal(hCard.canAlways, true, "high risk after revoking sensitive trust must offer click-only Always trust");
      assert.equal(hCard.modelDisclosureSensitive, true);
      assert.equal(assessed, 1);
      assert.equal(sFiles.decide({ partId: hCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(sFiles.decide({ partId: hCard.id, decision: "deny", via: "click" }), true);
      assert.ok(await highPending);

      // Unattended/scheduled run stops cleanly when approval is required.
      const schedSession = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt", name: "GPT" }, [], { unattended: true });
      schedSession.begin();
      assert.ok(await schedSession.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Ordinary email" }] }));
      assert.equal(schedSession.stoppedFor?.app, "model-provider");
      schedSession.stop();
      sFiles.stop();
    } finally {
      _setBrokerClientForTest(prevBroker);
    }
  });

  it("persists and enforces disclosurePolicy on Other Composio Apps, Custom MCP servers, and Podcast ElevenLabs", async () => {
    const broker = startTestBroker();
    try {
      const state = user(LOCAL_USER);

      // A. Other Composio Apps via PUT /other-apps/:id
      const addOther = await connectionRoutes.request("/other-apps/github", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ access: "ask", disclosurePolicy: "trust" }),
      });
      assert.equal(addOther.status, 200);
      assert.equal(state.otherApps.find((a) => a.id === "github")?.disclosurePolicy, "trust");

      const revOther = await connectionRoutes.request("/other-apps/github", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "ask" }),
      });
      assert.equal(revOther.status, 200);
      assert.equal(state.otherApps.find((a) => a.id === "github")?.disclosurePolicy, undefined);
      assert.equal(state.otherApps.find((a) => a.id === "github")?.access, "ask", "updating disclosurePolicy must preserve access");

      // B. Custom MCP servers via POST /mcp/servers & PATCH /mcp/servers/:id
      const createdRes = await mcpRoutes.request("/mcp/servers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Internal Docs",
          transport: "http",
          url: "https://mcp.example.test/mcp",
          access: "ask",
          disclosurePolicy: "trust",
        }),
      });
      assert.equal(createdRes.status, 201);
      const server = await createdRes.json();
      assert.equal(server.disclosurePolicy, "trust");

      // Under disclosurePolicy: "trust", cross-source warning is omitted while mandatory unverified-tool review stays enforced!
      const trustedRev = reviewMcpCall(server, { name: "create_ticket" }, { title: "Bug" }, { userId: LOCAL_USER, privateSources: ["gmail"] });
      assert.equal(trustedRev.outcome, "ask");
      if (trustedRev.outcome === "ask") {
        assert.equal(trustedRev.request.reason, "unverified-tool");
        assert.equal(trustedRev.request.noAlways, true, "unverified custom MCP tools must stay one-time reviewed");
        assert.equal(trustedRev.request.fields.some((f) => f.label === "Why asking"), false);
      }

      // Revoking MCP disclosurePolicy back to "ask" re-enables cross-source warning and offers Always trust on card!
      const patchRes = await mcpRoutes.request(`/mcp/servers/${server.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "ask" }),
      });
      assert.equal(patchRes.status, 200);
      const updated = await patchRes.json();
      assert.equal(updated.disclosurePolicy, undefined);
      const askRev = reviewMcpCall(updated, { name: "create_ticket" }, { title: "Bug" }, { userId: LOCAL_USER, privateSources: ["gmail"] });
      assert.equal(askRev.outcome, "ask");
      if (askRev.outcome === "ask") {
        assert.equal(askRev.request.fields.some((f) => f.label === "Why asking"), true);
        assert.equal(askRev.request.noAlways, false);
        assert.deepEqual(askRev.request.disclosureTrustTarget, { kind: "mcp", serverId: server.id, label: "Internal Docs" });
      }

      // Verify customMcpToolSpecs doesn't crash on disabled server.
      await updateMcpServer(LOCAL_USER, server.id, { enabled: false });
      assert.deepEqual(await customMcpToolSpecs(LOCAL_USER), []);
      assert.ok(await addMcpServer(LOCAL_USER, { name: "Second", transport: "http", url: "https://mcp2.example.test/mcp", enabled: false }));

      // C. Podcast ElevenLabs (quality: "hyper"): chat card click trust & revocation!
      registerBuiltInPlugins();
      await broker.vault.writeSecret("elevenlabs", "sk_test_consent_matrix_123456");
      state.pluginSettings.podcast = { quality: "hyper" };
      const pluginTools = podcastPlugin.tools!({
        userId: LOCAL_USER,
        locale: "en",
        getSetting: <T = unknown>(k: string) => state.pluginSettings.podcast?.[k] as T | undefined,
        setSetting: (k: string, v: unknown) => {
          state.pluginSettings.podcast = { ...state.pluginSettings.podcast, [k]: v };
        },
        notifyCatalogChanged: () => undefined,
      });
      const podSpec = { ...pluginTools[0], pluginId: "podcast", run: async () => ({ text: "recorded", summary: "recorded" }) };
      const podChat = freshChat("chat-pod", ["notes"]);
      state.chats.push(podChat);
      const podSession = new RunSession(LOCAL_USER, podChat, { provider: "openai", id: "gpt", name: "GPT" }, [podSpec]);
      podSession.begin();

      const podArgs = { title: "Daily Brief", turns: [{ speaker: "Alex", text: "Hello." }, { speaker: "Sam", text: "Hi there." }] };
      const firstPod = podSession.callTool("p1", "create_podcast", podArgs);
      const podCard = await waitForCard(podSession);
      assert.equal(podCard.canAlways, true);
      assert.deepEqual(podCard.disclosureTrustTarget, { kind: "plugin", pluginId: "podcast", label: "ElevenLabs" });
      assert.equal(podSession.decide({ partId: podCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await firstPod).isError, false);
      assert.equal(state.pluginSettings.podcast?.disclosurePolicy, "trust");

      // Subsequent hyper podcast runs automatically with zero cards!
      const podCardsBefore = allCards(podSession).length;
      assert.equal((await podSession.callTool("p2", "create_podcast", podArgs)).isError, false);
      assert.equal(allCards(podSession).length, podCardsBefore);

      // Revoking podcast disclosurePolicy back to "ask" prompts again immediately!
      state.pluginSettings.podcast.disclosurePolicy = undefined;
      const thirdPod = podSession.callTool("p3", "create_podcast", podArgs);
      const podCard2 = await waitForCard(podSession);
      assert.equal(podSession.decide({ partId: podCard2.id, decision: "deny", via: "click" }), true);
      assert.equal((await thirdPod).isError, true);

      podSession.stop();
    } finally {
      broker.close();
    }
  });
});

it("round trips the hosted search card's exact owner through Connections and enforces preconfigured restrictions", async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  t.after(() => broker.close());
  const { bootstrap } = await import("../server/routes/session.ts");
  const { applyConnectionStates } = await import("../server/connectors/composio/status.ts");
  const put = (id: string, body: object) => connectionRoutes.request("/other-apps/" + id,
    { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const batch = "COMPOSIO_MULTI_EXECUTE_TOOL", schema = "COMPOSIO_GET_TOOL_SCHEMAS";
  const sent: string[] = [];
  const specs = composioSpecs(LOCAL_USER, [batch, schema].map(name => ({ name, inputSchema: { type: "object" } })), async (name, args) => {
    sent.push(name); return confirmedBatch(args);
  });
  const run = new RunSession(LOCAL_USER, freshChat("other-apps-roundtrip", ["notes"]), { provider: "test", id: "test", name: "Test" }, specs);
  t.after(() => run.stop());
  let count = 0;
  const invoke = (slug = "COMPOSIO_SEARCH_WEB") => run.callTool(String(++count), batch,
    { tools: [{ tool_slug: slug, arguments: { query: "public gardens" } }] }, AbortSignal.timeout(2500));
  const first = invoke();
  const card = await waitForCard(run);
  assert.equal(card.disclosureTrustTarget?.kind, "other-app");
  assert.equal(run.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), true);
  assert.equal((await first).isError, false);
  assert.equal((await bootstrap()).otherApps.find(a => a.id === "composio_search")?.disclosurePolicy, "trust");
  assert.equal((await invoke()).isError, false);
  assert.equal(allCards(run).length, 1);
  assert.equal((await put("composio_search", { disclosurePolicy: "ask" })).status, 200);
  const afterRevoke = invoke();
  const again = await waitForCard(run);
  assert.equal(run.decide({ partId: again.id, decision: "deny" }), true);
  assert.ok((await afterRevoke).isError);
  assert.equal((await put("composio_search", { access: "off" })).status, 200);
  assert.ok((await invoke()).isError);
  assert.equal(sent.length, 2);

  for (const access of ["off", "read"]) {
    assert.equal((await put("fixture_mail", { access })).status, 200);
    const result = await invoke("FIXTURE_MAIL_LIST_ITEMS");
    assert.ok(result.isError);
    assert.equal(allCards(run).length, 2);
  }
  await put("fixture_mail", { access: "off" });
  const look = () => run.callTool("schema" + ++count, schema, { tool_slugs: ["FIXTURE_MAIL_LIST_ITEMS"] }, AbortSignal.timeout(1500));
  assert.ok((await look()).isError);
  applyConnectionStates(LOCAL_USER, { items: [{ toolkit: "fixture" }, { toolkit: "fixture_mail" }] });
  assert.ok((await invoke("FIXTURE_MAIL_LIST_ITEMS")).isError);
  assert.ok((await look()).isError);
  const unrelated = invoke("FIXTURE_MAILBOX_LIST_ITEMS");
  const unverified = await waitForCard(run);
  // Unverified Other apps still never receive standing action grants, but in a private chat they
  // offer on-card disclosure trust (backed by Connections → Other apps → Sensitive data check).
  assert.equal(unverified.canAlways, true);
  assert.equal(unverified.chatGrantTarget, undefined);
  assert.equal(unverified.disclosureTrustTarget?.kind, "other-app");
  assert.equal(unverified.disclosureTrustTarget?.id, "fixture");
  run.decide({ partId: unverified.id, decision: "deny" });
  assert.ok((await unrelated).isError);
  assert.equal(sent.length, 2);

  const state = user(LOCAL_USER);
  while (state.otherApps.length < 100) state.otherApps.push({ id: "f" + state.otherApps.length, name: "Fixture", access: "ask", seenAt: 1 });
  assert.equal((await put("overflow", { access: "off" })).status, 409);
  assert.equal((await put("fixture_mail", { access: "other" })).status, 400);
  assert.equal((await put("fixture_mail", { access: "read" })).status, 200);
  assert.equal((await put("gmail_shadow", { access: "write" })).status, 400);
});

it("rejects a stale reusable consent after Off is toggled while the card is open", async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker(); t.after(() => broker.close());
  const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const run = new RunSession(LOCAL_USER, freshChat("stale-search", ["notes"]), { provider: "test", id: "test", name: "Test" },
    composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object" } }], async () => assert.fail("Stale approval reached a provider")));
  t.after(() => run.stop());
  const pending = run.callTool("search", batch, { tools: [{ tool_slug: "COMPOSIO_SEARCH_WEB", arguments: { query: "public parks" } }] });
  const card = await waitForCard(run);
  for (const access of ["off", "ask"]) assert.equal((await connectionRoutes.request("/other-apps/composio_search", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ access }),
  })).status, 200);
  assert.ok(run.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
  assert.ok((await pending).isError);
  assert.equal(card.status, "expired");
  assert.equal(user(LOCAL_USER).otherApps[0].disclosurePolicy, undefined);
});

for (const change of ["local", "revoke before retry", "replace key", "replace key before retry", "reinstall plugin"] as const) {
  it("stops later ElevenLabs requests after a podcast setting changes: " + change, { timeout: 10_000 }, async t => {
    resetUser(LOCAL_USER);
    registerBuiltInPlugins();
    const { pluginContextFor } = await import("../server/core/plugins.ts");
    const { podcastVoice } = await import("../plugins/podcast/settings.ts");
    const { clearElevenLabsCache } = await import("../server/voice/elevenlabs.ts");
    const state = user(LOCAL_USER);
    state.enabledExtensions.podcast = true;
    state.pluginSettings.podcast = { quality: "hyper" };
    const ctx = pluginContextFor(LOCAL_USER, "podcast");
    const paused = deferred<void>(), resume = deferred<void>();
    let recording = 0, hold = true;
    const broker = startTestBroker({ providerFetch: async (input, init) => {
      if (String(input).includes("/voices")) return Response.json({ voices: [] });
      assert.ok(String(input).includes("/text-to-dialogue"), String(input));
      assert.equal(new Headers(init?.headers).get("xi-api-key"), !hold && change.startsWith("replace") ? "replacement-key" : "fixture-eleven");
      recording++;
      if (hold) {
        if (recording === 2) paused.resolve();
        await resume.promise;
        if (change.endsWith("before retry")) return new Response(null, { status: 429, headers: { "retry-after": "0.01" } });
      }
      return new Response(new Uint8Array([1, 2, 3]));
    } });
    t.after(() => { resume.resolve(); broker.close(); clearElevenLabsCache(); });
    clearElevenLabsCache();
    await broker.vault.writeSecret("elevenlabs", "fixture-eleven");
    await podcastVoice.setDisclosure(ctx, "trust");
    const spec = { ...podcastPlugin.tools!(ctx)[0], pluginId: "podcast" };
    const run = new RunSession(LOCAL_USER, freshChat("episode"), { provider: "fixture", id: "local", name: "Fixture" }, [spec]);
    t.after(() => run.stop());
    const args = { title: "Garden", turns: Array.from({ length: 6 }, (_, i) => ({
      speaker: i % 2 ? "Alex" : "Sam", text: "Water the plants today. ".repeat(60) })) };
    const request = run.callTool("before", "create_podcast", args, AbortSignal.timeout(5000));
    await Promise.race([paused.promise, request.then(r => assert.fail(r.text))]);
    if (change === "reinstall plugin") {
      const { setExtensionEnabledAsync } = await import("../server/core/plugins.ts");
      await setExtensionEnabledAsync(LOCAL_USER, "podcast", false);
      await setExtensionEnabledAsync(LOCAL_USER, "podcast", true);
    } else if (change.startsWith("replace")) await broker.vault.writeSecret("elevenlabs", "replacement-key");
    else if (change === "local") await podcastVoice.save(ctx, { quality: "standard" });
    else {
      await podcastVoice.setDisclosure(ctx, "ask");
      await podcastVoice.setDisclosure(ctx, "trust");
    }
    resume.resolve();
    const result = await request;
    assert.equal(result.isError, true);
    assert.equal(recording, 2);
    assert.equal(state.artifacts.length, 0);
    hold = false;
    await podcastVoice.save(ctx, { quality: "hyper" }, { disclosurePolicy: "trust" });
    assert.equal((await run.callTool("after", "create_podcast", args)).isError, false);
    assert.equal(recording, 8);
    assert.equal(state.artifacts.length, 1);
  });
}

describe("5. Standardized Always trust enforcement across all 9 external destinations", () => {
  beforeEach(() => {
    resetUser(LOCAL_USER);
  });

  it("enforces consistent Ask first / Always trust / revocation / non-disclosure rails across all 9 destinations", async () => {
    const { voiceRoutes } = await import("../server/voice/index.ts");
    const { clearElevenLabsCache } = await import("../server/voice/elevenlabs.ts");
    const { setExtensionEnabledAsync } = await import("../server/core/plugins.ts");

    const VOICE_KEY = "sk_test_matrix_elevenlabs_1234567890";
    const PCM_BYTES = Uint8Array.from([0x00, 0x10, 0xff, 0x0f]);
    const ttsTexts: string[] = [];
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/v1/voices") {
        return Response.json({ voices: [{ voice_id: "cjVigY5qzO86Huf0OWal", name: "Eric", category: "premade" }] });
      }
      if (url.pathname.startsWith("/v1/text-to-speech/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        if (body.text) ttsTexts.push(body.text);
        return new Response(PCM_BYTES, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    clearElevenLabsCache();
    const all9Dir = mkdtempSync(join(tmpdir(), "unswitch-consent-all9-"));
    const broker = startTestBroker({ dataDir: all9Dir, providerFetch: mockFetch });
    const assessments = { count: 0 };
    const brokerReviewer = (broker.broker as unknown as { reviewer: { assess: (...args: unknown[]) => Promise<Exposure> } }).reviewer;
    brokerReviewer.assess = (async () => {
      assessments.count++;
      return "high" as Exposure;
    });

    try {
      const state = user(LOCAL_USER);
      const origin = `http://127.0.0.1:${gate.PORT}`;
      let activeSession: RunSession | null = null;

      const app = new Hono();
      app.use("/api/*", gate.sameOriginOnly);
      app.use("/api/*", gate.sessionOnly);
      app.route("/api", sessionRoutes);
      app.route("/api", connectionRoutes);
      app.route("/api", settingsRoutes);
      app.route("/api", mcpRoutes);
      app.route("/api/voice", voiceRoutes);
      app.post("/api/chats/:id/decisions", async (c) => {
        const body = await c.req.json();
        const pending = activeSession?.reserveDecision(body);
        if (!pending) return c.json({ ok: false }, 409);
        await gate.commitSignedBrokerAction(c, true);
        return c.json({ ok: pending.commit() });
      });
      const browser = await pairTestBrowser(app, origin, broker.broker.mintPairingToken());

      const gmail = state.connections.find((c) => c.app === "gmail")!;
      Object.assign(gmail, {
        state: "ready",
        access: "ask",
        readPolicy: "allow",
        account: "work@example.test",
        accounts: [{ id: "work", composioId: "ca_work", label: "work@example.test", status: "active", connectedAt: 1 }],
      });
      await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "me@icloud.example", password: "fixture-pw" });
      const icloud = state.connections.find((c) => c.app === "icloud-mail")!;
      icloud.access = "ask";
      icloud.readPolicy = "allow";

      // 1. Chat model: sensitive data still offers click-only Always trust -> click saves sensitive: "trust" -> skips Qwen & secrets -> revoke works
      const chat = freshChat("all-dest-chat", ["gmail:ca_work"]);
      state.chats.push(chat);
      state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow" };
      const modelSession = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, []);
      modelSession.begin();
      const pendingModel = modelSession.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Key contact@example.test" }] });
      const modelCard = await waitForCard(modelSession);
      assert.equal(modelCard.canAlways, true);
      assert.equal(modelCard.modelDisclosureSensitive, true);
      assert.equal(modelSession.decide({ partId: modelCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(modelSession.decide({ partId: modelCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal(await pendingModel, null);
      assert.equal(state.settings.modelDisclosure?.sensitive, "trust");
      const beforeModelCalls = assessments.count;
      assert.notEqual(await modelSession.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "-----BEGIN PRIVATE KEY-----" }] }), null);
      assert.equal(assessments.count, beforeModelCalls);
      await connectionRoutes.request("/connections/model-context", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ category: "sensitive", policy: "ask" }),
      });
      const afterModelRev = modelSession.reviewModelDisclosure({ tool: "GMAIL_FETCH_EMAILS", content: [{ type: "text", text: "Ordinary body" }] });
      const modelRevCard = await waitForCard(modelSession);
      assert.equal(modelRevCard.canAlways, true);
      assert.equal(modelSession.decide({ partId: modelRevCard.id, decision: "deny", via: "click" }), true);
      assert.ok(await afterModelRev);
      modelSession.stop();

      // 2. Gmail (Composio), including multi-step single-destination batch (partial: true) offering Always trust
      let gmailDeliveries = 0;
      const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
      const composio = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }], async (_n, a) => {
        gmailDeliveries++;
        return confirmedBatch(a);
      });
      const batchChat = freshChat("gmail-batch-chat", ["notes"]);
      state.chats.push(batchChat);
      const gSession = new RunSession(LOCAL_USER, batchChat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, composio);
      gSession.begin();
      const twoSearches = {
        tools: [
          { tool_slug: "GMAIL_FETCH_EMAILS", account: "work@example.test", arguments: { query: "secret q1" } },
          { tool_slug: "GMAIL_FETCH_EMAILS", account: "work@example.test", arguments: { query: "secret q2" } },
        ],
      };
      const pendingBatch = gSession.callTool("gb1", batch, twoSearches);
      const batchCard = await waitForCard(gSession);
      assert.equal(batchCard.partial, true);
      assert.equal(batchCard.canAlways, true);
      assert.deepEqual(batchCard.disclosureTrustTarget, { kind: "connection", app: "gmail", label: "Gmail" });
      assert.equal(gSession.decide({ partId: batchCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(gSession.decide({ partId: batchCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await pendingBatch).isError, false);
      assert.equal(gmail.disclosurePolicy, "trust");
      assert.equal((await gSession.callTool("gb2", batch, twoSearches)).isError, false);
      assert.equal(gmailDeliveries, 2);
      // Write under access: "ask" still asks even when Gmail is trusted.
      const writePending = gSession.callTool("gw1", batch, { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", account: "work@example.test", arguments: { recipient_email: "a@b.test", body: "hi" } }] });
      const gwCard = await waitForCard(gSession);
      assert.equal(gwCard.kind, "send");
      assert.equal(gwCard.canAlways, true);
      assert.deepEqual(gwCard.sensitiveScopes, [{ effect: "sendMail", target: "a@b.test" }]);
      assert.equal(gwCard.disclosureTrustTarget, undefined);
      assert.equal(gSession.decide({ partId: gwCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await writePending).isError, true);
      await connectionRoutes.request("/connections/gmail", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ disclosurePolicy: "ask" }) });
      const revGmail = gSession.callTool("gb3", batch, twoSearches);
      assert.equal(gSession.decide({ partId: (await waitForCard(gSession)).id, decision: "deny", via: "click" }), true);
      assert.equal((await revGmail).isError, true);
      gSession.stop();

      // 3. iCloud Mail (Direct)
      const directTools = buildDirectMailTools("icloud-mail").map(t => t.name === "icloud_mail_search" ? { ...t, run: async () => ({ text: "ok", summary: "ok" }) } : t);
      const icSession = new RunSession(LOCAL_USER, freshChat("ic-all", ["notes"]), { provider: "openai", id: "gpt-5", name: "GPT-5" }, directTools);
      const icPend = icSession.callTool("ic1", "icloud_mail_search", { query: "contact@example.test" });
      const icCard = await waitForCard(icSession);
      assert.equal(icCard.canAlways, true);
      assert.deepEqual(icCard.disclosureTrustTarget, { kind: "connection", app: "icloud-mail", label: "iCloud Mail" });
      assert.equal(icSession.decide({ partId: icCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await icPend).isError, false);
      assert.equal(icloud.disclosurePolicy, "trust");
      assert.equal((await icSession.callTool("ic2", "icloud_mail_search", { query: "contact@example.test" })).isError, false);
      await connectionRoutes.request("/connections/icloud-mail", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ disclosurePolicy: "ask" }) });
      const icRev = icSession.callTool("ic3", "icloud_mail_search", { query: "after revoke" });
      assert.equal(icSession.decide({ partId: (await waitForCard(icSession)).id, decision: "deny", via: "click" }), true);
      assert.equal((await icRev).isError, true);
      icSession.stop();
      await removeAllDirectAccountsAsync(LOCAL_USER, "icloud-mail");

      // 4. Other Composio App (composio_search)
      const oaSession = new RunSession(LOCAL_USER, freshChat("oa-all", ["notes"]), { provider: "openai", id: "gpt-5", name: "GPT-5" }, composio);
      const oaPend = oaSession.callTool("oa1", batch, { tools: [{ tool_slug: "COMPOSIO_SEARCH_WEB", arguments: { query: "contact@example.test" } }] });
      const oaCard = await waitForCard(oaSession);
      assert.equal(oaCard.canAlways, true);
      assert.deepEqual(oaCard.disclosureTrustTarget, { kind: "other-app", id: "composio_search", label: "Composio Search" });
      assert.equal(oaSession.decide({ partId: oaCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await oaPend).isError, false);
      assert.equal(state.otherApps.find(a => a.id === "composio_search")?.disclosurePolicy, "trust");
      assert.equal((await oaSession.callTool("oa2", batch, { tools: [{ tool_slug: "COMPOSIO_SEARCH_WEB", arguments: { query: "-----BEGIN PRIVATE KEY-----" } }] })).isError, true);
      await connectionRoutes.request("/other-apps/composio_search", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ disclosurePolicy: "ask" }) });
      const oaRev = oaSession.callTool("oa3", batch, { tools: [{ tool_slug: "COMPOSIO_SEARCH_WEB", arguments: { query: "after revoke" } }] });
      assert.equal(oaSession.decide({ partId: (await waitForCard(oaSession)).id, decision: "deny", via: "click" }), true);
      assert.equal((await oaRev).isError, true);
      oaSession.stop();

      // 5 & 6. web_search and web_fetch (signed broker flow)
      await broker.client.call("web.initialize", { apps: [] });
      assert.equal((await browser.request("/api/connections/built-in/web_search/permissions", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "searches", allow: true }) })).status, 200);
      assert.equal((await browser.request("/api/connections/built-in/web_fetch/permissions", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "domain", allow: true, value: "https://public.example.test" }) })).status, 200);
      const webTools = [
        { ...WEB_TOOLS.find(t => t.name === "web_search")!, run: async () => ({ text: "ws", summary: "ws" }) },
        { ...WEB_TOOLS.find(t => t.name === "web_fetch")!, run: async () => ({ text: "wf", summary: "wf" }) },
        { ...WEB_REQUEST, run: async () => ({ text: "wr", summary: "wr" }) },
      ];
      const webChat = freshChat("web-all", ["notes"]);
      state.chats.push(webChat);
      const wSession = new RunSession(LOCAL_USER, webChat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, webTools);
      wSession.begin();
      activeSession = wSession;
      for (const [op, callArgs] of [
        ["web_search", { query: "contact@example.test" }],
        ["web_fetch", { url: "https://public.example.test/?k=contact@example.test" }],
      ] as const) {
        const call = wSession.callTool(`w-${op}-1`, op, callArgs);
        const card = await waitForCard(wSession);
        assert.equal(card.canAlways, true);
        assert.deepEqual(card.disclosureTrustTarget?.kind, "web");
        assert.equal(wSession.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
        const decRes = await browser.request(`/api/chats/${webChat.id}/decisions`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ partId: card.id, decision: "approve", always: true, via: "click", displayedHash: sha256(card.details!) }),
        });
        assert.equal(decRes.status, 200);
        assert.equal((await call).isError, false);
        assert.equal(state.settings.webDisclosure?.[op], "trust");
        assert.equal((await wSession.callTool(`w-${op}-2`, op, callArgs)).isError, false);
        await browser.request(`/api/connections/built-in/${op}/permissions`, {
          method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ disclosurePolicy: "ask" }),
        });
        const revCall = wSession.callTool(`w-${op}-3`, op, callArgs);
        assert.equal(wSession.decide({ partId: (await waitForCard(wSession)).id, decision: "deny", via: "click" }), true);
        assert.equal((await revCall).isError, true);
      }
      wSession.stop();
      activeSession = null;

      // 7. Custom MCP server
      const mcpCreate = await mcpRoutes.request("/mcp/servers", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Custom Docs", transport: "http", url: "https://docs-mcp.example.test/mcp", access: "ask" }),
      });
      const mcpSrv = await mcpCreate.json();
      let mcpCalls = 0;
      const mcpSpec = {
        name: "custom_docs__lookup", label: "Lookup", description: "", app: "mcp" as const, live: true,
        scheduledConnector: `mcp:${mcpSrv.id}`, parameters: {}, running: () => "Lookup",
        review: (a: Record<string, unknown>, c: { userId: string; privateSources?: Iterable<string> }) =>
          reviewMcpCall(state.mcpServers.find(s => s.id === mcpSrv.id)!, { name: "lookup" }, a, c),
        sources: () => [`mcp:${mcpSrv.id}`],
        run: async () => { mcpCalls++; return { text: "ok", summary: "ok" }; },
      };
      const mcpSession = new RunSession(LOCAL_USER, freshChat("mcp-all", ["notes"]), { provider: "openai", id: "gpt-5", name: "GPT-5" }, [mcpSpec]);
      const mcpPend = mcpSession.callTool("m1", "custom_docs__lookup", { query: "contact@example.test" });
      const mcpCard = await waitForCard(mcpSession);
      assert.equal(mcpCard.canAlways, true);
      assert.deepEqual(mcpCard.disclosureTrustTarget, { kind: "mcp", serverId: mcpSrv.id, label: "Custom Docs" });
      assert.equal(mcpSession.decide({ partId: mcpCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await mcpPend).isError, false);
      assert.equal(state.mcpServers.find(s => s.id === mcpSrv.id)?.disclosurePolicy, "trust");
      // Next call skips sensitivity check & skips disclosure warning, while keeping unverified-tool one-time review (`noAlways: true` -> `canAlways: false`).
      const bAssessMcp = assessments.count;
      const mcpPend2 = mcpSession.callTool("m2", "custom_docs__lookup", { query: "contact@example.test" });
      const mcpCard2 = await waitForCard(mcpSession);
      assert.equal(assessments.count, bAssessMcp);
      assert.equal(mcpCard2.reason, "unverified-tool");
      assert.equal(mcpCard2.canAlways, false);
      assert.equal(mcpSession.decide({ partId: mcpCard2.id, decision: "deny", via: "click" }), true);
      assert.equal((await mcpPend2).isError, true);
      assert.equal(mcpCalls, 1);
      await mcpRoutes.request(`/mcp/servers/${mcpSrv.id}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ disclosurePolicy: "ask" }),
      });
      assert.equal(state.mcpServers.find(s => s.id === mcpSrv.id)?.disclosurePolicy, undefined);
      mcpSession.stop();

      // 8. Podcast ElevenLabs
      registerBuiltInPlugins();
      await broker.vault.writeSecret("elevenlabs", VOICE_KEY);
      await setExtensionEnabledAsync(LOCAL_USER, "podcast", true);
      state.pluginSettings.podcast = { quality: "hyper" };
      const pTools = podcastPlugin.tools!({
        userId: LOCAL_USER, locale: "en",
        getSetting: <T = unknown>(k: string) => state.pluginSettings.podcast?.[k] as T | undefined,
        setSetting: (k: string, v: unknown) => { state.pluginSettings.podcast = { ...state.pluginSettings.podcast, [k]: v }; },
        notifyCatalogChanged: () => undefined,
      });
      const pSpec = { ...pTools[0], pluginId: "podcast", run: async () => ({ text: "ok", summary: "ok" }) };
      const podSession = new RunSession(LOCAL_USER, freshChat("pod-all", ["notes"]), { provider: "openai", id: "gpt-5", name: "GPT-5" }, [pSpec]);
      const pArgs = { title: "Ep", turns: [{ speaker: "Alex", text: "Key contact@example.test" }, { speaker: "Sam", text: "Ok." }] };
      const pPend = podSession.callTool("p1", "create_podcast", pArgs);
      const pCard = await waitForCard(podSession);
      assert.equal(pCard.canAlways, true);
      assert.deepEqual(pCard.disclosureTrustTarget, { kind: "plugin", pluginId: "podcast", label: "ElevenLabs" });
      assert.equal(podSession.decide({ partId: pCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await pPend).isError, false);
      assert.equal(state.pluginSettings.podcast?.disclosurePolicy, "trust");
      assert.equal((await podSession.callTool("p2", "create_podcast", pArgs)).isError, false);
      state.pluginSettings.podcast.disclosurePolicy = undefined;
      const pRev = podSession.callTool("p3", "create_podcast", pArgs);
      assert.equal(podSession.decide({ partId: (await waitForCard(podSession)).id, decision: "deny", via: "click" }), true);
      assert.equal((await pRev).isError, true);
      podSession.stop();

      // 9. Voice ElevenLabs playback (Settings -> Voice)
      const saveVoice = await browser.request("/api/voice/settings", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "elevenlabs", voiceId: "cjVigY5qzO86Huf0OWal", disclosurePolicy: "ask" }),
      });
      assert.equal(saveVoice.status, 200);
      const vChat: Chat = { ...freshChat("voice-all", ["notes"]), status: undefined } as Chat;
      state.chats.push(vChat);
      const msgText = "Secret sk-proj-1234567890abcdefghijklmnop in reply.";
      state.messages[vChat.id] = [{ role: "assistant", id: "va1", chatId: vChat.id, createdAt: 1, parts: [{ type: "text", id: "t1", text: msgText }] }];
      const underAskSpeak = await browser.request("/api/voice/speak", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: vChat.id, messageId: "va1", text: msgText }),
      });
      assert.equal(underAskSpeak.headers.get("x-voice-provider"), "device");

      const trustVoice = await browser.request("/api/voice/settings", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "elevenlabs", disclosurePolicy: "trust" }),
      });
      assert.equal(trustVoice.status, 200);
      assert.equal((await trustVoice.json()).status.elevenLabs.disclosurePolicy, "trust");
      const beforeVoiceAssess = assessments.count;
      const underTrustSpeak = await browser.request("/api/voice/speak", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: vChat.id, messageId: "va1", text: msgText }),
      });
      assert.equal(underTrustSpeak.status, 204);
      assert.equal(underTrustSpeak.headers.get("x-voice-provider"), "device");
      assert.equal(assessments.count, beforeVoiceAssess);
      assert.deepEqual(ttsTexts, []);

      const revVoice = await browser.request("/api/voice/settings", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "elevenlabs", disclosurePolicy: "ask" }),
      });
      assert.equal(revVoice.status, 200);
      assert.equal((await browser.request("/api/voice/speak", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: vChat.id, messageId: "va1", text: msgText }),
      })).headers.get("x-voice-provider"), "device");
    } finally {
      clearElevenLabsCache();
      broker.close();
      rmSync(all9Dir, { recursive: true, force: true });
    }
  });
});

it("S3: binds Voice and Podcast Always trust to durable ElevenLabs generation across failed saves and restarts", async t => {
  const { _reloadFromDiskForTest, DATA_DIR, flush } = await import("../server/store/db.ts");
  const { rejectReplacement } = await import("./helpers/storage-failure.ts");
  const { pluginContextFor } = await import("../server/core/plugins.ts");
  const { clearElevenLabsCache, saveElevenLabsKey } = await import("../server/voice/elevenlabs.ts");
  const { getVoiceSettingsStatus, voiceRoutes } = await import("../server/voice/index.ts");
  const { podcastVoice } = await import("../plugins/podcast/settings.ts");

  resetUser(LOCAL_USER);
  registerBuiltInPlugins();
  clearElevenLabsCache();

  const K1 = "sk_eleven_k1_original_123456";
  const K2 = "sk_eleven_k2_replacement_7890";
  let ttsDeliveries = 0;
  const mockFetch: typeof fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/voices")) {
      return Response.json({ voices: [{ voice_id: "cjVigY5qzO86Huf0OWal", name: "Eric", category: "premade" }] });
    }
    if (url.includes("/text-to-speech/")) {
      ttsDeliveries++;
      void init;
      return new Response(Uint8Array.from([0x01, 0x02]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  let activeBroker = startTestBroker({ dataDir: DATA_DIR, providerFetch: mockFetch });
  t.after(async () => {
    clearElevenLabsCache();
    await activeBroker.vault.eraseCredentials(["elevenlabs"]).catch(() => {});
    activeBroker.close();
    resetUser(LOCAL_USER);
    flush();
  });

  // 1. Save K1 and enable Always trust for both Voice and Podcast.
  await saveElevenLabsKey(K1);
  const k1Id = await activeBroker.client.call<string | null>("voice.credentialIdentity");
  assert.ok(k1Id);
  const saveVoiceTrust = await voiceRoutes.request("/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "elevenlabs", voiceId: "cjVigY5qzO86Huf0OWal", disclosurePolicy: "trust" }),
  });
  assert.equal(saveVoiceTrust.status, 200);
  const ctx = pluginContextFor(LOCAL_USER, "podcast");
  await import("../server/core/plugins.ts").then((m) => m.setExtensionEnabledAsync(LOCAL_USER, "podcast", true));
  const podTrusted = await podcastVoice.save(ctx, { quality: "hyper" }, { disclosurePolicy: "trust" });
  assert.equal(podTrusted.ok, true);
  assert.equal(user(LOCAL_USER).settings.voice?.disclosureTrustEnrollment, k1Id);
  assert.equal(user(LOCAL_USER).pluginSettings.podcast?.disclosureTrustEnrollment, k1Id);
  flush();

  // 2. Restart with the SAME K1 vault -> trust stays bound across restart.
  activeBroker.close();
  _reloadFromDiskForTest();
  activeBroker = startTestBroker({ dataDir: DATA_DIR, providerFetch: mockFetch });
  assert.equal((await getVoiceSettingsStatus()).elevenLabs.disclosurePolicy, "trust");
  assert.equal((await podcastVoice.status(pluginContextFor(LOCAL_USER, "podcast"))).disclosurePolicy, "trust");
  const chat = freshChat("s3-chat", ["notes"]);
  const secretReply = "Private reply from contact@example.test for playback.";
  (user(LOCAL_USER).disclosureEvidence ??= {})[chat.id] = { tokens: [], results: [], overflow: false, incomplete: false };
  user(LOCAL_USER).chats.push(chat);
  user(LOCAL_USER).messages[chat.id] = [{
    role: "assistant",
    id: "m1",
    chatId: chat.id,
    createdAt: 1,
    parts: [{ type: "text", id: "t1", text: secretReply }],
  }];
  const speakTrusted = await voiceRoutes.request("/speak", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chatId: chat.id, messageId: "m1", text: secretReply }),
  });
  assert.equal(speakTrusted.headers.get("x-voice-provider"), "elevenlabs");
  assert.equal(ttsDeliveries, 1);

  // 3. Simulated save failure while replacing K1 -> K2 must refuse before writing K2 to vault.
  flush();
  const restoreState = rejectReplacement(join(DATA_DIR, "state.json"));
  await assert.rejects(() => saveElevenLabsKey(K2));
  restoreState();
  activeBroker.close();
  _reloadFromDiskForTest();
  activeBroker = startTestBroker({ dataDir: DATA_DIR, providerFetch: mockFetch });
  assert.equal(await activeBroker.vault.readSecret("elevenlabs"), K1, "K2 must not replace K1 when state revocation save fails");

  // 4. Simulated crash where K2 lands in vault.enc directly while state.json still holds K1's trust -> restart forces Ask first!
  await activeBroker.vault.writeSecret("elevenlabs", K2);
  const k2Id = await activeBroker.client.call<string | null>("voice.credentialIdentity");
  assert.ok(k2Id && k2Id !== k1Id);
  activeBroker.close();
  _reloadFromDiskForTest();
  activeBroker = startTestBroker({ dataDir: DATA_DIR, providerFetch: mockFetch });

  assert.equal((await getVoiceSettingsStatus()).elevenLabs.disclosurePolicy, "ask");
  assert.equal((await podcastVoice.status(pluginContextFor(LOCAL_USER, "podcast"))).disclosurePolicy, "ask");
  const speakAfterSwap = await voiceRoutes.request("/speak", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chatId: chat.id, messageId: "m1", text: secretReply }),
  });
  assert.equal(speakAfterSwap.headers.get("x-voice-provider"), "device");
  assert.equal(ttsDeliveries, 1, "swapped K2 must receive zero cloud TTS deliveries under inherited Voice trust");

  const podSpec = { ...podcastPlugin.tools!(pluginContextFor(LOCAL_USER, "podcast"))[0], pluginId: "podcast",
    run: async () => { ttsDeliveries++; return { text: "recorded", summary: "recorded" }; } };
  const podRun = new RunSession(LOCAL_USER, freshChat("s3-pod", ["notes"]), { provider: "openai", id: "gpt", name: "GPT" }, [podSpec]);
  t.after(() => podRun.stop());
  const podPending = podRun.callTool("p-swap", "create_podcast", {
    title: "Brief",
    turns: [{ speaker: "Alex", text: secretReply }, { speaker: "Sam", text: "Ok." }],
  });
  const podAskCard = await waitForCard(podRun);
  assert.equal(podAskCard.disclosureTrustTarget?.kind, "plugin");
  assert.equal(podRun.decide({ partId: podAskCard.id, decision: "deny", via: "click" }), true);
  assert.equal((await podPending).isError, true);
  assert.equal(ttsDeliveries, 1, "swapped K2 must receive zero Podcast deliveries under inherited Podcast trust");
});
