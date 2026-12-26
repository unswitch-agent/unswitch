import { isBrowserOpenPermission } from "../../../shared/browser-navigation.ts";
import { isOnlineOcr } from "../../../shared/consent-registry.ts";
import { sensitiveEffectLabel } from "../../../shared/sensitive-changes.ts";
import type { ApprovalPart, ChatMessage } from "../../../shared/types.ts";
import type { MessageKey } from "../../locales/en.ts";

export type VoiceDecision = "approve" | "deny";

export function pendingReview(messages: ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const approval = message.parts?.find((part): part is ApprovalPart => part.type === "approval" && part.status === "pending");
    if (approval) return { message, approval };
  }
}

export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export interface ApprovalSpec {
  questionKey: MessageKey;
  /** Single-word action verb accepted in voice mode (and reused as the primary chat action label when single-word). */
  voiceActionKey: MessageKey;
  /** Primary approve button label for text chat cards. */
  chatYesKey: MessageKey;
}

export function isBrowserModelSwitch(part: ApprovalPart) {
  return part.app === "model-provider" && part.kind === "send" && part.oneTimeReason === "browser-model-switch";
}

/** Single shared classification table driving both text chat buttons (`approvalCopy.ts`) and voice prompts/recognition. */
export function approvalSpec(part: ApprovalPart): ApprovalSpec {
  if (part.reason === "desktop-receiver") {
    return { questionKey: "fastforward.chooseChat", voiceActionKey: "common.yes", chatYesKey: "common.yes" };
  }
  if (part.reason === "desktop-inference") {
    return {
      questionKey: part.previews?.length ? "voice.approval.desktopInferenceHybrid" : "voice.approval.desktopInference",
      voiceActionKey: "parts.approval.sendYes",
      chatYesKey: "parts.approval.sendYes",
    };
  }
  if (part.app === "browser") {
    return part.remember?.kind === "browser-site" && isBrowserOpenPermission(part.remember.site.permission)
      ? { questionKey: "voice.approval.open", voiceActionKey: "voice.approval.openWord", chatYesKey: "web.approve.fetch" }
      : { questionKey: "voice.approval.browser", voiceActionKey: "voice.approval.approve", chatYesKey: "voice.approval.approve" };
  }
  if (part.app === "today" && part.kind === "write") {
    return { questionKey: "voice.approval.goal", voiceActionKey: "voice.approval.approve", chatYesKey: "voice.approval.approve" };
  }
  if (part.app === "schedules" && part.kind === "write") {
    return { questionKey: "voice.approval.createSchedule", voiceActionKey: "common.create", chatYesKey: "common.create" };
  }
  if (part.app === "schedules" && part.kind === "delete") {
    return { questionKey: "voice.approval.deleteSchedule", voiceActionKey: "common.delete", chatYesKey: "common.delete" };
  }
  if (part.reason === "read-disclosure") {
    return {
      questionKey: part.actionCount && part.actionCount > 1 ? "voice.approval.lookupBatch" : "voice.approval.readDisclosure",
      voiceActionKey: "connections.readPolicy.allow",
      chatYesKey: "parts.approval.allowLookup",
    };
  }
  if (part.reason === "unverified-tool") {
    return { questionKey: "voice.approval.custom", voiceActionKey: "connections.readPolicy.allow", chatYesKey: "parts.approval.allowCall" };
  }
  if (part.actionCount && part.actionCount > 1) {
    return { questionKey: "voice.approval.batch", voiceActionKey: "voice.approval.approve", chatYesKey: "voice.approval.approve" };
  }
  const web = part.remember?.kind === "web-scope" ? part.remember.primary : part.webPermission;
  const target = part.remember?.kind === "disclosure-trust" ? part.remember.target : part.disclosureTrustTarget;
  if (web || target?.kind === "web") {
    const search = web
      ? web.kind === "query" || web.kind === "searches"
      : target?.kind === "web" && target.connector === "web_search";
    return search
      ? { questionKey: "voice.approval.search", voiceActionKey: "voice.approval.searchWord", chatYesKey: "web.approve.search" }
      : { questionKey: "voice.approval.open", voiceActionKey: "voice.approval.openWord", chatYesKey: "web.approve.fetch" };
  }
  switch (part.kind) {
    case "read":
      if (part.remember?.kind === "attachment-storage") {
        return {
          questionKey: "voice.approval.download",
          voiceActionKey: "connections.readPolicy.allow",
          chatYesKey: "parts.approval.download",
        };
      }
      return {
        questionKey: part.temporaryStorage
          ? part.readDuration === "chat" ? "voice.approval.filesChat" : "voice.approval.filesOnce"
          : part.readDuration === "chat" ? "voice.approval.readChat" : "voice.approval.readOnce",
        voiceActionKey: "connections.readPolicy.allow",
        chatYesKey: part.readDuration === "chat" ? "parts.approval.readChat" : "parts.approval.readOnce",
      };
    case "invite":
      return { questionKey: "voice.approval.invite", voiceActionKey: "parts.approval.sendYes", chatYesKey: "parts.approval.sendYes" };
    case "send":
      if (isBrowserModelSwitch(part)) {
        return { questionKey: "voice.approval.browserModelSwitch", voiceActionKey: "voice.approval.switchWord", chatYesKey: "browser.modelSwitch.switch" };
      }
      if (isOnlineOcr(part)) {
        return { questionKey: "voice.approval.onlineOcr", voiceActionKey: "parts.approval.sendYes", chatYesKey: "parts.approval.sendYes" };
      }
      return { questionKey: part.app === "model-provider" ? "voice.approval.modelContext" : "voice.approval.send",
        voiceActionKey: "parts.approval.sendYes", chatYesKey: "parts.approval.sendYes" };
    case "share":
      return { questionKey: "voice.approval.share", voiceActionKey: "parts.approval.shareYes", chatYesKey: "parts.approval.shareYes" };
    case "delete":
      return {
        questionKey: "voice.approval.delete",
        voiceActionKey: part.app === "memory" ? "voice.approval.forgetWord" : "common.delete",
        chatYesKey: part.app === "memory" ? "parts.approval.forgetYes" : "common.delete",
      };
    case "write":
      return part.app === "memory"
        ? { questionKey: "voice.approval.write", voiceActionKey: "voice.approval.rememberWord", chatYesKey: "parts.approval.rememberYes" }
        : part.app === "local-files" || part.app === "notes"
          ? { questionKey: "voice.approval.write", voiceActionKey: "parts.approval.saveYes", chatYesKey: "parts.approval.saveYes" }
          : { questionKey: "voice.approval.write", voiceActionKey: "voice.approval.approve", chatYesKey: "voice.approval.approve" };
    default: {
      const _exhaustive: never = part.kind;
      return _exhaustive;
    }
  }
}

/** Speech, buttons and recognition share one vocabulary. Only trusted action metadata selects the prompt. */
export function approvalPrompt(part: ApprovalPart, t: Translate, locale = "en") {
  const { questionKey, voiceActionKey } = approvalSpec(part);
  const approve = t("common.yes");
  const deny = t("common.no");
  const scopes = part.actionScopes ?? part.sensitiveScopes ?? [];
  // Never speak arbitrary account labels or the card payload.
  let question = isBrowserModelSwitch(part)
    ? t(questionKey, { provider: part.account === "Google" || part.account === "OpenRouter" ? part.account : t("voice.approval.providerShown") })
    : t(questionKey, { count: part.actionCount ?? 1 });
  if (scopes.length) {
    const effects = [...new Set(scopes.map(scope => sensitiveEffectLabel(scope.effect, locale)))];
    // Never read opaque/model-supplied `scope.target` IDs aloud (`F261`); only trusted `spokenTarget` may be spoken.
    const spokenTargets = [...new Set(scopes.map(s => s.spokenTarget).filter((v): v is string => typeof v === "string" && v.length > 0))];
    const target = spokenTargets.length === 1 ? spokenTargets[0] : undefined;
    // Long paths, URLs and untrusted prose stay on the scrollable card.
    const label = target && /^[\p{L}\p{N} _.-]{1,56}$/u.test(target) ? target : undefined;
    const effect = new Intl.ListFormat(locale).format(effects);
    const action = label ? t("voice.approval.atTarget", { effect, label }) : t("voice.approval.atShownTarget", { effect });
    question = part.actionCount && part.actionCount > 1
      ? t("voice.approval.sensitiveBatch", { count: part.actionCount, action: action[0].toLocaleLowerCase(locale) + action.slice(1) })
      : action + "?";
  }
  return spoken(question, t(voiceActionKey), approve, deny, t);
}

export function spoken(question: string, action: string, approve: string, deny: string, t: Translate) {
  const commands = t("voice.approval.commands", { approve, deny });
  return { question, commands, speech: question + " " + commands, approve, deny, action };
}

export function spokenDecision(text: string, prompt: ReturnType<typeof approvalPrompt>): VoiceDecision | undefined {
  // ASR adds capitalization and terminal punctuation. Keep questions, negations and extra words ambiguous.
  const word = text.trim().normalize("NFC").toLowerCase().replace(/[.!]+$/, "");
  if (!/^\p{L}+$/u.test(word)) return;
  if (word === prompt.approve.toLowerCase() || word === prompt.action.toLowerCase()) return "approve";
  if (word === prompt.deny.toLowerCase()) return "deny";
}
