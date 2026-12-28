// The Start file, how the server saves it, and the counts behind "Waiting for you".
import "./setup-env.mjs";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import { TILE_SIZES } from "@unswitch/cards/tiles";
import { MAX_TABS, readStart, START_TABS, START_TILES, STARTER_LAYOUT, TILE_MOTIONS, writeStart } from "../shared/start-layout.ts";
import type { JobState, TodayItem } from "../shared/types.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";

const wall = (...lines: string[]) => ["```wall", ...lines, "```", ""].join("\n");
const file = (...lines: string[]) => `# Start\n\n${wall(...lines)}`;
const tabbed = (...tabs: string[]) => ["# Start", "", "```tabs", ...tabs, "```", "", wall("chat | small")].join("\n");
const SAVED = "tile_00000000000000ab";
const tiles = (text: string) => readStart(text)?.tiles ?? null;

describe("the Start file", () => {
  it("reads back every tile at every size", () => {
    assert.equal(START_TILES.length, 14);
    for (const name of START_TILES) for (const size of TILE_SIZES) assert.deepEqual(tiles(file(`${name} | ${size}`)), [{ name, size }], `${name} ${size}`);
    for (const size of TILE_SIZES) assert.deepEqual(tiles(file(`${SAVED} | ${size}`, `tile_inbox | ${size}`)), [{ name: SAVED, size }, { name: "tile_inbox", size }]);
    assert.deepEqual(readStart(writeStart(STARTER_LAYOUT)), STARTER_LAYOUT);
    for (const motion of TILE_MOTIONS) {
      const chosen = { tabs: STARTER_LAYOUT.tabs, tiles: [{ name: "chat", size: "small", motion }, { name: "files", size: "wide" }] } as const;
      assert.match(writeStart(chosen), new RegExp(`^chat \\| small \\| ${motion}\\nfiles \\| wide$`, "m"), "only a choice is written down");
      assert.deepEqual(readStart(writeStart(chosen)), chosen);
    }
    assert.deepEqual(tiles(writeStart({ ...STARTER_LAYOUT, tiles: [] })), [], "an empty Start is a choice, not a damaged file");
  });

  it("starts with the pages people look for first, and keeps the ones someone chose", () => {
    assert.deepEqual(STARTER_LAYOUT.tabs, ["start", "today", "tile_calendar", "tile_tasks", "projects", "tile_inbox"]);
    assert.deepEqual(readStart(file("chat | small"))?.tabs, STARTER_LAYOUT.tabs, "a file from before there were tabs gets the first ones");
    assert.deepEqual(readStart(tabbed("start", "FILES", SAVED))?.tabs, ["start", "files", SAVED]);
    assert.deepEqual(readStart(tabbed("start"))?.tabs, ["start"]);
    assert.deepEqual(readStart(tabbed(...START_TABS))?.tabs, START_TABS);
  });

  it("starts with few tiles that fill whole rows on a wall of 4, 6, 8 or 12 columns", () => {
    assert.equal(STARTER_LAYOUT.tiles.length, 8);
    const units = { small: [1, 1], medium: [2, 2], wide: [4, 2], large: [4, 4] } as const;
    for (const columns of [4, 6, 8, 12]) {
      // The wall is a dense grid: each tile goes to the first place with room for it.
      const rows: boolean[][] = [], free = (x: number, y: number) => !rows[y]?.[x];
      for (const { size } of STARTER_LAYOUT.tiles) {
        const [wide, high] = units[size], cells = (x: number, y: number) => Array.from({ length: wide * high }, (_, i) => [x + i % wide, y + Math.floor(i / wide)] as const);
        for (let at = 0; ; at++) {
          const x = at % columns, y = Math.floor(at / columns);
          if (x + wide > columns || !cells(x, y).every(([cx, cy]) => free(cx, cy))) continue;
          for (const [cx, cy] of cells(x, y)) (rows[cy] ??= [])[cx] = true;
          break;
        }
      }
      assert.ok(rows.every(row => Array.from({ length: columns }, (_, x) => row[x]).every(Boolean)), `${columns} columns have no gap`);
    }
  });

  it("accepts what a person would type by hand", () => {
    assert.deepEqual(tiles("```wall\r\n  Brief|LARGE \r\n\r\nchat | small\r\n```"), [{ name: "brief", size: "large" }, { name: "chat", size: "small" }]);
  });

  it("refuses the whole file when any part is unknown", () => {
    const many = Array.from({ length: MAX_TABS }, (_, i) => `tile_${String(i).padStart(16, "0")}`);
    for (const [why, text] of Object.entries({
      "no block": "# Start\n", empty: "", "unknown tile": file("brief | large", "weather | medium"), "approval tile": file("needs you | wide"),
      "unknown size": file("brief | huge"), "no size": file("brief"), "third part": file("brief | large | sender: maya"), "empty third part": file("brief | large |"), "fourth part": file("brief | large | live | static"), twice: file("chat | small", "chat | medium"),
      "built-in object name": file("constructor | small"), "text after": file("chat | small") + "\nMore", "two blocks": file("chat | small") + file("files | small"),
      "not closed": "```wall\nchat | small\n", "too long": file("chat | small", ...Array<string>(8_000).fill("")), "a tile ID that isn't one": file("tile_x | small"),
      "Start is not first": tabbed("today", "start"), "no Start": tabbed("today"), "no tabs": tabbed(), "unknown tab": tabbed("start", "settings"), "tab twice": tabbed("start", "today", "today"),
      "too many tabs": tabbed("start", ...many), "tabs after the wall": file("chat | small") + "\n```tabs\nstart\n```\n", "two tab blocks": "```tabs\nstart\n```\n" + tabbed("start"),
    })) assert.equal(readStart(text), null, why);
  });

  it("answers quickly for a long file that is almost right", () => {
    // Processor time, so that other work on the computer does not count.
    const start = process.cpuUsage();
    for (const text of ["```wall\n" + "\n".repeat(7_990), "# " + " \n".repeat(3_990), "\n".repeat(7_999) + "x", "```tabs\n```\n" + "\n".repeat(7_900) + "x", "```tabs\n" + "`\n".repeat(3_900)]) assert.equal(readStart(text), null);
    const used = process.cpuUsage(start);
    assert.ok((used.user + used.system) / 1000 < 500);
  });
});

describe("Start on the server", () => {
  let broker: TestBrokerHarness;
  let app: Hono;
  let db: typeof import("../server/store/db.ts");
  const patch = async (body: unknown) => {
    const response = await app.request("/api/settings", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as { start?: boolean; startLayout?: string | null; error?: string } };
  };
  before(async () => {
    broker = startTestBroker();
    db = await import("../server/store/db.ts");
    app = new Hono().route("/api", (await import("../server/routes/settings.ts")).settingsRoutes);
  });
  after(() => broker.close());

  it("is on until the person turns it off", async () => {
    assert.notEqual(db.resetUser(db.LOCAL_USER).settings.start, false);
    assert.notEqual((await patch({ start: "no" })).body.start, false);
    assert.equal((await patch({ start: false })).body.start, false);
    assert.equal(db.user().settings.start, false);
  });

  it("saves tabs and tiles in one form, keeps them through other changes, and clears them", async () => {
    const written = writeStart({ tabs: ["start", "files"], tiles: [{ name: "brief", size: "large" }] });
    const saved = await patch({ startLayout: "```tabs\nstart\nFiles\n```\n```wall\nBRIEF|Large\n```" });
    assert.equal(saved.body.startLayout, written);
    assert.equal((await patch({ theme: "dark" })).body.startLayout, written);
    for (const startLayout of ["# Start", file("weather | medium"), tabbed("today"), 7, {}, undefined]) {
      const refused = await patch({ startLayout });
      assert.equal(refused.status, startLayout === undefined ? 200 : 400);
      assert.equal(db.user().settings.startLayout, written, "a refused file changes nothing");
    }
    assert.equal((await patch({ startLayout: null })).body.startLayout, null);
    // A way back to how it was before the assistant arranged it goes away with any change, or when it isn't wanted.
    for (const change of [{ startLayout: null }, { startUndo: null }]) {
      db.user().settings.startUndo = { layout: written };
      await patch({ theme: "light", startUndo: { layout: "mine" } });
      assert.deepEqual(db.user().settings.startUndo, { layout: written });
      await patch(change);
      assert.equal(db.user().settings.startUndo, null);
    }
  });

  it("counts what Today's Needs you section shows, and nothing when Today is off", async () => {
    const { todaySummary, emptyToday } = await import("../server/today/store.ts");
    const state = db.resetUser(db.LOCAL_USER);
    const today = state.today = emptyToday();
    const item = (id: string, change: Partial<TodayItem>): TodayItem => ({
      id, kind: "decision", title: id, detail: "", projectId: null, chatId: "c", sources: [], createdAt: 1, updatedAt: 1, read: true, status: "open", ...change,
    });
    today.items = [item("open", {}), item("done", { status: "done" }), item("later", { snoozedUntil: Date.now() + 60_000 }), item("brief", { kind: "brief" })];
    today.goals = [{ id: "g", objective: "Compare venues", projectId: null, steps: [], completedSteps: 0, status: "needs-input", createdAt: 1, updatedAt: 1, progress: "" }];
    assert.equal(todaySummary(state).needsYou, 0);
    today.settings.enabled = true;
    assert.equal(todaySummary(state).needsYou, 2);
  });

  it("counts jobs the way the Today page sorts them", async () => {
    const { computeJobInboxSummary, createJobDefinition, createJobOccurrence } = await import("../server/jobs/store.ts");
    const { classifyTodayInbox } = await import("../shared/today-inbox.ts");
    const states: JobState[] = ["queued", "running", "waiting-approval", "paused", "blocked", "failed", "uncertain", "completed"];
    for (const state of states) {
      const profile = db.resetUser(db.LOCAL_USER);
      const { jobId } = createJobDefinition(db.LOCAL_USER, { origin: "manual", projectId: null, title: "Weekly update", goal: "Draft it", trigger: { kind: "manual" } });
      createJobOccurrence(db.LOCAL_USER, jobId, "one")!.occurrence.state = state;
      const summary = computeJobInboxSummary(profile);
      const shown = classifyTodayInbox({ items: [], goals: [], jobs: { ...profile.jobs!, summary } });
      assert.equal(summary.needsYou, shown.needsYou.jobs.length, state);
    }
  });
});
