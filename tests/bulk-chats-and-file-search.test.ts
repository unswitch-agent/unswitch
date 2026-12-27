import assert from "node:assert/strict";
import test from "node:test";
import type { Artifact, ArtifactSearchResponse, Chat, Project } from "../shared/types.ts";
import { clearArtifactSearchCache, searchArtifacts } from "../server/files/artifact-search.ts";
import { _setCatalogSemanticProviderForTest } from "../server/memory/search.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { projectRoutes } from "../server/routes/projects.ts";
import { chatFilePath, readChatFile } from "../server/store/chat-files.ts";
import { DATA_DIR, LOCAL_USER, newId, resetUser, subscribe } from "../server/store/db.ts";
import { loadExtractedTextCache } from "../server/store/sealed-vector-cache.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import { TOOLS } from "../server/tools/index.ts";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const json = (method: string, body: object) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const createProject = async (name: string): Promise<Project> =>
  (await projectRoutes.request("/projects", json("POST", { name }))).json();

const createChat = async (projectId: string | null = null): Promise<Chat> =>
  (await chatRoutes.request("/chats", json("POST", { projectId }))).json();

const upload = async (chat: Chat, name: string, content: string, mime = "text/plain"): Promise<Artifact> => {
  const res = await artifactRoutes.request(`/chats/${chat.id}/files?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "X-File-Type": mime },
    body: content,
  });
  assert.equal(res.status, 200);
  return res.json();
};

test("POST /chats/batch-delete deletes multiple chats, preserves artifacts, cleans state, and validates input", async (t) => {
  const state = resetUser(LOCAL_USER);
  const c1 = await createChat();
  const c2 = await createChat();
  const cKeep = await createChat();
  const saved = await upload(c1, "kept-after-delete.txt", "important notes");
  state.messages[c1.id] = [{ id: "m1", chatId: c1.id, role: "user", createdAt: 1, text: "hi" }];
  state.transcripts[c1.id] = [{ role: "user", content: "hi" }];

  const events: Array<{ type: string; chatId?: string }> = [];
  const unsub = subscribe(LOCAL_USER, (ev) => {
    if (ev.type === "chat.removed") events.push(ev);
  });
  t.after(() => unsub());

  // Validation
  assert.equal((await chatRoutes.request("/chats/batch-delete", json("POST", { ids: [] }))).status, 400);
  assert.equal((await chatRoutes.request("/chats/batch-delete", json("POST", { ids: [123] }))).status, 400);

  const res = await chatRoutes.request("/chats/batch-delete", json("POST", { ids: [c1.id, c2.id, c1.id] }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; deletedIds: string[] };
  assert.equal(body.ok, true);
  assert.deepEqual(body.deletedIds, [c1.id, c2.id]);
  assert.deepEqual(state.chats.map((c) => c.id), [cKeep.id]);
  assert.equal(state.messages[c1.id], undefined);
  assert.equal(state.transcripts[c1.id], undefined);
  assert.equal(readChatFile(saved.id).toString("utf8"), "important notes");
  assert.deepEqual(events.map((e) => e.chatId), [c1.id, c2.id]);

  // Idempotent retry
  const retry = await chatRoutes.request("/chats/batch-delete", json("POST", { ids: [c1.id] }));
  assert.equal(retry.status, 200);
});

test("POST /chats/batch-move moves multiple chats across projects, clears pins, updates artifacts, and respects todayRunId", async (t) => {
  const state = resetUser(LOCAL_USER);
  const p1 = await createProject("Alpha");
  const p2 = await createProject("Beta");
  const storedP2 = state.projects.find((p) => p.id === p2.id)!;
  storedP2.updatedAt = 1000;

  const c1 = await createChat(null);
  const c2 = await createChat(p1.id);
  const cToday = await createChat(null);
  const storedToday = state.chats.find((c) => c.id === cToday.id)!;
  storedToday.todayRunId = "today_run_0001";
  const f2 = await upload(c2, "report.txt", "beta report");

  await chatRoutes.request(`/chats/${c2.id}`, json("PATCH", { pinned: true }));

  const events: string[] = [];
  const unsub = subscribe(LOCAL_USER, (ev) => events.push(ev.type));
  t.after(() => unsub());

  // Unknown project rejected
  assert.equal((await chatRoutes.request("/chats/batch-move", json("POST", { ids: [c1.id], projectId: "prj_missing" }))).status, 400);
  // Only todayRunId chats -> 409
  assert.equal((await chatRoutes.request("/chats/batch-move", json("POST", { ids: [cToday.id], projectId: p2.id }))).status, 409);

  const res = await chatRoutes.request(
    "/chats/batch-move",
    json("POST", { ids: [c1.id, c2.id, cToday.id, "chat_missing"], projectId: p2.id }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { chats: Chat[]; skippedIds: string[] };
  assert.deepEqual(body.chats.map((c) => c.id), [c1.id, c2.id]);
  assert.deepEqual(body.skippedIds.sort(), ["chat_missing", cToday.id].sort());
  assert.equal(state.chats.find((c) => c.id === c1.id)?.projectId, p2.id);
  assert.equal(state.chats.find((c) => c.id === c2.id)?.projectId, p2.id);
  assert.equal(state.chats.find((c) => c.id === c2.id)?.pinned, false);
  assert.equal(state.chats.find((c) => c.id === cToday.id)?.projectId, null);
  assert.equal(state.artifacts.find((a) => a.id === f2.id)?.projectId, p2.id);
  assert.ok(storedP2.updatedAt > 1000);
  assert.ok(events.includes("chat.upsert"));
  assert.ok(events.includes("artifact"));
  assert.ok(events.includes("projects"));

  // Remove both from project
  const removeRes = await chatRoutes.request("/chats/batch-move", json("POST", { ids: [c1.id, c2.id], projectId: null }));
  assert.equal(removeRes.status, 200);
  assert.equal(state.chats.find((c) => c.id === c1.id)?.projectId, null);
  assert.equal(state.chats.find((c) => c.id === c2.id)?.projectId, null);
  assert.equal(state.artifacts.find((a) => a.id === f2.id)?.projectId, null);
});

test("POST /artifacts/batch-delete removes multiple files, clears chat links, emits events, and validates input", async (t) => {
  const state = resetUser(LOCAL_USER);
  const chat = await createChat();
  const f1 = await upload(chat, "one.txt", "first file");
  const f2 = await upload(chat, "two.txt", "second file");
  const fKeep = await upload(chat, "keep.txt", "third file");
  state.messages[chat.id] = [
    {
      id: "m1",
      chatId: chat.id,
      role: "user",
      createdAt: 1,
      text: "attached",
      attachments: [
        { id: f1.id, name: f1.title, size: 10, mime: "text/plain" },
        { id: fKeep.id, name: fKeep.title, size: 10, mime: "text/plain" },
      ],
      parts: [{ type: "artifact", id: "p1", artifactId: f2.id, kind: "file", title: f2.title, subtitle: "" }],
    },
  ];

  const removedIds: string[] = [];
  const unsub = subscribe(LOCAL_USER, (ev) => {
    if (ev.type === "artifact.removed") removedIds.push(ev.id);
  });
  t.after(() => unsub());

  assert.equal((await artifactRoutes.request("/artifacts/batch-delete", json("POST", { ids: [] }))).status, 400);

  const res = await artifactRoutes.request("/artifacts/batch-delete", json("POST", { ids: [f1.id, f2.id, "art_0000000000000000"] }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; deletedIds: string[]; failedIds: string[] };
  assert.equal(body.ok, true);
  assert.equal(body.failedIds.length, 0);
  assert.deepEqual(state.artifacts.map((a) => a.id), [fKeep.id]);
  assert.throws(() => readChatFile(f1.id));
  assert.throws(() => readChatFile(f2.id));
  assert.equal(readChatFile(fKeep.id).toString("utf8"), "third file");
  assert.deepEqual(state.messages[chat.id]?.[0]?.attachments?.map((a) => a.id), [fKeep.id]);
  assert.deepEqual(state.messages[chat.id]?.[0]?.parts, []);
  assert.deepEqual(removedIds, [f1.id, f2.id]);
});

test("POST /artifacts/search supports lexical fallback across artifact kinds, scopes, and clean snippets", async () => {
  clearArtifactSearchCache();
  _setCatalogSemanticProviderForTest(null);
  const state = resetUser(LOCAL_USER);
  const project = await createProject("Operations");
  const generalChat = await createChat(null);
  const projChat = await createChat(project.id);

  const txtFile = await upload(generalChat, "vendor-notes.txt", "We negotiated a multi-year cloud hosting renewal with Northstar.");
  const doc: Artifact = {
    id: newId("art"),
    chatId: projChat.id,
    projectId: project.id,
    kind: "document",
    title: "Q4 Budget Summary",
    createdAt: Date.now() - 1000,
    markdown: "# Overview\nTravel expenses dropped after consolidating regional offsites.",
  };
  const sheet: Artifact = {
    id: newId("art"),
    chatId: generalChat.id,
    projectId: null,
    kind: "spreadsheet",
    title: "Quarterly Forecast",
    createdAt: Date.now() - 2000,
    columns: ["Department", "Quarter", "Variance"],
    rows: [["Engineering", "Q3", "12400"]],
  };
  const slides: Artifact = {
    id: newId("art"),
    chatId: generalChat.id,
    projectId: null,
    kind: "presentation",
    title: "Board Update",
    createdAt: Date.now() - 3000,
    slides: [{ title: "Hiring Plan", bullets: ["Add two staff designers in Lisbon"] }],
  };
  const audio: Artifact = {
    id: newId("art"),
    chatId: generalChat.id,
    projectId: null,
    kind: "audio",
    title: "Weekly Briefing",
    createdAt: Date.now() - 4000,
    audio: {
      seconds: 60,
      bytes: 1024,
      transcript: [{ speaker: "Host", text: "Battery recycling milestones were hit ahead of schedule." }],
    },
  };
  const visual: Artifact = {
    id: newId("art"),
    chatId: generalChat.id,
    projectId: null,
    kind: "visual",
    title: "Funnel Breakdown",
    createdAt: Date.now() - 5000,
    visual: {
      title: "Conversion Funnel",
      subtitle: "Signup retention cohort",
      spokenSummary: "Onboarding completions jumped sharply.",
      ui: {
        root: "root",
        elements: { root: { type: "Card", props: { title: "Trial to paid conversion" } } },
      },
    },
  };
  state.artifacts.push(doc, sheet, slides, audio, visual);

  assert.equal((await artifactRoutes.request("/artifacts/search", json("POST", { query: 42 }))).status, 400);

  const check = async (query: string, expectedId: string, scope: string | null = null) => {
    const res = await artifactRoutes.request("/artifacts/search", json("POST", { query, scope }));
    assert.equal(res.status, 200);
    const data = (await res.json()) as ArtifactSearchResponse;
    assert.equal(data.mode, "lexical");
    assert.equal(data.matches[0]?.id, expectedId, `expected ${expectedId} for query "${query}"`);
    assert.equal(data.matches[0]?.matchType, "keyword");
    assert.ok(data.matches[0]?.snippet && data.matches[0].snippet.length > 0);
  };

  await check("Northstar", txtFile.id);
  await check("regional offsites", doc.id, project.id);
  await check("12400", sheet.id, "general");
  await check("Lisbon", slides.id);
  await check("Battery recycling", audio.id);
  await check("retention cohort", visual.id);

  // Scope isolation: project doc must not appear in general scope
  const scopedRes = await artifactRoutes.request("/artifacts/search", json("POST", { query: "regional offsites", scope: "general" }));
  const scopedData = (await scopedRes.json()) as ArtifactSearchResponse;
  assert.equal(scopedData.matches.length, 0);
});

test("searchArtifacts supports multi-chunk semantic matching, hybrid fusion, cache eviction, and mid-flight revalidation", async (t) => {
  clearArtifactSearchCache();
  t.after(() => {
    _setCatalogSemanticProviderForTest(null);
    clearArtifactSearchCache();
  });

  const state = resetUser(LOCAL_USER);
  const project = await createProject("Research");
  const chat = await createChat(project.id);

  // Long document whose relevant passage lives in a later chunk (index >= 1).
  const filler = "Routine operational status update covering weekly metrics and meeting logistics. ".repeat(20);
  const longDoc: Artifact = {
    id: newId("art"),
    chatId: chat.id,
    projectId: project.id,
    kind: "document",
    title: "Annual Memo",
    createdAt: Date.now(),
    markdown: `${filler}\n\nSolar desalination membranes lowered energy consumption by thirty percent in coastal pilots.`,
  };
  const exactDoc: Artifact = {
    id: newId("art"),
    chatId: chat.id,
    projectId: project.id,
    kind: "document",
    title: "Clean Water Proposal",
    createdAt: Date.now() - 100,
    markdown: "Proposal covering municipal water filtration upgrades and funding milestones.",
  };
  state.artifacts.push(longDoc, exactDoc);

  let seenChunkIds: string[] = [];
  _setCatalogSemanticProviderForTest(({ items }) => {
    seenChunkIds = items.map((i) => i.id);
    const laterChunk = items.find((i) => i.id.startsWith(`${longDoc.id}#`) && i.text.includes("Solar desalination"));
    return [
      ...(laterChunk ? [{ id: laterChunk.id, score: 0.91 }] : []),
      { id: `${exactDoc.id}#0`, score: 0.65 },
    ];
  });

  const res = await searchArtifacts(LOCAL_USER, { query: "water filtration", scope: project.id });
  assert.equal(res.mode, "semantic");
  assert.ok(seenChunkIds.some((id) => id === `${longDoc.id}#1`), "long document must be indexed in multiple chunks");
  assert.equal(res.matches.length, 2);

  const longMatch = res.matches.find((m) => m.id === longDoc.id);
  const exactMatch = res.matches.find((m) => m.id === exactDoc.id);
  assert.equal(longMatch?.matchType, "semantic");
  assert.match(longMatch?.snippet ?? "", /Solar desalination membranes/);
  assert.equal(exactMatch?.matchType, "both");

  // Mid-flight deletion: deleting an artifact while semantic search awaits removes it from returned matches.
  _setCatalogSemanticProviderForTest(async ({ items }) => {
    state.artifacts = state.artifacts.filter((a) => a.id !== longDoc.id);
    return items.map((i) => ({ id: i.id, score: 0.88 }));
  });
  const afterDelete = await searchArtifacts(LOCAL_USER, { query: "water filtration", scope: project.id });
  assert.equal(afterDelete.matches.some((m) => m.id === longDoc.id), false);
});

test("search_saved_files searches across chats with strict scope, paused-chat, memory, and reading rules", async (t) => {
  clearArtifactSearchCache();
  setSealingKey(randomBytes(32));
  t.after(() => {
    _setCatalogSemanticProviderForTest(null);
    clearArtifactSearchCache();
    setSealingKey(null);
  });

  const state = resetUser(LOCAL_USER);
  const projA = await createProject("Alpha");
  const projB = await createProject("Beta");
  const chatA1 = await createChat(projA.id);
  const chatA2 = await createChat(projA.id);
  const chatPaused = await createChat(projA.id);
  const chatToday = await createChat(projA.id);
  const chatB = await createChat(projB.id);
  const chatGeneral = await createChat(null);

  state.chats.find((c) => c.id === chatPaused.id)!.memoryPaused = true;
  state.chats.find((c) => c.id === chatToday.id)!.todayRunId = "today_run_fixture";

  const markerText = "Vendor renewal quote expires December 30 with net-45 payment terms.";
  const docA1 = await upload(chatA1, "vendor-quote.txt", markerText, "text/plain");
  await upload(chatPaused, "paused-secret.txt", "Hidden paused vendor renewal quote.", "text/plain");
  await upload(chatToday, "today-run.txt", "Hidden today vendor renewal quote.", "text/plain");
  await upload(chatB, "beta-quote.txt", "Hidden beta vendor renewal quote.", "text/plain");
  await upload(chatGeneral, "general-quote.txt", "Hidden general vendor renewal quote.", "text/plain");

  const tool = TOOLS.find((spec) => spec.name === "search_saved_files");
  assert.ok(tool, "search_saved_files must be registered");

  const ctx = {
    userId: LOCAL_USER,
    chatId: chatA2.id,
    chatTitle: "Follow-up",
    projectId: projA.id,
    memoryAllowed: true,
  };

  // Refuses cleanly when memory is paused/off.
  const denied = await tool.run({ query: "vendor renewal" }, { ...ctx, memoryAllowed: false });
  assert.match(denied.text, /memory is off or paused/i);

  // Finds file across chats in same project via semantic provider while excluding paused/today/other-project files.
  let seenIds: string[] = [];
  _setCatalogSemanticProviderForTest(({ items }) => {
    seenIds = items.map((i) => i.id);
    const match = items.find((i) => i.id.startsWith(`${docA1.id}#`));
    return match ? [{ id: match.id, score: 0.9 }] : [];
  });
  const found = await tool.run({ query: "supplier contract terms" }, ctx);
  assert.ok(seenIds.some((id) => id.startsWith(`${docA1.id}#`)));
  assert.equal(seenIds.some((id) => !id.startsWith(`${docA1.id}#`)), false, "ineligible artifacts must never be sent to semantic index");
  assert.match(found.text, new RegExp(docA1.id));
  assert.match(found.text, /vendor-quote\.txt/);
  assert.doesNotMatch(found.text, /Hidden/);
  assert.deepEqual(found.citationKeys, [docA1.id]);
  assert.ok(found.copiedEvidence);

  // Extracted text persists encrypted in memory-index/ without plaintext leak.
  const cacheDir = join(DATA_DIR, "memory-index");
  const textShards = readdirSync(cacheDir).filter((n) => n.startsWith("art-text-"));
  assert.equal(textShards.length, 1);
  assert.equal(readFileSync(join(cacheDir, textShards[0]!)).includes("net-45 payment terms"), false);
  assert.equal(loadExtractedTextCache(DATA_DIR, LOCAL_USER).get(docA1.id)?.text.includes("net-45"), true);

  // Reads matched file content by file_id, wrapped as untrusted.
  const readRes = await tool.run({ file_id: docA1.id }, ctx);
  assert.match(readRes.text, /net-45 payment terms/);
  assert.deepEqual(readRes.citationKeys, [docA1.id]);

  // Refuses reading file from another project or paused chat.
  const blockedRead = await tool.run({ file_id: state.artifacts.find((a) => a.title === "beta-quote.txt")!.id }, ctx);
  assert.match(blockedRead.text, /not found in the current scope/i);
  const pausedRead = await tool.run({ file_id: state.artifacts.find((a) => a.title === "paused-secret.txt")!.id }, ctx);
  assert.match(pausedRead.text, /not found in the current scope/i);

  // Deleting the artifact evicts it from the encrypted extracted-text cache.
  const delRes = await artifactRoutes.request(`/artifacts/${docA1.id}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal(loadExtractedTextCache(DATA_DIR, LOCAL_USER).has(docA1.id), false);
});

test("a second search opens no file again, however many there are", async t => {
  resetUser(LOCAL_USER);
  clearArtifactSearchCache(LOCAL_USER);
  const chats: Chat[] = []; // Each one holds up to 64 files.
  for (let index = 0; index < 5; index++) chats.push(await createChat());
  const files: Artifact[] = [];
  for (let index = 0; index < 257; index++) files.push(await upload(chats[index % 5]!, `note-${index}.txt`, `invoice number ${index}`));
  const found = async (query: string) => (await searchArtifacts(LOCAL_USER, { query, limit: 200 })).matches.length;
  assert.equal(await found("invoice number"), 200);
  t.after(() => clearArtifactSearchCache(LOCAL_USER));
  // Saved files never change, so other contents only show up if a file is opened again.
  for (const file of files) writeFileSync(chatFilePath(file.id), "opened again");
  assert.equal(await found("opened again"), 0);
  assert.equal(await found("invoice number"), 200);
});

test("a file that could not be read is tried again later instead of counting as empty", async t => {
  resetUser(LOCAL_USER);
  clearArtifactSearchCache(LOCAL_USER);
  const file = await upload(await createChat(), "contract.txt", "termination clause");
  const path = chatFilePath(file.id), away = `${path}.away`;
  const found = async () => (await searchArtifacts(LOCAL_USER, { query: "termination clause" })).matches.map(match => match.id);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  renameSync(path, away);
  mkdirSync(path);
  assert.deepEqual(await found(), []);
  rmdirSync(path);
  renameSync(away, path);
  assert.deepEqual(await found(), [], "not at every search");
  t.mock.timers.tick(11 * 60_000);
  assert.deepEqual(await found(), [file.id]);
});
