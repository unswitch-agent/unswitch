import assert from "node:assert/strict";
import test from "node:test";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { addMemory, relevantMemories, SELF_ID } from "../server/memory/store.ts";

const person = { by: "person" as const };

function addFillerMemories(count: number, baseTime: number) {
  for (let i = 0; i < count; i++) {
    const m = addMemory(LOCAL_USER, {
      author: person,
      text: `Unrelated routine note number ${i + 1} about gardening tools.`,
      scope: "personal",
      kind: "fact",
      origin: "stated",
      sourceLabel: "Manual",
    });
    m.updatedAt = baseTime + i * 1000;
  }
}

test("relevantMemories walks named-entity 1-hop edges inside limit=8 without outranking direct hits", () => {
  resetUser(LOCAL_USER);
  const older = Date.now() - 30 * 86_400_000;

  const bridge = addMemory(LOCAL_USER, {
    author: person,
    text: "Alice works at Horizon.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Alice", type: "person" }, { name: "Horizon", type: "organization" }],
    relations: [{ from: "Alice", label: "works at", to: "Horizon" }],
  });
  bridge.updatedAt = older;

  const hopTarget = addMemory(LOCAL_USER, {
    author: person,
    text: "Horizon prefers concise bulleted status updates.",
    scope: "personal",
    kind: "preference",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Horizon", type: "organization" }],
  });
  hopTarget.updatedAt = older;

  addFillerMemories(8, Date.now() - 10_000);

  const hits = relevantMemories(LOCAL_USER, "Draft an email to Alice", null, 8);
  assert.equal(hits.length, 8);
  assert.equal(hits[0]?.id, bridge.id, "direct entity match must rank above 1-hop neighbor");
  assert.ok(hits.some((m) => m.id === hopTarget.id), "1-hop neighbor should displace unrelated filler inside limit=8");
  assert.ok(hits.findIndex((m) => m.id === bridge.id) < hits.findIndex((m) => m.id === hopTarget.id));
});

test("relevantMemories seeds 1-hop walks from lexical and semantic direct hits", () => {
  resetUser(LOCAL_USER);
  const older = Date.now() - 30 * 86_400_000;

  const lease = addMemory(LOCAL_USER, {
    author: person,
    text: "The lease renewal covers the apartment at Oakwood.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Oakwood", type: "place" }],
  });
  lease.updatedAt = older;

  const link = addMemory(LOCAL_USER, {
    author: person,
    text: "Oakwood is managed by Meridian.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Oakwood", type: "place" }, { name: "Meridian", type: "organization" }],
    relations: [{ from: "Oakwood", label: "managed by", to: "Meridian" }],
  });
  link.updatedAt = older;

  const notice = addMemory(LOCAL_USER, {
    author: person,
    text: "Meridian requires 60 days written notice.",
    scope: "personal",
    kind: "procedure",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Meridian", type: "organization" }],
  });
  notice.updatedAt = older;

  addFillerMemories(8, Date.now() - 10_000);

  // Lexical seed: query matches "lease renewal" without naming Oakwood or Meridian.
  const lexHits = relevantMemories(LOCAL_USER, "lease renewal", null, 8);
  assert.equal(lexHits.length, 8);
  assert.ok(lexHits.some((m) => m.id === lease.id));
  assert.ok(lexHits.some((m) => m.id === notice.id), "lexical direct hit must walk Oakwood -> Meridian");

  // Semantic seed: zero lexical overlap, only `meaning` scores the Oakwood memory.
  const meaning = new Map<string, number>([[lease.id, 0.92]]);
  const semHits = relevantMemories(LOCAL_USER, "housing contract deadline", null, 8, meaning);
  assert.equal(semHits.length, 8);
  assert.equal(semHits[0]?.id, lease.id);
  assert.ok(semHits.some((m) => m.id === notice.id), "semantic direct hit must walk Oakwood -> Meridian");
});

test("relevantMemories excludes SELF_ID hub edges and applies degree damping", () => {
  const state = resetUser(LOCAL_USER);
  const older = Date.now() - 30 * 86_400_000;

  const espresso = addMemory(LOCAL_USER, {
    author: person,
    text: "User likes Espresso.",
    scope: "personal",
    kind: "preference",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "User", type: "person" }, { name: "Espresso", type: "thing" }],
    relations: [{ from: "User", label: "likes", to: "Espresso" }],
  });
  espresso.updatedAt = older;

  const linear = addMemory(LOCAL_USER, {
    author: person,
    text: "User uses Linear for tracking.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "User", type: "person" }, { name: "Linear", type: "thing" }],
    relations: [{ from: "User", label: "uses", to: "Linear" }],
  });
  linear.updatedAt = older;

  // Verify both edges really connect through SELF_ID.
  assert.ok(state.graph.relations.some((r) => r.from === SELF_ID && r.memoryId === espresso.id));
  assert.ok(state.graph.relations.some((r) => r.from === SELF_ID && r.memoryId === linear.id));

  addFillerMemories(8, Date.now() - 10_000);
  const selfHits = relevantMemories(LOCAL_USER, "Espresso", null, 8);
  assert.equal(selfHits.some((m) => m.id === linear.id), false, "SELF_ID edges must never cross-boost unrelated memories");

  // Degree damping: FocusedNode (deg=1) should outrank HubNode (connected to a 9-neighbor seed).
  resetUser(LOCAL_USER);
  const focusedBridge = addMemory(LOCAL_USER, {
    author: person,
    text: "Clara pairs with Cobalt.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Clara", type: "person" }, { name: "Cobalt", type: "project" }],
    relations: [{ from: "Clara", label: "pairs with", to: "Cobalt" }],
  });
  focusedBridge.updatedAt = older;
  const focusedTarget = addMemory(LOCAL_USER, {
    author: person,
    text: "Cobalt ships on Tuesdays.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Cobalt", type: "project" }],
  });
  focusedTarget.updatedAt = older;

  const hubNeighbors = Array.from({ length: 9 }, (_, i) => `Spoke${i}`);
  addMemory(LOCAL_USER, {
    author: person,
    text: "Devon tracks many spokes.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Devon", type: "person" }, ...hubNeighbors.map((name) => ({ name, type: "topic" as const }))],
    relations: hubNeighbors.map((to) => ({ from: "Devon", label: "tracks", to })),
  }).updatedAt = older;
  const hubTarget = addMemory(LOCAL_USER, {
    author: person,
    text: "Spoke0 runs monthly.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Spoke0", type: "topic" }],
  });
  hubTarget.updatedAt = older;

  const ranked = relevantMemories(LOCAL_USER, "Clara Devon", null, 8);
  const focusedIdx = ranked.findIndex((m) => m.id === focusedTarget.id);
  const hubIdx = ranked.findIndex((m) => m.id === hubTarget.id);
  assert.ok(focusedIdx !== -1 && hubIdx !== -1);
  assert.ok(focusedIdx < hubIdx, "deg=1 1-hop neighbor must outrank deg=9 hub neighbor");
});

test("relevantMemories isolates bridge edges by project scope, outdated state, always bridging, and empty queries", () => {
  const state = resetUser(LOCAL_USER);
  const older = Date.now() - 30 * 86_400_000;

  // Cross-project bridge in proj_b must NOT leak into proj_a or null.
  addMemory(LOCAL_USER, {
    author: person,
    text: "Alice owns SecretVendor in beta.",
    scope: "project",
    projectId: "proj_b",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Alice", type: "person" }, { name: "SecretVendor", type: "organization" }],
    relations: [{ from: "Alice", label: "owns", to: "SecretVendor" }],
  }).updatedAt = older;
  const secretVendorPersonal = addMemory(LOCAL_USER, {
    author: person,
    text: "SecretVendor invoice code is ZX9.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "SecretVendor", type: "organization" }],
  });
  secretVendorPersonal.updatedAt = older;

  // Outdated bridge must NOT be walked.
  const staleBridge = addMemory(LOCAL_USER, {
    author: person,
    text: "Alice consulted OldAgency.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Alice", type: "person" }, { name: "OldAgency", type: "organization" }],
    relations: [{ from: "Alice", label: "consulted", to: "OldAgency" }],
  });
  staleBridge.outdated = true;
  const oldAgencyNote = addMemory(LOCAL_USER, {
    author: person,
    text: "OldAgency archive notes live in vault.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "OldAgency", type: "organization" }],
  });
  oldAgencyNote.updatedAt = older;

  // Active in-scope `always` bridge must still bridge while staying excluded when withoutAlways: true.
  const alwaysBridge = addMemory(LOCAL_USER, {
    author: person,
    text: "Alice collaborates with Horizon.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    always: true,
    sourceLabel: "Manual",
    entities: [{ name: "Alice", type: "person" }, { name: "Horizon", type: "organization" }],
    relations: [{ from: "Alice", label: "collaborates with", to: "Horizon" }],
  });
  alwaysBridge.updatedAt = older;
  const horizonTarget = addMemory(LOCAL_USER, {
    author: person,
    text: "Horizon reviews happen Fridays.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    sourceLabel: "Manual",
    entities: [{ name: "Horizon", type: "organization" }],
  });
  horizonTarget.updatedAt = older;

  addFillerMemories(8, Date.now() - 10_000);

  const hitsA = relevantMemories(LOCAL_USER, "Alice", "proj_a", 8, null, { withoutAlways: true });
  assert.equal(hitsA.length, 8);
  assert.equal(hitsA.some((m) => m.id === alwaysBridge.id), false, "always memory stays excluded when withoutAlways=true");
  assert.ok(hitsA.some((m) => m.id === horizonTarget.id), "active always bridge must still boost 1-hop Horizon target");
  assert.equal(hitsA.some((m) => m.id === secretVendorPersonal.id), false, "proj_b edge must not bridge into proj_a");
  assert.equal(hitsA.some((m) => m.id === oldAgencyNote.id), false, "outdated edge must not bridge");

  // Also confirm null scope ignores proj_b bridge.
  const hitsNull = relevantMemories(LOCAL_USER, "Alice", null, 8, null, { withoutAlways: true });
  assert.equal(hitsNull.some((m) => m.id === secretVendorPersonal.id), false, "proj_b edge must not bridge into personal scope");

  // Empty query respects limit=8 and doesn't crash or distort ordering.
  const emptyHits = relevantMemories(LOCAL_USER, "", null, 8);
  assert.equal(emptyHits.length, Math.min(8, state.memories.filter((m) => !m.outdated && m.scope === "personal").length));
});
