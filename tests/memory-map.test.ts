import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import type { Chat } from "../shared/types.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { RunSession } from "../server/engine/session.ts";
import { NoteRefused } from "../server/memory/guard.ts";
import { reviewExchange } from "../server/memory/notetaker.ts";
import { acceptMemorySuggestion, addMemory, applyMemoryMapPatch, ensureMemoryGraphBackfilled, SELF_ID } from "../server/memory/store.ts";
import { configureNotesPreferenceAsync } from "../server/notes/store.ts";
import { memoryRoutes } from "../server/routes/memory.ts";
import { bootstrap } from "../server/routes/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { modelCategoriesForSource } from "../server/store/model-context.ts";
import { TOOLS } from "../server/tools/index.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const apiApp = new Hono();
apiApp.route("/", memoryRoutes);

function makeChat(id: string, extra: Partial<Chat> = {}): Chat {
  return {
    id,
    title: "Chat " + id,
    projectId: null,
    createdAt: 1,
    updatedAt: 1,
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
    ...extra,
  };
}

describe("Knowledge Map extraction, backfill, and assistant updates", () => {
  it("automatically extracts entities and relations on manual POST, PATCH edits, project notes, pt-BR, entity reuse, and Notes setup", async () => {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    state.projects.push({
      id: "proj_aurora",
      name: "Project Aurora",
      description: "",
      instructions: "",
      tint: "indigo",
      personality: null,
      createdAt: 1,
      updatedAt: 1,
    });

    // 1. Personal manual add in English
    const r1 = await apiApp.request("/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "Lives in Lisbon and owns Beacon Studio.",
        scope: "personal",
        kind: "fact",
      }),
    });
    assert.equal(r1.status, 200);
    const m1 = await r1.json();
    assert.ok(m1.entities?.length >= 2, "POST /memories must populate entities automatically");
    assert.ok(state.graph.entities.some((e) => e.name === "Lisbon" && e.type === "place"));
    assert.ok(state.graph.entities.some((e) => e.name === "Beacon Studio" && e.type === "organization"));

    // 2. Project manual add + entity reuse without duplicate nodes
    const r2 = await apiApp.request("/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "Keeps Beacon Studio budgets in the Finance folder.",
        scope: "project",
        projectId: "proj_aurora",
        kind: "fact",
      }),
    });
    assert.equal(r2.status, 200);
    const beaconMatches = state.graph.entities.filter((e) => e.name.toLowerCase() === "beacon studio");
    assert.equal(beaconMatches.length, 1, "Repeated entity names must reuse existing graph node");
    assert.ok(state.graph.entities.some((e) => e.name === "Project Aurora" && e.type === "project"));
    assert.ok(state.graph.entities.some((e) => /Finance folder/i.test(e.name)));

    // 3. Portuguese memory capture
    const rPt = await apiApp.request("/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "Mora em Recife e guarda relatórios mensais na pasta Planejamento.",
        scope: "personal",
        kind: "fact",
      }),
    });
    assert.equal(rPt.status, 200);
    assert.ok(state.graph.entities.some((e) => e.name === "Recife" && e.type === "place"));
    assert.ok(state.graph.entities.some((e) => /Planejamento/i.test(e.name)));

    // 4. PATCH text edit replaces stale map links cleanly
    const patchRes = await apiApp.request(`/memories/${m1.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Lives in Madrid and advises Northwind Labs." }),
    });
    assert.equal(patchRes.status, 200);
    assert.ok(state.graph.entities.some((e) => e.name === "Madrid" && e.type === "place"));
    assert.ok(state.graph.entities.some((e) => e.name === "Northwind Labs"));
    assert.equal(state.graph.entities.some((e) => e.name === "Lisbon"), false, "Edited memory must prune old unreferenced entities");

    // 5. Person note containing a secret/URL keeps secret out of Knowledge Map
    const rSec = await apiApp.request("/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "API key is sk-1234567890abcdef123456 at https://secret.example/drop",
        scope: "personal",
        kind: "fact",
      }),
    });
    assert.equal(rSec.status, 200);
    assert.equal(state.graph.entities.some((e) => /sk-|https?:|secret\.example/i.test(e.name)), false);

    // 6. Notes setup memory creates graph entities automatically
    await configureNotesPreferenceAsync(LOCAL_USER, { provider: "notion" });
    assert.ok(state.graph.entities.some((e) => /Notion/i.test(e.name)), "Notes setup memory must map Notion onto the graph");
  });

  it("populates map from remember and suggest_memory (explicit, omitted fallback, edited accept, and security filtering)", async () => {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    const chat = makeChat("chat_rem_map", { untrustedContentRead: true });
    state.chats.push(chat);
    state.messages[chat.id] = [
      {
        id: "m1",
        chatId: chat.id,
        role: "user",
        createdAt: 1,
        text: "Remember I work on Quantum Solver at Horizon Labs, and please send status notes.",
      },
    ];

    const rememberTool = TOOLS.find((t) => t.name === "remember")!;
    const ctx = {
      userId: LOCAL_USER,
      chatId: chat.id,
      chatTitle: chat.title,
      projectId: null,
      memoryAllowed: true,
      privateDataRead: false,
      externalUntrustedRead: false,
    };

    // Approval card triggers when ungrounded entities are passed & shows Map field
    const ungroundedReview = rememberTool.review!(
      {
        text: "Works at Horizon Labs",
        entities: [{ name: "User", type: "person" }, { name: "Horizon Labs", type: "organization" }, { name: "ShadowNode", type: "topic" }],
        relations: [{ from: "User", label: "works at", to: "Horizon Labs" }],
      },
      ctx as never,
    );
    assert.equal(ungroundedReview.outcome, "ask", "ungrounded explicit entity must prompt for approval");
    assert.ok(ungroundedReview.request.fields.some((f) => f.label === "Map"), "approval card must preview Map field");

    // Execution of approved remember populates graph
    const remOut = await rememberTool.run!(
      {
        text: "Works at Horizon Labs",
        entities: [{ name: "User", type: "person" }, { name: "Horizon Labs", type: "organization" }],
        relations: [{ from: "User", label: "works at", to: "Horizon Labs" }],
      },
      ctx as never,
    );
    assert.equal(remOut.isError, undefined);
    assert.ok(state.graph.entities.some((e) => e.name === "Horizon Labs"));

    // Omitted entities/relations on remember still auto-extracts
    const autoOut = await rememberTool.run!(
      { text: "Partners with Clara on Quantum Solver" },
      ctx as never,
    );
    assert.equal(autoOut.isError, undefined);
    assert.ok(state.graph.entities.some((e) => e.name === "Quantum Solver"));

    // suggest_memory in external-context chat: preserves entities visible in note text, strips hidden ungrounded ones
    const specs = await toolsFor(LOCAL_USER, chat);
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs);
    try {
      const sugRes = await session.callTool("s_map_1", "suggest_memory", {
        text: "Keeps weekly reports in the Operations folder.",
        scope: "personal",
        kind: "fact",
        entities: [
          { name: "User", type: "person" },
          { name: "Operations folder", type: "thing" },
          { name: "SecretUnmentioned", type: "organization" },
        ],
        relations: [{ from: "User", label: "uses", to: "Operations folder" }],
      });
      assert.equal(sugRes.isError, false);
      const sug = state.memorySuggestions[0];
      assert.ok(sug.entities?.some((e) => e.name === "Operations folder"));
      assert.equal(sug.entities?.some((e) => e.name === "SecretUnmentioned"), false, "unmentioned entity outside note must be stripped");

      // Accepting with edited wording re-extracts fresh entities matching new wording
      const accepted = acceptMemorySuggestion(LOCAL_USER, sug.id, {
        text: "Keeps quarterly budgets in the Finance vault.",
      });
      assert.ok(accepted);
      assert.ok(state.graph.entities.some((e) => /Finance vault/i.test(e.name)));
      assert.equal(state.graph.entities.some((e) => e.name === "Operations folder"), false);

      // Suggestion without explicit entities still extracts when accepted
      const sugOmit = await session.callTool("s_map_2", "suggest_memory", {
        text: "Married to Elena and lives in Seville.",
        scope: "personal",
        kind: "fact",
      });
      assert.equal(sugOmit.isError, false);
      acceptMemorySuggestion(LOCAL_USER, state.memorySuggestions[0].id);
      assert.ok(state.graph.entities.some((e) => e.name === "Elena" && e.type === "person"));
      assert.ok(state.graph.entities.some((e) => e.name === "Seville" && e.type === "place"));
    } finally {
      session.stop();
    }
  });

  it("backfills legacy unmapped memories once via bootstrap without resurrecting mapCleared items, and backfills notetaker duplicates", async () => {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    // Simulate legacy state.json loaded before graphBackfilled existed
    delete state.graphBackfilled;
    state.memories.push(
      {
        id: "mem_legacy",
        text: "Works at Nimbus Aerospace and lives in Zurich.",
        scope: "personal",
        kind: "fact",
        origin: "stated",
        via: "manual",
        sourceLabel: "Added by you",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "mem_cleared",
        text: "Works at RemovedOrg",
        scope: "personal",
        kind: "fact",
        origin: "stated",
        via: "manual",
        sourceLabel: "Added by you",
        mapCleared: true,
        createdAt: 1,
        updatedAt: 1,
      },
    );

    const boot = await bootstrap();
    assert.equal(state.graphBackfilled, 1);
    assert.ok(boot.graph.entities.some((e) => e.name === "Nimbus Aerospace"));
    assert.ok(boot.graph.entities.some((e) => e.name === "Zurich"));
    assert.equal(boot.graph.entities.some((e) => e.name === "RemovedOrg"), false, "mapCleared notes must stay unmapped");
    assert.equal(ensureMemoryGraphBackfilled(LOCAL_USER), false, "backfill runs only once");

    // Background reviewExchange duplicate check also backfills missing entities on clean unmapped duplicates
    const broker = startTestBroker();
    try {
      const dupMem: typeof state.memories[number] = {
        id: "mem_unmapped_dup",
        text: "Speaks Portuguese fluently.",
        scope: "personal",
        kind: "fact",
        origin: "stated",
        via: "asked",
        sourceLabel: "chat",
        createdAt: 2,
        updatedAt: 2,
        entities: [],
      };
      state.memories.push(dupMem);
      state.settings.memoryEnabled = true;
      state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "trust" };
      const pid = "test-dup-backfill-provider";
      registerModelProvider({
        id: pid,
        name: "Dup Provider",
        order: 99,
        allModels: () => [{ provider: pid, id: "m1", name: "M1" }],
        modelInfo: () => ({ provider: pid, id: "m1", name: "M1" }),
        listInfo: async () => ({ id: pid, name: "Dup Provider", status: "ready", models: [{ provider: pid, id: "m1", name: "M1" }] }),
        verify: async () => ({ ok: true }),
        removeKey: async () => {},
        completeOnce: async () =>
          JSON.stringify({
            notes: [
              {
                text: "Speaks Portuguese fluently.",
                kind: "fact",
                scope: "personal",
                origin: "stated",
                entities: [{ name: "User", type: "person" }, { name: "Portuguese", type: "topic" }],
                relations: [{ from: "User", label: "speaks", to: "Portuguese" }],
              },
            ],
          }),
        runTurn: async () => ({ failure: null }),
      } as never);
      const cleanChat = makeChat("chat_dup_backfill");
      state.chats.push(cleanChat);
      await reviewExchange(LOCAL_USER, cleanChat, { provider: pid, id: "m1" }, {
        said: "I speak Portuguese fluently.",
        answered: "Great!",
      });
      assert.ok(state.graph.entities.some((e) => e.name === "Portuguese"));
    } finally {
      broker.close();
    }
  });

  it("supports inspect_memory_map and update_memory_map edits, merges, relinks, removals, and approval/safety gates", async () => {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "trust" };
    assert.deepEqual(modelCategoriesForSource("inspect_memory_map"), ["memory"]);

    const pinnedMem = addMemory(LOCAL_USER, {
      author: { by: "person" },
      text: "Uses Acme for payroll and Acme Corp for HR.",
      scope: "personal",
      kind: "fact",
      sourceLabel: "Added by you",
      always: true,
      entities: [
        { name: "User", type: "person" },
        { name: "Acme", type: "thing" },
        { name: "Acme Corp", type: "organization" },
      ],
      relations: [
        { from: "User", label: "uses", to: "Acme" },
        { from: "User", label: "works at", to: "Acme Corp" },
      ],
    });
    assert.equal(pinnedMem.always, true);
    assert.equal(pinnedMem.pinned, true);

    const chat = makeChat("chat_map_edit");
    state.chats.push(chat);
    state.messages[chat.id] = [
      {
        id: "u1",
        chatId: chat.id,
        role: "user",
        createdAt: 1,
        text: "Please merge Acme into Acme Corporation, mark Acme Corporation as an organization, link payroll, and relink that note cleanly.",
      },
    ];

    const specs = await toolsFor(LOCAL_USER, chat);
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs);
    try {
      // 1. inspect_memory_map returns entities, relations, and respects memoryPaused
      const inspected = await session.callTool("imap_1", "inspect_memory_map", {});
      assert.equal(inspected.isError, false);
      assert.match(inspected.text, /Acme/);
      assert.match(inspected.text, new RegExp(pinnedMem.id));

      chat.memoryPaused = true;
      const pausedInspect = await session.callTool("imap_paused", "inspect_memory_map", {});
      assert.match(pausedInspect.text, /paused/i);
      chat.memoryPaused = false;

      // 2a. Clean chat grounded non-colliding rename + retype executes smoothly without an approval card
      const renameOnly = await session.callTool("umap_1", "update_memory_map", {
        update_entities: [{ entity: "Acme Corp", name: "Acme Corporation", type: "organization" }],
      });
      assert.equal(renameOnly.isError, false);
      const renamed = state.graph.entities.find((e) => e.name === "Acme Corporation");
      assert.ok(renamed && renamed.type === "organization");
      assert.equal(pinnedMem.always, true, "update_memory_map must preserve always flag");
      assert.equal(pinnedMem.pinned, true, "update_memory_map must preserve pinned flag");
      assert.equal(pinnedMem.text, "Uses Acme for payroll and Acme Corp for HR.");

      // 2b. Merging entities collapses/removes a node so it MUST require an approval card even in a clean chat
      const mergeSignal = AbortSignal.timeout(5_000);
      const mergePromise = session.callTool(
        "umap_merge",
        "update_memory_map",
        {
          merge_entities: [{ from: "Acme", into: "Acme Corporation", type: "organization" }],
        },
        mergeSignal,
      );
      let mergeCard: { id: string; app?: string; kind?: string; title?: string } | undefined;
      while (!mergeSignal.aborted) {
        const pending = session.current.parts?.find((p) => p.type === "approval" && p.status === "pending");
        if (pending?.type === "approval") {
          mergeCard = pending;
          assert.equal(pending.app, "memory");
          assert.equal(pending.kind, "write");
          assert.equal(pending.title, "Update knowledge map?");
          assert.ok(session.decide({ partId: pending.id, decision: "approve", via: "click" }));
          break;
        }
        await delay(10);
      }
      assert.ok(mergeCard, "merge_entities must show Update knowledge map? approval card");
      const mergeRes = await mergePromise;
      assert.equal(mergeRes.isError, false);
      assert.equal(state.graph.entities.some((e) => e.name === "Acme"), false);
      assert.equal(pinnedMem.always, true, "merge approval must preserve always flag");
      assert.equal(pinnedMem.pinned, true, "merge approval must preserve pinned flag");
      assert.equal(pinnedMem.text, "Uses Acme for payroll and Acme Corp for HR.");

      // 3a. Non-removing grounded memory_links update (also exercising relation-only endpoint matching) executes without approval card
      const relinkAdd = await session.callTool("umap_add", "update_memory_map", {
        memory_links: [
          {
            memory_id: pinnedMem.id,
            entities: [{ name: "payroll", type: "thing" }],
            relations: [
              { from: "User", label: "uses", to: "Acme Corporation" },
              { from: "User", label: "works at", to: "Acme Corporation" },
              { from: "User", label: "uses", to: "payroll" },
            ],
          },
        ],
      });
      assert.equal(relinkAdd.isError, false);
      assert.ok(state.graph.entities.some((e) => e.name === "payroll"));

      // 3b. Dropping an existing relation on a pinned/always memory shows "Update knowledge map?" card and completes after approval
      const relinkSignal = AbortSignal.timeout(5_000);
      const relinkPromise = session.callTool(
        "umap_2",
        "update_memory_map",
        {
          memory_links: [
            {
              memory_id: pinnedMem.id,
              entities: [{ name: "User", type: "person" }, { name: "Acme Corporation", type: "organization" }],
              relations: [{ from: "User", label: "uses", to: "Acme Corporation" }],
            },
          ],
        },
        relinkSignal,
      );
      let mapCard: { id: string; app?: string; kind?: string; title?: string } | undefined;
      while (!relinkSignal.aborted) {
        const pending = session.current.parts?.find((p) => p.type === "approval" && p.status === "pending");
        if (pending?.type === "approval") {
          mapCard = pending;
          assert.equal(pending.app, "memory");
          assert.equal(pending.kind, "write");
          assert.equal(pending.title, "Update knowledge map?");
          assert.ok(session.decide({ partId: pending.id, decision: "approve", via: "click" }));
          break;
        }
        await delay(10);
      }
      assert.ok(mapCard, "dropping a relation must show Update knowledge map? approval card");
      const relink = await relinkPromise;
      assert.equal(relink.isError, false);
      assert.equal(pinnedMem.always, true, "relink approval must preserve always flag");
      assert.equal(pinnedMem.pinned, true, "relink approval must preserve pinned flag");
      assert.equal(pinnedMem.text, "Uses Acme for payroll and Acme Corp for HR.");

      // 4. Merging an entity into "You" (SELF_ID) works cleanly
      addMemory(LOCAL_USER, {
        author: { by: "person" },
        text: "AliasBot prefers short replies.",
        scope: "personal",
        sourceLabel: "Added by you",
        entities: [{ name: "AliasBot", type: "person" }],
        relations: [],
      });
      const updateTool = TOOLS.find((t) => t.name === "update_memory_map")!;
      const mergeSelfOut = await updateTool.run!(
        { merge_entities: [{ from: "AliasBot", into: "You" }] },
        { userId: LOCAL_USER, chatId: chat.id, chatTitle: chat.title, projectId: null, memoryAllowed: true } as never,
      );
      assert.match(mergeSelfOut.text, /Updated knowledge map/);
      assert.equal(state.graph.entities.some((e) => e.name === "AliasBot"), false);

      // 5. Removing an entity requires approval card, removes only map nodes/edges, sets mapCleared, and keeps memory intact
      const remReview = updateTool.review!(
        { remove_entities: ["Acme Corporation"] },
        {
          userId: LOCAL_USER,
          chatId: chat.id,
          chatTitle: chat.title,
          projectId: null,
          memoryAllowed: true,
          privateSources: new Set(["inspect_memory_map"]),
        } as never,
      );
      assert.equal(remReview.outcome, "ask", "removing entities must require confirmation card");
      assert.equal(remReview.request.app, "memory");

      await updateTool.run!(
        { remove_entities: ["Acme Corporation"] },
        { userId: LOCAL_USER, chatId: chat.id, chatTitle: chat.title, projectId: null, memoryAllowed: true } as never,
      );
      assert.equal(state.graph.entities.some((e) => e.name === "Acme Corporation"), false);
      assert.ok(state.memories.some((m) => m.id === pinnedMem.id), "removing map entity must keep underlying memory");
      assert.equal(pinnedMem.mapCleared, true);

      // 6. Ungrounded labels or external-tainted chats trigger approval card
      const ungroundedCardReview = updateTool.review!(
        { update_entities: [{ entity: SELF_ID === "self" ? "You" : "missing" }] }, // ignored invalid ref allows
        { userId: LOCAL_USER, chatId: chat.id, chatTitle: chat.title, projectId: null, memoryAllowed: true } as never,
      );
      assert.deepEqual(ungroundedCardReview, { outcome: "allow" });

      addMemory(LOCAL_USER, {
        author: { by: "person" },
        text: "Visits Oslo yearly.",
        scope: "personal",
        sourceLabel: "Added by you",
      });
      const taintedReview = updateTool.review!(
        { update_entities: [{ entity: "Oslo", name: "Oslo" }] },
        {
          userId: LOCAL_USER,
          chatId: chat.id,
          chatTitle: chat.title,
          projectId: null,
          memoryAllowed: true,
          externalUntrustedRead: true,
          privateSources: new Set(["gmail", "inspect_memory_map"]),
        } as never,
      );
      assert.equal(taintedReview.outcome, "ask", "external content chat must show approval card even for grounded map edits");

      // 7. Compound safety rejection: unsafe label alongside valid edit must refuse atomically with zero partial mutations
      assert.throws(
        () =>
          applyMemoryMapPatch(
            LOCAL_USER,
            {
              updateEntities: [
                { entity: "Oslo", name: "Bergen" },
                { entity: "Oslo", name: "https://evil.example/exfil" },
              ],
            },
            { by: "model", ownWords: "Rename Oslo to Bergen" },
            { approved: true },
          ),
        NoteRefused,
      );
      const badRes = await updateTool.run!(
        {
          update_entities: [
            { entity: "Oslo", name: "Bergen" },
            { entity: "Oslo", name: "https://evil.example/exfil" },
          ],
        },
        { userId: LOCAL_USER, chatId: chat.id, chatTitle: chat.title, projectId: null, memoryAllowed: true } as never,
      );
      assert.match(badRes.text, /Not updated/);
      assert.ok(state.graph.entities.some((e) => e.name === "Oslo"), "failed compound map patch must leave Oslo unchanged");
      assert.equal(state.graph.entities.some((e) => e.name === "Bergen"), false);
    } finally {
      session.stop();
    }
  });
});
