import "./setup-env.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { EMBEDDING_DTYPE, EMBEDDING_MARKER_FILE, EMBEDDING_MODEL } from "../server/memory/config.mjs";
import { clearCatalogNamespace, dropMemoryIndex, memorySearchStatus, semanticCatalogSearch, setMemorySearch, syncCatalogEmbeddings } from "../server/memory/search.ts";
import { DATA_DIR, LOCAL_USER, user } from "../server/store/db.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import type { Memory } from "../shared/types.ts";
import { deferred } from "./helpers/deferred.ts";
import { fakeWorkers, type WorkerCall } from "./helpers/fake-worker.ts";

const cache = join(DATA_DIR, "memory-index");
const saved = () => (existsSync(cache) ? readdirSync(cache) : []);
const vec = Buffer.from(new Float32Array([1, 0]).buffer).toString("base64");

/** What the worker holds, as the real one keeps it in memory. */
const held = new Map<string, string[]>();
let calls: string[] = [];
/** Waits before the named call is answered. */
let hold: { op: string; reached: () => void; release: Promise<void> } | undefined;

async function answer({ op, args }: WorkerCall) {
  calls.push(op);
  if (hold?.op === op) {
    const { reached, release } = hold;
    hold = undefined;
    reached();
    await release;
  }
  const scope = String(args.namespace ?? args.userId);
  const items = (args.items ?? args.notes) as { id: string; hash: string }[] | undefined;
  if (op === "sync" || op === "syncCatalog") {
    held.set(scope, items!.map((item) => item.id));
    return { total: items!.length, dims: 2, computed: items!.map(({ hash }) => ({ hash, vec })) };
  }
  if (op === "clear" || op === "clearCatalog") held.delete(scope);
  if (op === "searchCatalog") return (held.get(scope) ?? []).map((id) => ({ id, score: 0.9 }));
  return null;
}

function holdNext(op: string) {
  const reached = deferred(), release = deferred();
  hold = { op, reached: reached.resolve, release: release.promise };
  return { reached: reached.promise, release: release.resolve };
}

let restore: () => void;
before(() => {
  // The profile is new, so it is read before there is a key to read it with.
  user(LOCAL_USER);
  setSealingKey(randomBytes(32));
  mkdirSync(join(DATA_DIR, "models"), { recursive: true });
  writeFileSync(join(DATA_DIR, "models", EMBEDDING_MARKER_FILE), JSON.stringify({ config: `${EMBEDDING_MODEL}|${EMBEDDING_DTYPE}|mean` }));
  restore = fakeWorkers(answer);
});
afterEach(async () => {
  await dropMemoryIndex(LOCAL_USER);
  held.clear();
  calls = [];
});
after(() => {
  restore();
  setSealingKey(null);
});

const note: Memory = { id: "mem_1", text: "Lease renews June 1", scope: "personal", kind: "fact", origin: "stated", sourceLabel: "Fixture", createdAt: 1, updatedAt: 1 };

it("turning search by meaning off while it indexes leaves nothing on disk", async () => {
  user(LOCAL_USER).memories = [note];
  const sync = holdNext("sync");
  setMemorySearch(LOCAL_USER, true);
  await sync.reached;
  setMemorySearch(LOCAL_USER, false);
  sync.release();
  while (!calls.includes("clear")) await setImmediate();
  await setImmediate();
  assert.deepEqual(saved(), []);
  assert.equal(held.size, 0);
  assert.equal(memorySearchStatus(LOCAL_USER).indexed, null);
});

const items = [{ id: "a", text: "Lease renews June 1" }];
const search = (namespace: string) => semanticCatalogSearch({ namespace, items, query: "housing contract" });

it("an index cleared while a search fills it is filled again by the next search", async () => {
  const sync = holdNext("syncCatalog");
  const first = search("notes:cleared");
  await sync.reached;
  const cleared = clearCatalogNamespace("notes:cleared");
  sync.release();
  await cleared;
  assert.equal(await first, null, "nothing is known about the notes, so the caller looks for words instead");
  assert.deepEqual(saved(), []);

  assert.deepEqual([...(await search("notes:cleared"))!.keys()], ["a"]);
  assert.equal(saved().length, 1);
  calls = [];
  assert.deepEqual([...(await search("notes:cleared"))!.keys()], ["a"]);
  assert.deepEqual(calls, ["searchCatalog"], "an index that is complete is not filled again");
});

it("an index cleared while it is prepared ahead does not count as complete", async () => {
  const sync = holdNext("syncCatalog");
  const ahead = syncCatalogEmbeddings({ namespace: "skills:learned", items });
  await sync.reached;
  const cleared = clearCatalogNamespace("skills:learned");
  sync.release();
  await cleared;
  assert.equal(await ahead, null);
  assert.deepEqual(saved(), []);
  assert.equal(await syncCatalogEmbeddings({ namespace: "skills:learned", items }), 1);
  assert.deepEqual(held.get("skills:learned"), ["a"]);
});

it("clearing one index leaves the sync of another alone", async () => {
  const sync = holdNext("syncCatalog");
  const first = search("notes:kept");
  await sync.reached;
  const cleared = clearCatalogNamespace("notes:other");
  sync.release();
  await cleared;
  assert.deepEqual([...(await first)!.keys()], ["a"]);
  assert.equal(saved().length, 1);
});
