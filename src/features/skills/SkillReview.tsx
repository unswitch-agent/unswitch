// The one screen where a skill comes into use. The person reads its text here, changes what they like and approves it with a
// press: voice can open this window and fill it in, but it can't approve what someone may not have read.
import { KeyRound, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useState } from "react";
import { MAX_SKILL_NAME, MAX_SKILL_TEXT, sameSkillName, type ShownSkill, type SkillDraft, type SkillProblem } from "@shared/saved-skills";
import { Button, Field, FoldOut, Modal, Notice, TextArea, TextInput } from "@/design/ui";
import { api, ApiError } from "@/lib/api";
import { shortDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { putSkill } from "./skills";
import { useEarlierSkills, useSkillDraft } from "./useSkillReview";

const PROBLEMS = { long: "skills.mine.long", secret: "skills.mine.secret", hidden: "skills.mine.hidden", approvals: "skills.mine.approvals" } as const;
const WHY = { "no-model": "skills.mine.noModel", privacy: "skills.mine.private", failed: "skills.mine.failed" } as const;
/** On a small screen it would be further down, and Approve would be off for no visible reason. */
const inView = (notice: HTMLElement | null) => notice?.scrollIntoView({ block: "nearest" });
const said = (reason: unknown, otherwise: string) => reason instanceof Error ? reason.message : otherwise;

export function SkillReview() {
  const review = useApp(s => s.skillReview);
  const skill = useApp(s => review && "skillId" in review ? s.savedSkills.find(({ id }) => id === review.skillId) : undefined);
  const close = () => useApp.getState().set({ skillReview: null });
  if (!review) return null;
  if ("chatId" in review) return <Review key={review.chatId} chatId={review.chatId} onClose={close} />;
  return skill ? <Review key={skill.id} skill={skill} onClose={close} /> : null;
}

/** Shows a skill there is, or writes the first text of a new one from what was said in a chat. */
function Review({ skill, chatId, onClose }: { skill?: ShownSkill; chatId?: string; onClose: () => void }) {
  const t = useT();
  const [name, setName] = useState(skill?.name ?? "");
  const [text, setText] = useState(skill?.text ?? "");
  // Someone who has this window open for a while approves the version they saw, and not one that arrived meanwhile.
  const [version] = useState(skill?.version);
  const [problem, setProblem] = useState<SkillProblem>();
  const [replaceId, setReplaceId] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const show = useCallback((made: SkillDraft) => { setName(made.name); setText(made.text); setProblem(made.problem); }, []);
  const { draft, failure, again } = useSkillDraft(chatId, show);
  const failed = failure && said(failure.reason, t("common.actionFailed"));

  const other = useApp(s => s.savedSkills.find(item => item.id !== skill?.id && sameSkillName(item.name, name)));
  const replaced = other && other.id === replaceId ? other : undefined;
  const writing = !!chatId && !draft, tooLong = text.length > MAX_SKILL_TEXT;
  const shown = tooLong ? "long" : problem && problem.code in PROBLEMS ? problem.code as keyof typeof PROBLEMS : undefined;
  const ready = !writing && !!name.trim() && !!text.trim() && !shown && (!other || !!replaced);
  const isNew = !skill || skill.state === "review";
  const lead = writing ? "skills.mine.nothingSaved" : draft ? draft.generated ? "skills.mine.lead" : WHY[draft.reason ?? "failed"]
    : isNew ? "skills.mine.leadReview" : "skills.mine.leadEdit";

  const change = (next: string) => { setText(next); setProblem(undefined); setError(undefined); };
  const approve = async () => {
    setBusy(true);
    setError(undefined);
    const target = skill ? { id: skill.id, version: version ?? skill.version } : replaced ? { id: replaced.id, version: replaced.version } : {};
    try {
      const { skill: saved } = await api.saveSkill({ name, text, ...target, ...(chatId ? { chatId } : {}) });
      putSkill(saved);
      useApp.getState().toast(t(isNew ? "skills.mine.ready" : "skills.mine.saved", { name: saved.name }), "ok");
      onClose();
    } catch (reason) {
      const found = reason instanceof ApiError ? reason.data?.problem as SkillProblem | undefined : undefined;
      if (found && found.code in PROBLEMS) setProblem(found);
      else setError(said(reason, t("common.actionFailed")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t(skill ? "skills.mine.edit" : "skills.mine.save")} description={t(lead)}
      footer={<>
        {(failed || draft?.reason === "failed") && <Button className="mr-auto" variant="ghost" icon={<RefreshCw className="size-4" aria-hidden />} disabled={busy} onClick={again}>{t("common.tryAgain")}</Button>}
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" data-hands="" loading={busy} disabled={!ready} onClick={() => void approve()}>{t(isNew ? "skills.mine.approve" : "common.save")}</Button>
      </>}>
      {failed ? <Notice tone="bad" icon={<TriangleAlert className="size-4" aria-hidden />}>{failed}</Notice> : writing ? (
        <div role="status" className="space-y-4">
          <p className="text-sm text-ink-2">{t("skills.mine.writing")}</p>
          <div className="animate-pulse space-y-4" aria-hidden>
            <div className="h-11 rounded-md bg-sunken" />
            <div className="h-48 rounded-md bg-sunken" />
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <Field label={t("common.name")} htmlFor="skill-name" error={!name.trim() ? t("skills.mine.needsName") : undefined}>
            <TextInput id="skill-name" value={name} maxLength={MAX_SKILL_NAME} autoComplete="off" aria-describedby="skill-name-desc" aria-invalid={!name.trim() || undefined}
              onChange={event => { setName(event.target.value); setError(undefined); }} />
          </Field>
          {other && <Notice action={!replaced && !skill && <Button size="sm" onClick={() => setReplaceId(other.id)}>{t("skills.mine.replace")}</Button>}>
            {t(replaced ? "skills.mine.replaces" : "skills.mine.taken")}
          </Notice>}
          <Field label={t("skills.mine.what")} htmlFor="skill-text" hint={t("skills.mine.asks")} error={!text.trim() ? t("skills.mine.needsText") : undefined}>
            <TextArea id="skill-text" value={text} rows={8} className="min-h-40" aria-describedby="skill-text-desc" aria-invalid={!text.trim() || !!shown || undefined}
              onChange={event => change(event.target.value)} />
          </Field>
          {shown && <div ref={inView}><Notice tone="warn" icon={shown === "secret" ? <KeyRound className="size-4" aria-hidden /> : <TriangleAlert className="size-4" aria-hidden />}
            action={!tooLong && problem?.without && <Button size="sm" onClick={() => change(problem.without ?? "")}>{t("skills.mine.removeIt")}</Button>}>
            <span role="alert">{t(PROBLEMS[shown], { count: MAX_SKILL_TEXT })}</span>
          </Notice></div>}
          {error && <div ref={inView}><Notice tone="bad" icon={<TriangleAlert className="size-4" aria-hidden />}>{error}</Notice></div>}
          {skill?.changed && <Earlier id={skill.id} onUse={item => { setName(item.name); change(item.text); }} />}
        </div>
      )}
    </Modal>
  );
}

function Earlier({ id, onUse }: { id: string; onUse: (item: { name: string; text: string }) => void }) {
  const t = useT();
  const locale = useLocale();
  const items = useEarlierSkills(id);
  if (!items.length) return null;
  return (
    <FoldOut open={false} title={t("skills.mine.earlier")}>
      <ul className="mt-2 space-y-3">
        {items.map(item => (
          <li key={item.version} className="flex items-start gap-3">
            <div className="min-w-0 flex-1 text-[0.875rem]">
              <p className="text-ink-3">{shortDate(item.savedAt, locale)}</p>
              <p className="line-clamp-3 whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{item.text}</p>
            </div>
            <Button size="sm" onClick={() => onUse(item)}>{t("skills.mine.useThis")}</Button>
          </li>
        ))}
      </ul>
    </FoldOut>
  );
}
