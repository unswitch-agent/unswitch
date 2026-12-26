import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-mem-expiry-test-"));
process.env.UNSWITCH_DATA_DIR = tempDir;

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("conservative temporary memory expiration (auto-outdated, never auto-deleted)", () => {
  it("parses valid future YYYY-MM-DD dates as end of local day and rejects past, invalid, or far-future dates", async () => {
    const { localDateIso, parseExpiresAt } = await import("../server/memory/store.ts");
    const now = new Date(2026, 10, 22, 12, 0, 0).getTime(); // Nov 22, 2026 noon local

    const valid = parseExpiresAt("2026-11-30", now);
    assert.ok(valid);
    assert.equal(localDateIso(valid), "2026-11-30");
    assert.equal(new Date(valid).getHours(), 23);
    assert.equal(new Date(valid).getMinutes(), 59);

    // Same calendar day stays active until end of day.
    const today = parseExpiresAt("2026-11-22", now);
    assert.ok(today && today > now);

    // ISO-8601 date-times emitted by models are accepted and normalized to end of local day.
    const isoDt = parseExpiresAt("2026-11-30T23:59:59Z", now);
    assert.ok(isoDt);
    assert.equal(localDateIso(isoDt), "2026-11-30");

    // Past, invalid calendar rollover, and >2y far-future dates are ignored (permanent).
    assert.equal(parseExpiresAt("2026-11-21", now), undefined);
    assert.equal(parseExpiresAt("2026-02-31", now), undefined);
    assert.equal(parseExpiresAt("2026-02-31T12:00:00Z", now), undefined);
    assert.equal(parseExpiresAt("next week", now), undefined);
    assert.equal(parseExpiresAt("2099-12-31", now), undefined);
  });

  it("applies a conservative 30-day default expiry to undated model-authored task notes while keeping manual tasks and facts permanent", async () => {
    const { addMemory } = await import("../server/memory/store.ts");
    const { LOCAL_USER } = await import("../server/store/db.ts");

    const modelTask = addMemory(LOCAL_USER, {
      author: { by: "model", ownWords: "I need to prepare for the Globo Strategy Committee." },
      text: "Has preparation work for the Globo Strategy Committee.",
      scope: "personal",
      kind: "task",
      origin: "stated",
      via: "noticed",
      sourceLabel: "Chat: Committee",
    });
    assert.ok(typeof modelTask.expiresAt === "number", "undated model-authored task should get default 30-day expiry");
    const daysAhead = (modelTask.expiresAt - Date.now()) / 86_400_000;
    assert.ok(daysAhead >= 29 && daysAhead <= 31.5, `expected ~30 days ahead, got ${daysAhead}`);

    // Manual task added by the user stays permanent unless the user explicitly sets an expiry.
    const manualTask = addMemory(LOCAL_USER, {
      author: { by: "person" },
      text: "Review quarterly OKRs.",
      scope: "personal",
      kind: "task",
      via: "manual",
      sourceLabel: "Added by you",
    });
    assert.equal(manualTask.expiresAt, undefined);
  });

  it("moves expired temporary notes to outdated (never deletes them) while leaving permanent notes untouched", async () => {
    const { addMemory, expireStaleMemories, relevantMemories, updateMemory } = await import("../server/memory/store.ts");
    const { LOCAL_USER, user } = await import("../server/store/db.ts");

    const soon = Date.now() + 3 * 86_400_000;
    const tempNote = addMemory(LOCAL_USER, {
      author: { by: "model", ownWords: "I am traveling to Lisbon until Nov 25." },
      text: "Traveling to Lisbon until Nov 25, 2026.",
      scope: "personal",
      kind: "fact",
      origin: "stated",
      via: "noticed",
      sourceLabel: "Chat: Travel",
      expiresAt: soon,
    });

    const noticed = addMemory(LOCAL_USER, {
      author: { by: "model", ownWords: "I live in São Paulo." },
      text: "Lives in São Paulo.",
      scope: "personal",
      kind: "fact",
      origin: "stated",
      via: "noticed",
      sourceLabel: "Chat: Intro",
    });

    assert.ok(noticed.expiresAt && Math.abs(noticed.expiresAt - Date.now() - 90 * 86_400_000) < 5000);
    const permanentNote = addMemory(LOCAL_USER, {
      author: { by: "person" }, text: "Lives in Berlin.", scope: "personal", kind: "fact",
      via: "manual", sourceLabel: "Added by you",
    });
    assert.ok(tempNote.expiresAt);
    assert.equal(permanentNote.expiresAt, undefined);
    assert.ok(relevantMemories(LOCAL_USER, "Lisbon", null, 8).some((m) => m.id === tempNote.id));

    // Advance clock past expiry: moves to outdated, never deletes.
    const retired = expireStaleMemories(LOCAL_USER, soon + 1_000);
    assert.equal(retired.length, 1);
    assert.equal(retired[0].id, tempNote.id);

    const stillStored = user(LOCAL_USER).memories.find((m) => m.id === tempNote.id);
    assert.ok(stillStored, "expired note must remain stored, not deleted");
    assert.equal(stillStored.outdated, true);
    assert.equal(stillStored.expiredAutomatically, true);

    // Permanent note is untouched; expired note is excluded from recall.
    const permStored = user(LOCAL_USER).memories.find((m) => m.id === permanentNote.id)!;
    assert.equal(Boolean(permStored.outdated), false);
    assert.equal(
      relevantMemories(LOCAL_USER, "Lisbon", null, 8).some((m) => m.id === tempNote.id),
      false,
    );

    // Marking an auto-expired note current clears its stale expiry so it stays permanently active.
    const restored = updateMemory(LOCAL_USER, tempNote.id, {
      author: { by: "person" },
      outdated: false,
    });
    assert.equal(restored?.outdated, false);
    assert.equal(restored?.expiredAutomatically, undefined);
    assert.equal(restored?.expiresAt, undefined);
    assert.equal(expireStaleMemories(LOCAL_USER, soon + 86_400_000).length, 0);
  });

  it("protects always-in-mind and manual notes from model-set expiry and lets users keep temporary notes permanently", async () => {
    const { addMemory, expireStaleMemories, updateMemory } = await import("../server/memory/store.ts");
    const { LOCAL_USER } = await import("../server/store/db.ts");

    const future = Date.now() + 7 * 86_400_000;

    // Always-in-mind notes never carry an expiry.
    const alwaysNote = addMemory(
      LOCAL_USER,
      {
        author: { by: "model", ownWords: "I am a software architect." },
        text: "Works as a software architect.",
        scope: "personal",
        always: true,
        sourceLabel: "Chat: Profile",
        expiresAt: future,
      },
      true,
    );
    assert.equal(alwaysNote.always, true);
    assert.equal(alwaysNote.expiresAt, undefined);

    // Manual notes written by the user cannot be given an expiry by the model.
    const manualNote = addMemory(LOCAL_USER, {
      author: { by: "person" },
      text: "Prefers concise summaries without filler.",
      scope: "personal",
      via: "manual",
      sourceLabel: "Added by you",
    });
    const afterModelPatch = updateMemory(LOCAL_USER, manualNote.id, {
      author: { by: "model", ownWords: "Prefers concise summaries." },
      expiresAt: future,
    });
    assert.equal(afterModelPatch?.expiresAt, undefined);

    // User can clear an expiry ("Keep permanently") on an active temporary note.
    const temp = addMemory(LOCAL_USER, {
      author: { by: "model", ownWords: "Reviewing Q4 numbers this week." },
      text: "Reviewing Q4 numbers during the week of Nov 23, 2026.",
      scope: "personal",
      via: "noticed",
      sourceLabel: "Chat: Q4",
      expiresAt: future,
    });
    assert.ok(temp.expiresAt);
    for (const expiresAt of [null, future + 86_400_000]) {
      assert.throws(() => updateMemory(LOCAL_USER, temp.id, {
        author: { by: "model", ownWords: "Reviewing Q4 numbers this week." }, expiresAt,
      }), /extend or remove this expiry/);
    }
    assert.equal(temp.expiresAt, future);
    const kept = updateMemory(LOCAL_USER, temp.id, {
      author: { by: "person" },
      expiresAt: null,
    });
    assert.equal(kept?.expiresAt, undefined);
    assert.equal(expireStaleMemories(LOCAL_USER, future + 86_400_000).some((m) => m.id === temp.id), false);
  });

  it("instructs the background notetaker to be conservative about expires_at and never delete", async () => {
    const { buildNotetakerInstructions } = await import("../server/disclosure/auxiliary-input.ts");
    const instructions = buildNotetakerInstructions("en");
    assert.match(instructions, /BE CONSERVATIVE/);
    assert.match(instructions, /Most memories are lasting and MUST NOT expire/);
    assert.match(instructions, /Temporary notes must NEVER be "always": true/);
    assert.match(instructions, /For "kind": "task" notes/);
    assert.match(instructions, /backfill it/);
    assert.match(instructions, /moved to out-of-date automatically \(never deleted\)/);
  });
});
