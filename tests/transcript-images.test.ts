// Screenshots returned by tools are held in memory only: they never reach the state file.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DATA_DIR, flush, LOCAL_USER, transcriptForDisk, user } from "../server/store/db.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("a tool's image is kept for the running app and left out of what is saved", () => {
  const toolResult = { role: "toolResult", toolName: "desktop_snapshot", content: [{ type: "text", text: "App: Safari" }, { type: "image", data: PNG, mimeType: "image/png" }] };
  const fromUser = { role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image", data: PNG, mimeType: "image/png" }] };
  const plain = { role: "assistant", content: [{ type: "text", text: "a page" }] };

  const out = transcriptForDisk([toolResult, fromUser, plain]) as (typeof toolResult)[];
  assert.equal(JSON.stringify(out[0]).includes(PNG), false, "the screenshot is not in the saved form");
  assert.equal(out[0].content[0].text, "App: Safari", "the text of the result is kept");
  assert.match(out[0].content[1].text ?? "", /held in memory only/);
  assert.equal(out[1], fromUser, "an image the person attached is theirs and stays");
  assert.equal(out[2], plain);
  assert.equal(toolResult.content[1].type, "image", "the copy in memory still has it for the model");

  // End to end: what lands in state.json.
  const state = user(LOCAL_USER);
  state.chats.push({ id: "c_images", title: "Images", model: null, projectId: null, createdAt: 1, updatedAt: 1,
    pinned: false, running: false, waiting: null, preview: "", memoryPaused: true });
  state.transcripts.c_images = [toolResult, fromUser] as never;
  flush();
  const saved = readFileSync(join(DATA_DIR, "state.json"), "utf8");
  const savedTranscript = JSON.parse(saved).users[LOCAL_USER].transcripts.c_images;
  assert.equal(JSON.stringify(savedTranscript[0]).includes(PNG), false, "state.json must not hold a tool's screenshot");
  assert.equal(savedTranscript[1].content[1].data, PNG);
  assert.equal((state.transcripts.c_images[0] as typeof toolResult).content[1].type, "image");
  state.chats = state.chats.filter(chat => chat.id !== "c_images");
  flush();
  assert.ok(!Object.hasOwn(JSON.parse(readFileSync(join(DATA_DIR, "state.json"), "utf8")).users[LOCAL_USER].transcripts, "c_images"));
  delete state.transcripts.c_images;
});

test("live model reviews keep full data while persistence, restart and export expose only receipts", async (t) => {
  const { settingsRoutes } = await import("../server/routes/settings.ts");
  const { readZipArchive } = await import("../server/store/zip-archive.ts");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const state = user(LOCAL_USER);
  const statuses = ["pending", "approved", "denied", "expired"] as const;
  state.messages.reviews = [{ role: "assistant", id: "receipt", chatId: "reviews", createdAt: 1, status: "done",
    parts: statuses.map(status => ({ type: "approval", app: "model-provider", kind: "send", id: status,
      status, title: "Share with model?", account: "fixture", fields: [], details: JSON.stringify({ data: PNG }), body: PNG })) }];
  t.after(() => { delete state.messages.reviews; flush(); });
  flush();
  const snapshot = JSON.parse(readFileSync(join(DATA_DIR, "state.json"), "utf8"));
  assert.ok(!JSON.stringify(snapshot.users[LOCAL_USER].messages.reviews).includes(PNG));
  const exportRes = await settingsRoutes.request("/export", { method: "POST" });
  assert.equal(exportRes.status, 200);
  const entries = readZipArchive(Buffer.from(await exportRes.arrayBuffer()), {
    maxZipBytes: 10 * 1024 * 1024,
    maxEntries: 500,
    maxEntryBytes: 2 * 1024 * 1024,
    maxTotalUncompressedBytes: 10 * 1024 * 1024,
  });
  const chatsEntry = entries.find((e) => e.path === "data/chats.json");
  assert.ok(chatsEntry, "expected data/chats.json in export zip");
  const exported = JSON.parse(chatsEntry.data.toString("utf8"));
  assert.ok(!JSON.stringify(exported.messages.reviews).includes(PNG));
  assert.deepEqual(exported.messages.reviews[0].parts.map((p: { status: string }) => p.status), statuses);
  assert.ok(JSON.stringify(state.messages.reviews).includes(PNG));

  const dir = mkdtempSync(join(tmpdir(), "unswitch-review-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  snapshot.users[LOCAL_USER].messages.reviews = state.messages.reviews;
  snapshot.users[LOCAL_USER].transcripts.deleted_chat = [{ role: "user", content: "discarded" }];
  writeFileSync(join(dir, "state.json"), JSON.stringify(snapshot));
  const restored = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    'import {user,flushIfDirty} from "./server/store/db.ts"; console.log(JSON.stringify(user().messages.reviews)); flushIfDirty();'],
    { env: { ...process.env, UNSWITCH_DATA_DIR: dir }, encoding: "utf8" });
  assert.ok(!restored.includes(PNG));
  assert.equal(JSON.parse(restored)[0].parts[0].status, "expired");
  const migrated = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.ok(!Object.hasOwn(migrated.users[LOCAL_USER].transcripts, "deleted_chat"));
  assert.ok(!JSON.stringify(migrated.users[LOCAL_USER].messages.reviews).includes(PNG));
});
