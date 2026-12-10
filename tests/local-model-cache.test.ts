import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { PINNED } from "../server/models/pinned.mjs";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import { findLocalLlmSpec, LOCAL_LLM_CATALOG } from "../shared/local-llm.ts";
import { LocalLlmService } from "../server/local-llm/service.ts";
import type { Chat } from "../shared/types.ts";

const spec = findLocalLlmSpec("qwen3.5-4b")!;

test("the browser catalog and broker preserve the three approved weight pins", () => {
  const ordered = [...LOCAL_LLM_CATALOG].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  assert.equal(ordered.length, 3);
  const rows = ordered.map(({ id, repo, filename, revision, size, sha256 }) => {
    assert.deepEqual(PINNED[repo], { revision, files: { [filename]: { size, sha256 } } });
    return [id, repo, filename, revision, size, sha256];
  });
  // Fingerprint of the approved Apache-2.0 local model catalog (Qwen3.5-4B, Qwen3-8B, Qwen3-30B-A3B).
  assert.equal(createHash("sha256").update(JSON.stringify(rows)).digest("hex"), "2f7ce0f2575adc55c83c119883bb21647b6ed72b5816cf3fad201689d96638f9");
});

function fixture(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-cache-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const privateRepo = path.join(dir, "broker-private", "local-models", spec.repo);
  return { dir, privateRepo };
}

test("local model removal preserves unrelated files in the private cache and is durable", async t => {
  const { dir, privateRepo } = fixture(t);
  const service = new LocalLlmService(dir, () => assert.fail("unexpected download"));
  await service.status();
  fs.writeFileSync(path.join(privateRepo, "notes.txt"), "keep");
  fs.writeFileSync(path.join(privateRepo, spec.filename), "disposable");
  await service.deleteModel(spec.id);
  assert.equal(fs.readFileSync(path.join(privateRepo, "notes.txt"), "utf8"), "keep");
  const reopened = new LocalLlmService(dir, () => assert.fail("unexpected download"));
  assert.equal((await reopened.status()).models.find(model => model.spec.id === spec.id)?.downloaded, false);
});

test("cache management rejects redirected private model directories and preserves the neighboring directory", { skip: process.platform === "win32" }, async t => {
  const { dir, privateRepo } = fixture(t);
  const service = new LocalLlmService(dir, () => assert.fail("unexpected download"));
  await service.status();
  const neighbor = path.join(dir, "neighbor");
  fs.mkdirSync(neighbor);
  const control = path.join(neighbor, spec.filename);
  fs.writeFileSync(control, "unrelated");
  fs.rmdirSync(privateRepo);
  fs.symlinkSync(neighbor, privateRepo);
  await assert.rejects(() => service.deleteModel(spec.id));
  assert.equal(fs.readFileSync(control, "utf8"), "unrelated");
});

test("local model reinstall waits for a cancelled transfer to finish", async t => {
  const { dir } = fixture(t);
  t.mock.method(os, "totalmem", () => 16 * 1024 ** 3);
  let started!: () => void;
  const firstOpen = new Promise<void>(resolve => { started = resolve; });
  let finishAbort!: () => void;
  const unwinding = new Promise<void>(resolve => { finishAbort = resolve; });
  let sawAbort!: () => void;
  const aborted = new Promise<void>(resolve => { sawAbort = resolve; });
  let opens = 0;
  const service = new LocalLlmService(dir, () => {}, async (_url, signal) => {
    ++opens;
    if (opens === 1) {
      started();
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      sawAbort();
      await unwinding;
    }
    throw new Error("Recording download closed");
  });
  t.after(() => service.shutdown());
  const installation = service.downloadModel(spec.id);
  await Promise.all([firstOpen, installation]);
  const removal = service.deleteModel(spec.id);
  await aborted;
  const reinstall = service.downloadModel(spec.id);
  assert.equal(opens, 1);
  finishAbort();
  await Promise.all([removal, reinstall]);
  assert.equal(opens, 2);
});

test("verified weights in private cache serve local inference over the private socket", {
  skip: !process.env.UNSWITCH_TEST_LOCAL_WEIGHTS || process.platform === "win32",
  timeout: 180_000,
}, async t => {
  const { dir, privateRepo } = fixture(t);
  fs.mkdirSync(privateRepo, { recursive: true, mode: 0o700 });
  const dest = path.join(privateRepo, spec.filename);
  await fs.promises.copyFile(process.env.UNSWITCH_TEST_LOCAL_WEIGHTS!, dest, fs.constants.COPYFILE_FICLONE);
  const service = new LocalLlmService(dir, () => assert.fail("unexpected download"));
  t.after(() => service.shutdown());
  assert.equal((await service.status()).models.find(model => model.spec.id === spec.id)?.downloaded, true);
  const response = await service.completeSimple(spec.id, { messages: [{ role: "user", content: "Reply only with the word ready.", timestamp: Date.now() }] },
    { maxTokens: 16, temperature: 0 }, t.signal);
  assert.equal(response.stopReason, "stop", response.errorMessage ?? "Local inference failed");
  assert.match(response.content.map(part => part.type === "text" ? part.text : "").join(""), /ready/i);

  // Realistic full-app chat request with built-in plugins + tools + consecutive users + mid-conversation system message.
  resetUser(LOCAL_USER);
  t.after(() => resetUser(LOCAL_USER));
  registerBuiltInPlugins();
  const state = user(LOCAL_USER);
  const chat: Chat = {
    id: "local-live-real",
    title: "Live test",
    projectId: null,
    model: { provider: "local", id: spec.id },
    pinned: false,
    memoryPaused: true,
    createdAt: 1,
    updatedAt: 1,
    preview: "",
    privateSources: [],
    running: false,
    waiting: null,
  };
  state.chats.push(chat);
  const systemPrompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] });
  const tools = [...(await toolsFor(LOCAL_USER, chat)), ...FILE_TOOLS].map(({ name, label, description, parameters }) => ({
    name,
    label,
    description,
    parameters,
  }));
  const realContext = normalizeContext({
    systemPrompt,
    tools,
    messages: [
      { role: "user", content: "First greeting", timestamp: Date.now() - 2 },
      { role: "user", content: "Reply with one sentence saying hello.", timestamp: Date.now() - 1 },
      { role: "system", content: "Keep answers brief.", timestamp: Date.now() } as never,
    ],
  });
  const streamed = await service.streamSimple(
    spec.id,
    realContext,
    { maxTokens: 128, temperature: 0, reasoning: "medium" },
    () => undefined,
    t.signal,
  );
  assert.ok(streamed.stopReason === "stop" || streamed.stopReason === "toolUse" || streamed.stopReason === "length",
    streamed.errorMessage ?? `Unexpected stopReason: ${streamed.stopReason}`);
  assert.equal(streamed.errorMessage, undefined);
  assert.ok(streamed.content.length > 0, "expected non-empty output from realistic full-app chat");

  await service.deleteModel(spec.id);
  assert.equal(fs.existsSync(dest), false);
  const reopened = new LocalLlmService(dir, () => assert.fail("unexpected download"));
  assert.equal((await reopened.status()).models.find(model => model.spec.id === spec.id)?.downloaded, false);
});
