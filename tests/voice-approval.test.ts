import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalPart, ArtifactKind, ChatMessage } from "../shared/types.ts";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { translate as translateUI, uiCatalog } from "../src/locales/index.ts";
import { approvalPrompt, pendingReview, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { voiceReplyDetails } from "../src/features/voice/voiceReply.ts";
import { en } from "../src/locales/en.ts";

const card = (id: string, status: ApprovalPart["status"]): ApprovalPart =>
  ({ type: "approval", id, status, kind: "read", title: id, app: "notes", fields: [] });

const questions = {
  send: "voice.approval.send", share: "voice.approval.share", invite: "voice.approval.invite",
  write: "voice.approval.write", delete: "voice.approval.delete", read: "voice.approval.readOnce",
} satisfies Record<ApprovalPart["kind"], keyof typeof en>;

const cases: [Partial<ApprovalPart>, keyof typeof en][] = [
  ...Object.entries(questions).map(([kind, key]): [Partial<ApprovalPart>, keyof typeof en] => [{ kind: kind as ApprovalPart["kind"] }, key]),
  [{ kind: "read", reason: "read-disclosure" }, "voice.approval.readDisclosure"],
  [{ kind: "read", readDuration: "chat", temporaryStorage: true }, "voice.approval.filesChat"],
  [{ kind: "read", readDuration: "once", temporaryStorage: true }, "voice.approval.filesOnce"],
  [{ kind: "read", readDuration: "chat" }, "voice.approval.readChat"],
  [{ kind: "read", reason: "read-disclosure", actionCount: 3 }, "voice.approval.lookupBatch"],
  [{ app: "schedules", kind: "write" }, "voice.approval.createSchedule"],
  [{ app: "today", kind: "write" }, "voice.approval.goal"],
  [{ app: "schedules", kind: "delete" }, "voice.approval.deleteSchedule"],
  [{ app: "uber", kind: "write" }, "voice.approval.uberBook"],
  [{ app: "uber", kind: "delete" }, "voice.approval.uberCancel"],
  [{ kind: "send", reason: "unverified-tool" }, "voice.approval.custom"],
  [{ app: "model-provider", kind: "send", oneTimeReason: "online-ocr" }, "voice.approval.onlineOcr"],
  [{ kind: "send", actionCount: 3 }, "voice.approval.batch"],
  [{ webPermission: { kind: "query", value: "private" } }, "voice.approval.search"],
  [{ webPermission: { kind: "searches" } }, "voice.approval.search"],
  [{ webPermission: { kind: "domain", value: "https://example.org" } }, "voice.approval.open"],
  [{ webPermission: { kind: "page", value: "private" } }, "voice.approval.open"],
];

const languageCases: Record<string, { yes: string; no: string; commands: string; send: string }> = {
  en: { yes: "Yes", no: "No", commands: "Say “Yes” or “No”.", send: "Send." },
  "pt-BR": { yes: "Sim", no: "Não", commands: "Diga “Sim” ou “Não”.", send: "Enviar." },
};

for (const { code: locale } of SUPPORTED_LOCALES) {
  const strings = uiCatalog(locale);
  const translate = (key: keyof typeof en, vars?: Record<string, string | number>) => translateUI(locale, key, vars);
  const { yes, no, commands, send } = languageCases[locale] ?? {
    yes: strings["common.yes"], no: strings["common.no"],
    commands: translate("voice.approval.commands", { approve: strings["common.yes"], deny: strings["common.no"] }),
    send: strings["parts.approval.sendYes"],
  };
  test(`every ${locale} approval offers and accepts the same two single-word choices`, () => {
    for (const [variant, expectedQuestion] of cases) {
      const part = { ...card("review", "pending"), ...variant, title: "private title", account: "private account",
        fields: [{ label: "private label", value: "private value" }], body: "private body", details: "private ".repeat(2000), partial: true };
      const prompt = approvalPrompt(part, translate, locale);
      assert.equal(prompt.question, translate(expectedQuestion, { count: variant.actionCount ?? 1 }));
      assert.deepEqual([prompt.approve, prompt.deny], [yes, no]);
      assert.equal(prompt.commands, commands);
      assert.equal(prompt.speech, prompt.question + " " + prompt.commands);
      assert.ok(prompt.speech.length < 110);
      assert.doesNotMatch(prompt.speech, /private|[{}]/);
      for (const [word, decision] of [[yes, "approve"], [no, "deny"], [prompt.action, "approve"]]) {
        assert.match(word, /^\p{L}+$/u);
        assert.equal(spokenDecision(" " + word.normalize("NFD").toUpperCase() + "! ", prompt), decision);
      }
      // Unoffered "Cancel" / "Cancelar" must not be accepted as a spoken decision (`F325`).
      assert.equal(spokenDecision(strings["common.cancel"], prompt), undefined);
      // Memory cards accept single-word "Remember"/"Forget" ("Lembrar"/"Esquecer") in voice mode (`F324`).
      const memWrite = approvalPrompt({ ...card("mem-w", "pending"), app: "memory", kind: "write" }, translate, locale);
      const memDel = approvalPrompt({ ...card("mem-d", "pending"), app: "memory", kind: "delete" }, translate, locale);
      assert.equal(memWrite.action, strings["voice.approval.rememberWord"]);
      assert.equal(memDel.action, strings["voice.approval.forgetWord"]);
      assert.equal(spokenDecision(memWrite.action, memWrite), "approve");
      assert.equal(spokenDecision(memDel.action, memDel), "approve");
      // Raw model-supplied SensitiveScope.target without trusted spokenTarget is never read aloud (`F261`).
      const untrustedTarget = approvalPrompt(
        { ...card("sens", "pending"), app: "google-calendar", kind: "share", sensitiveScopes: [{ effect: "calendarPublish", target: "secret-model-id" }] },
        translate,
        locale,
      );
      assert.doesNotMatch(untrustedTarget.speech, /secret-model-id/);
      const sendMailScope = approvalPrompt(
        { ...card("send-mail", "pending"), app: "gmail", kind: "send", sensitiveScopes: [{ effect: "sendMail", target: "secret-recipient@example.test" }] },
        translate,
        locale,
      );
      assert.doesNotMatch(sendMailScope.speech, /secret-recipient@example\.test/);
      assert.ok(sendMailScope.speech.length < 110, sendMailScope.speech);
      assert.equal(spokenDecision(yes, sendMailScope), "approve");
      assert.equal(spokenDecision(no, sendMailScope), "deny");
      assert.equal(spokenDecision(send, sendMailScope), "approve");
      for (const ambiguous of ["", yes + "?", yes + " " + no, "do not " + prompt.action, "não " + prompt.action,
        "please " + yes, "say " + yes, "yesterday", "[noise] " + yes, prompt.speech]) {
        assert.equal(spokenDecision(ambiguous, prompt), undefined, ambiguous);
      }
      if (variant.kind === "send" && !variant.reason && !variant.actionCount) {
        assert.equal(spokenDecision(send, prompt), "approve");
      }
      if (variant.kind === "delete") assert.equal(spokenDecision("send", prompt), undefined);
      if (variant.readDuration === "chat") {
        const once = variant.temporaryStorage ? "voice.approval.filesOnce" : "voice.approval.readOnce";
        assert.notEqual(prompt.question, translate(once), "A chat-wide request must be distinct from one-time access");
        if (locale === "en" || locale === "pt-BR") assert.match(prompt.question, /chat|conversa/);
      }
      if (variant.actionCount) assert.match(prompt.question, /3/);
    }
  });
}

test("voice reviews select a pending assistant card in the active conversation", () => {
  const messages: ChatMessage[] = [
    { chatId: "a", id: "first", role: "assistant", createdAt: 0, parts: [card("old", "expired"), card("review", "pending")] },
    { chatId: "a", id: "second", role: "assistant", createdAt: 1, parts: [card("answered", "approved")] },
    { chatId: "a", id: "third", role: "user", createdAt: 2, parts: [card("user", "pending")] },
  ];
  assert.equal(pendingReview(messages)?.approval.id, "review");
  assert.equal(pendingReview(messages.slice(1)), undefined);
  assert.equal(pendingReview([]), undefined);
});

test("voiceReplyDetails omits Full reply for short spoken answers and keeps it for richer content", () => {
  const hasVoice = (kind: ArtifactKind) => kind === "visual";
  const msg = (parts: NonNullable<ChatMessage["parts"]>, extra: Partial<ChatMessage> = {}): ChatMessage => ({
    chatId: "v",
    id: "m1",
    role: "assistant",
    createdAt: 0,
    status: "done",
    parts,
    ...extra,
  });

  assert.deepEqual(voiceReplyDetails(undefined, false, hasVoice), { show: false, autoOpen: false });

  // Ordinary short spoken greeting / reply (plus completed step/approval/connect/visual stage) -> omit Full reply.
  assert.deepEqual(
    voiceReplyDetails(
      msg([{ type: "text", id: "t1", text: "Yes, I can hear you loud and clear, Mat. What can I help you with today?" }]),
      false,
      hasVoice,
    ),
    { show: false, autoOpen: false },
  );
  assert.deepEqual(
    voiceReplyDetails(
      msg([
        { type: "activity", id: "a1", tool: "calendar_list", label: "Checked calendar", status: "done" },
        { type: "approval", id: "ap1", status: "approved", kind: "read", title: "Read", app: "google-calendar", fields: [] },
        { type: "connect", id: "c1", app: "gmail", reason: "Connect", status: "connected" },
        { type: "artifact", id: "vis1", artifactId: "vis-art", kind: "visual", title: "Chart", subtitle: "Weekly" },
        { type: "memory", id: "m-rem", memoryId: "mem0", text: "Old", scope: "personal", status: "removed" },
        { type: "text", id: "t2", text: "Here is your weekly breakdown chart." },
      ]),
      false,
      hasVoice,
    ),
    { show: false, autoOpen: false },
  );

  // Error, non-visual artifact, link card, and skipped Markdown auto-open Full reply.
  assert.deepEqual(voiceReplyDetails(msg([], { status: "error" }), false, hasVoice), { show: true, autoOpen: true });
  assert.deepEqual(
    voiceReplyDetails(msg([], { error: { title: "Failed", detail: "Try again" } }), false, hasVoice),
    { show: true, autoOpen: true },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "artifact", id: "aud1", artifactId: "pod1", kind: "audio", title: "Podcast", subtitle: "5m" }]), false, hasVoice),
    { show: true, autoOpen: true },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "artifact", id: "doc1", artifactId: "f1", kind: "file", title: "Report.pdf", subtitle: "PDF" }]), false, hasVoice),
    { show: true, autoOpen: true },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "link", id: "l1", title: "Docs", url: "https://example.com" }]), false, hasVoice),
    { show: true, autoOpen: true },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "text", id: "t3", text: "| A | B |\n| - | - |\n| 1 | 2 |" }]), false, hasVoice),
    { show: true, autoOpen: true },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "text", id: "t4", text: "Done." }]), true, hasVoice),
    { show: true, autoOpen: true },
  );

  // Memory undo chip, inline URL, and long multi-paragraph replies remain available collapsed.
  assert.deepEqual(
    voiceReplyDetails(
      msg([
        { type: "memory", id: "m-save", memoryId: "mem1", text: "Likes black coffee", scope: "personal", status: "saved" },
        { type: "text", id: "t5", text: "Got it, I will remember that." },
      ]),
      false,
      hasVoice,
    ),
    { show: true, autoOpen: false },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "text", id: "t6", text: "See [the docs](https://example.com/guide) for details." }]), false, hasVoice),
    { show: true, autoOpen: false },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "text", id: "t7", text: "a ".repeat(220) }]), false, hasVoice),
    { show: true, autoOpen: false },
  );
  assert.deepEqual(
    voiceReplyDetails(msg([{ type: "text", id: "t8", text: "One.\n\nTwo.\n\nThree." }]), false, hasVoice),
    { show: true, autoOpen: false },
  );
});
