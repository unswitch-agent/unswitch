// What this window asks before it does something in an account by voice: all of it on screen, and one word or a button to answer.
import type { ReactNode } from "react";
import { AppIcon } from "@/design/icons";
import { Button } from "@/design/ui";
import { acceptDecisionClick } from "@/lib/decisionGuard";
import type { ScreenQuestion } from "@/lib/screenParts";
import type { questionPrompt } from "./questionPrompt";
import type { VoiceDecision } from "./voiceApproval";

export function VoiceQuestion({ question: { id, app, account, title, fields, body }, prompt, status, onDecide }: {
  question: ScreenQuestion;
  prompt: ReturnType<typeof questionPrompt>;
  status: ReactNode;
  onDecide: (choice: VoiceDecision) => void;
}) {
  return <section aria-label={prompt.question} className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col px-4 sm:px-6">
    <div role="region" aria-label={title} tabIndex={0} className="min-h-16 flex-1 overflow-y-auto overscroll-contain rounded-2xl border border-line bg-bg p-4 text-sm [overflow-wrap:anywhere] sm:p-5">
      <div className="flex items-start gap-3">
        <AppIcon app={app} size="sm" />
        <div className="min-w-0">
          {account && <p className="text-xs font-medium text-ink-2">{account}</p>}
          <h3 className="font-display text-xl text-ink">{title}</h3>
        </div>
      </div>
      {fields.length > 0 && <dl className="mt-3 grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)] sm:gap-y-1.5">
        {fields.map(({ label, value }, index) => <div key={`${index}:${label}`} className="contents">
          <dt className="text-ink-3">{label}</dt>
          <dd className="mb-1.5 whitespace-pre-wrap text-ink sm:mb-0">{value}</dd>
        </div>)}
      </dl>}
      {body && <p className="mt-3 border-t border-line pt-3 leading-relaxed whitespace-pre-wrap text-ink">{body}</p>}
    </div>
    <div className="shrink-0 pt-2.5 text-center">
      <p className="text-sm font-medium text-ink">{prompt.question}</p>
      <div role="status" className="mb-2 text-sm text-ink-2">{status}</div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button onClick={event => acceptDecisionClick(event.currentTarget, id) && onDecide("deny")}>{prompt.deny}</Button>
        <Button variant="primary" onClick={event => acceptDecisionClick(event.currentTarget, id) && onDecide("approve")}>{prompt.approve}</Button>
      </div>
    </div>
  </section>;
}
