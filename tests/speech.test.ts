import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detailsNotice, SpeechSegmenter, spokenLine, splitSentences } from "../shared/voice-speech.ts";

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
    assert.deepEqual(second, ["Wait for the full report below.", detailsNotice()]);

    // Pushing the completed text again emits nothing duplicate.
    assert.deepEqual(
      seg.push("Here is the summary for today. Wait for the full report below.\n\n```ts\nconst x = 1;\n```\n", true),
      [],
    );
  });

  it("says every word of a long sentence, with or without spaces", async () => {
    const { toSpokenSentences } = await import("../shared/voice-speech.ts");
    const unbroken = Array.from({ length: 600 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
    const pieces = toSpokenSentences(unbroken, true).sentences;
    assert.equal(pieces.join(""), `${unbroken}.`);
    assert.ok(pieces.every(piece => piece.length <= 280));

    const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
    const spoken = toSpokenSentences(words, true).sentences;
    assert.equal(spoken.join(" "), `${words}.`);
    assert.ok(spoken.length > 1 && spoken.every(piece => piece.length <= 280));

    // A cut never lands inside a character, and a lone mark is never a sentence of its own.
    const emoji = "\u{1F600}".repeat(200);
    assert.ok(toSpokenSentences(`a${emoji}`, true).sentences.every(piece => !/\p{Surrogate}/u.test(piece)));
    assert.ok(toSpokenSentences("x".repeat(280), true).sentences.every(piece => /[\p{L}\p{N}]/u.test(piece)));
  });

  it("ends a sentence at a full-width mark, and never says one twice while text arrives", () => {
    const full = "\u4eca\u5929\u7684\u4f1a\u8bae\u5728\u4e0b\u5348\u4e09\u70b9\u5f00\u59cb\u8bf7\u51c6\u65f6\u3002\u201c\u6240\u6709\u6587\u4ef6\u90fd\u5df2\u7ecf\u51c6\u5907\u597d\u4e86\u5417\uff1f\u201d\u4ed6\u5728\u7535\u5b50\u90ae\u4ef6\u91cc\u8fd9\u6837\u95ee\u5927\u5bb6\u3002";
    const sentences = [full.slice(0, 16), full.slice(16, 30), full.slice(30)];
    assert.deepEqual(splitSentences(full), sentences);
    const expected = sentences.map(sentence => sentence.replace(/[\u201c\u201d]/g, '"'));
    const seg = new SpeechSegmenter();
    const emitted: string[] = [];
    for (let i = 1; i < full.length; i++) emitted.push(...seg.push(full.slice(0, i), false));
    assert.ok(emitted.length >= 1, "speech starts before the reply is complete");
    emitted.push(...seg.push(full, true));
    assert.deepEqual(emitted, expected);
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
