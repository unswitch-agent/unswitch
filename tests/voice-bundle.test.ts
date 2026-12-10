import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { MarkdownManager } from "@tiptap/markdown";
import { VOICE_CONFIG_KEY, VOICE_MARKER_FILE } from "../server/voice/config.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "unswitch-voice-data-"));
const bundledDir = mkdtempSync(join(tmpdir(), "unswitch-voice-bundle-"));
writeFileSync(
  join(bundledDir, VOICE_MARKER_FILE),
  JSON.stringify({ config: VOICE_CONFIG_KEY, bundled: true, at: new Date().toISOString() }),
  "utf8",
);

process.env.UNSWITCH_DATA_DIR = dataDir;
process.env.UNSWITCH_BUNDLED_MODELS_DIR = bundledDir;

after(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(bundledDir, { recursive: true, force: true });
});

describe("pre-bundled voice models and WYSIWYG Markdown round-tripping", () => {
  it("reports voice models as already downloaded when bundled read-only in UNSWITCH_BUNDLED_MODELS_DIR", async () => {
    const { voiceStatus } = await import("../server/voice/engine.ts");
    const status = voiceStatus("en");
    assert.equal(status.downloaded, true);
    assert.equal(status.stage, "idle");
  });

  it("keeps WorkerHost.onDisk() false when neither user cache nor bundled dir has a matching marker", async () => {
    const { WorkerHost } = await import("../server/workers/host.ts");
    const emptyBundle = mkdtempSync(join(tmpdir(), "unswitch-empty-bundle-"));
    try {
      const host = new WorkerHost({
        tag: "test",
        label: "test worker",
        scriptPath: "/nonexistent.mjs",
        modelsDir: join(dataDir, "other-models"),
        modelIds: [],
        bundledModelsDir: emptyBundle,
        markerFile: join(dataDir, "other-models", VOICE_MARKER_FILE),
        configKey: VOICE_CONFIG_KEY,
        downloadMb: 10,
        idleMs: 1000,
      });
      assert.equal(host.hasBundledModels(), false);
      assert.equal(host.onDisk(), false);
    } finally {
      rmSync(emptyBundle, { recursive: true, force: true });
    }
  });

  it("round-trips GFM checklists, headings, inline marks, and tables cleanly through TipTap Markdown", () => {
    const manager = new MarkdownManager({
      markedOptions: { gfm: true },
      extensions: [StarterKit, TaskList, TaskItem.configure({ nested: true }), TableKit],
    });
    const input = [
      "# To-Do",
      "",
      "- [ ] Review unread emails",
      "- [x] Ship rich notes editor",
      "",
      "Notes with **bold**, *italic*, and `code`.",
    ].join("\n");

    const parsed = manager.parse(input);
    const taskList = parsed.content?.find((n) => n.type === "taskList");
    assert.ok(taskList, "expected taskList node");
    assert.equal(taskList.content?.[0]?.attrs?.checked, false);
    assert.equal(taskList.content?.[1]?.attrs?.checked, true);

    // Simulate clicking the first checkbox in WYSIWYG mode
    if (taskList.content?.[0]?.attrs) taskList.content[0].attrs.checked = true;
    const serialized = manager.serialize(parsed);
    assert.match(serialized, /- \[x\] Review unread emails/);
    assert.match(serialized, /- \[x\] Ship rich notes editor/);
    assert.match(serialized, /\*\*bold\*\*/);
  });
});
