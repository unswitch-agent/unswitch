// Exercise the actual adapter decisions. Each refusal must leave both names untouched.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OFFICE_MIME } from "../shared/office.ts";
import type { Chat, FolderGrant } from "../shared/types.ts";
import { buildICloudDriveTools } from "../server/connectors/direct/icloud-drive.ts";
import { upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { RunSession } from "../server/engine/session.ts";
import { RunMount } from "../server/files/run-mount.ts";
import { _setSandboxStatusForTest, fileRequest, resetFileHelper } from "../server/files/sandbox/index.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { buildNotesTools } from "../server/notes/tools.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { blockedHostNames } from "./fixtures/host-write-cases.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

test("host mutations agree through Notes, iCloud, Office, guest publication and the confined worker", { skip: process.platform === "win32" ? "Requires OS file-worker sandbox (macOS Seatbelt or Linux bwrap)" : false }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-consent-")));
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  const broker = startTestBroker();
  _setSandboxStatusForTest({ level: "os", engine: "macos-seatbelt", detail: "File worker integration test" });
  t.after(() => {
    broker.close();
    resetFileHelper();
    _setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "Not probed" });
    if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = user();
  state.settings.notes = { provider: "obsidian", path: root };
  await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-drive", folderPath: root, alias: "Test drive" });
  Object.assign(state.connections.find(c => c.app === "icloud-drive")!, { access: "write", disclosurePolicy: "trust" });
  const tools = [...FILE_TOOLS, ...buildICloudDriveTools(), ...buildNotesTools(LOCAL_USER)];
  const choices = [["read", "ask", "refuse"], ["write", "ask", "ask"], ["write", "never", "allow"]] as const;
  const signal = new AbortController().signal;
  const names = ["ordinary.md", ...blockedHostNames, ".hidden/quarterly.docx", "Report.app/quarterly.docx"];
  for (const [mode, writePolicy, normal] of choices) {
    const chat: Chat = { id: `file-matrix-${mode}-${writePolicy}`, title: "Documents", projectId: null, createdAt: 1, updatedAt: 1,
      model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
    state.chats.push(chat);
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "fixture", name: "Fixture" }, tools);
    t.after(() => session.stop());
    const doc = storeChatFile(state, chat.id, "report.docx", OFFICE_MIME.docx, Buffer.from("PK\u0003\u0004fixture"), "generated",
      { kind: "document", title: "Report", markdown: "Fixture" });
    const outcome = async (tool: string, args: object) => {
      const spec = tools.find(item => item.name === tool)!;
      let target: string | undefined;
      try { target = await spec.targetIdentity?.(args, session.ctx); }
      catch { return "refuse"; }
      return spec.review!(args, { ...session.ctx, reviewedTarget: target }).outcome;
    };
    let review = "refuse";
    // Capture the real mount adapter's decision. A review is declined and an allowed operation really commits.
    t.mock.method(session, "callAdapter", async (spec: ToolSpec, args: object, abort: AbortSignal) => {
      const decision = spec.review!(args, session.ctx);
      review = decision.outcome;
      if (decision.outcome !== "allow") return { isError: true, text: decision.outcome };
      await spec.run(args, session.ctx, abort);
      return { isError: false, text: "Committed" };
    });
    const grant: FolderGrant = { id: "shared", path: root, mode, writePolicy, name: "Test vault", addedAt: 1 };
    state.folders = [grant];
    if (writePolicy === "never") {
      const name = "workflow-fixture.txt";
      const drive = new RunSession(LOCAL_USER, { ...chat, id: "drive-workflow" }, session.info, buildICloudDriveTools());
      t.after(() => drive.stop());
      const call = async (suffix: string, args: Record<string, unknown>) => {
        const result = await drive.callTool(suffix, "icloud_drive_" + suffix, args, AbortSignal.timeout(2500));
        assert.equal(result.isError, false, suffix + ": " + result.text);
        return result.text;
      };
      await call("write", { path: name, content: "before" });
      assert.equal(fs.readFileSync(path.join(root, name), "utf8"), "before");
      await call("edit", { path: name, edits: [{ old_text: "before", new_text: "after" }] });
      assert.match(await call("list", {}), /workflow-fixture/);
      assert.match(await call("search", { query: "workflow-fixture" }), /workflow-fixture/);
      assert.match(await call("read", { path: name }), /after/);
      assert.equal(fs.readFileSync(path.join(root, name), "utf8"), "after");
    }
    const mount = new RunMount(session);
    const mounted = async (frame: Record<string, unknown>) => {
      review = "refuse";
      const response = await mount.reply(frame, signal);
      if (review === "allow") assert.ok(!("errno" in response), JSON.stringify(frame));
      else assert.ok("errno" in response, JSON.stringify(frame));
      return review;
    };
    const folder = "Ordinary folder";
    assert.equal(await outcome("notes_organize", { action: "create_folder", path: folder }), normal);
    for (const name of names) {
      const expected = name === "ordinary.md" ? normal : "refuse";
      const src = path.join(root, "existing", name), dst = path.join(root, "new", name);
      for (const file of [src, dst]) fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(src, "before");
      const args = { path: src, content: "after" };
      const edits = [{ old_text: "before", new_text: "after" }];
      const anchor = path.join(root, "anchor.md"), moved = path.join(root, "renamed.md");
      fs.writeFileSync(anchor, "anchor");
      const check = (route: string, actual: string) => assert.equal(actual, expected, [mode, writePolicy, name, route].join(" / "));
      check("iCloud write", await outcome("icloud_drive_write", args));
      check("iCloud edit", await outcome("icloud_drive_edit", { path: src, edits }));
      check("Notes write", await outcome("notes_write", { ...args, path: "new/" + name }));
      check("Notes remove", await outcome("notes_delete", { path: "existing/" + name }));
      check("Notes rename source", await outcome("notes_organize", { action: "rename", path: "existing/" + name, new_path: "renamed.md" }));
      check("Notes rename destination", await outcome("notes_organize", { action: "rename", path: "anchor.md", new_path: "new/" + name }));
      // Saving a document requires a new matching Office extension, including inside protected directories.
      assert.equal(await outcome("files_save_artifact", { path: dst, file_id: doc.id }), "refuse", `Office / ${name}`);
      check("VM write", await mounted({ method: "writeFile", name: "/shared/new/" + name, data: Buffer.from("after").toString("base64") }));
      if (expected === "allow") { assert.equal(fs.readFileSync(dst, "utf8"), "after"); fs.unlinkSync(dst); }
      check("VM rename destination", await mounted({ method: "rename", name: "/shared/anchor.md", dest: "/shared/new/" + name }));
      if (expected === "allow") { assert.equal(fs.readFileSync(dst, "utf8"), "anchor"); fs.unlinkSync(dst); }
      check("VM rename source", await mounted({ method: "rename", name: "/shared/existing/" + name, dest: "/shared/renamed.md" }));
      if (expected === "allow") fs.renameSync(moved, src);
      check("VM delete", await mounted({ method: "unlink", name: "/shared/existing/" + name }));
      assert.equal(fs.existsSync(src), expected !== "allow", name);
      if (expected !== "allow") assert.equal(fs.readFileSync(src, "utf8"), "before");
      assert.equal(fs.existsSync(dst), false);
      if (name !== "ordinary.md" && mode === "write") {
        for (const [op, call] of [["rename", { from: src, to: moved }], ["rename", { from: anchor, to: dst }], ["remove", { path: src }]] as const) {
          await assert.rejects(fileRequest(state.folders, op, call), `worker ${op} / ${name}`);
        }
      }
    }
    const report = path.join(root, "report.docx");
    assert.equal(await outcome("files_save_artifact", { path: report, file_id: doc.id }), normal);
    assert.equal(await mounted({ method: "mkdir", name: "/shared/" + folder }), normal);
    if (normal !== "allow") fs.mkdirSync(path.join(root, folder));
    assert.equal(await mounted({ method: "rmdir", name: "/shared/" + folder }), normal);
    if (normal !== "allow") fs.rmdirSync(path.join(root, folder));
  }
});
