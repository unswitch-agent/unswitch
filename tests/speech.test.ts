import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DETAILS_NOTICE, SpeechSegmenter, spokenLine, splitSentences } from "../shared/voice-speech.ts";

describe("voice speech segmenter", () => {
  it("strips inline markdown and URLs for natural speech while keeping sentence endings", () => {
    assert.equal(spokenLine("Check **[the report](https://example.com)** & `metrics`."), "Check the report and metrics.");
    assert.equal(spokenLine("See https://example.com/path for details"), "See a link for details");
    assert.equal(spokenLine("Visit https://example.com."), "Visit a link.");
  });

  it("keeps abbreviations and numbered prefixes together when splitting sentences", () => {
    assert.deepEqual(splitSentences("Dr. Silva arrived at 10 a.m. on Tuesday. She brought the notes."), [
      "Dr. Silva arrived at 10 a.m. on Tuesday.",
      "She brought the notes.",
    ]);
  });

  it("streams completed sentences once and skips code blocks and tables with a closing notice", () => {
    const seg = new SpeechSegmenter();
    const first = seg.push("Here is the summary for today. Wait for ", false);
    assert.deepEqual(first, ["Here is the summary for today."]);

    const second = seg.push(
      "Here is the summary for today. Wait for the full report below.\n\n```ts\nconst x = 1;\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n",
      true,
    );
    assert.deepEqual(second, ["Wait for the full report below.", DETAILS_NOTICE]);

    // Pushing the completed text again emits nothing duplicate.
    assert.deepEqual(
      seg.push("Here is the summary for today. Wait for the full report below.\n\n```ts\nconst x = 1;\n```\n", true),
      [],
    );
  });

  it("stays prefix-monotonic across headings, single line breaks, bare URLs, inline code, and links", async () => {
    const { toSpokenSentences } = await import("../shared/voice-speech.ts");
    const samples = [
      "## Report for example.com\nHere is what I found:\nThe office opens at 9 AM today.\n\nVisit https://example.com. Next step is ready.",
      "First sentence is done. Use [Dr. Silva](https://example.com) and `v1.2. check` before continuing. All checks passed.",
      "- First verified item\n- Second verified item\n\nClosing sentence here.",
      "Check _this sentence. And this one._ Done.",
      "Check __bold summary. Across sentences.__ Next item.",
      "Check _foo_bar_ and _baz. qux._ Done.",
      "See <b>first. Second.</b> and <https://example.com/a. b> next.",
      "If x < 5. Next sentence is still emitted cleanly.",
    ];
    for (const full of samples) {
      const seg = new SpeechSegmenter();
      const emitted: string[] = [];
      for (let i = 1; i < full.length; i += 3) {
        emitted.push(...seg.push(full.slice(0, i), false));
      }
      emitted.push(...seg.push(full, true));
      const finalSpoken = toSpokenSentences(full, true).sentences;
      assert.deepEqual(emitted, finalSpoken);
    }
  });
});
