import { Download, Ellipsis, Power, Trash2, Upload, Wand } from "lucide-react";
import { useRef, useState } from "react";
import type { ShownSkill } from "@shared/saved-skills";
import { Button, Card, IconButton, Menu, MenuItem, Modal, SectionTitle, StatusPill } from "@/design/ui";
import { api } from "@/lib/api";
import { downloadBlob, safeFilename } from "@/lib/download";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { putSkill } from "./skills";

const open = (skill: ShownSkill) => useApp.getState().set({ skillReview: { skillId: skill.id } });

/** The skills the person made, above the ones that come with the app. */
export function YourSkills({ skills, searching }: { skills: ShownSkill[]; searching: boolean }) {
  const t = useT();
  const file = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState<ShownSkill>();
  const [busy, setBusy] = useState(false);

  const bringIn = async (picked: File | undefined) => {
    if (!picked) return;
    let holds: unknown;
    try { holds = JSON.parse(await picked.text()); }
    catch { return void useApp.getState().toast(t("skills.mine.noFile"), "bad"); }
    const added = await attempt(() => api.importSkill(holds));
    if (!added) return;
    putSkill(added.skill);
    open(added.skill);
  };
  const remove = async (skill: ShownSkill) => {
    setBusy(true);
    const gone = await attempt(() => api.deleteSkill(skill.id));
    setBusy(false);
    if (!gone) return;
    setRemoving(undefined);
    useApp.setState(({ savedSkills }) => ({ savedSkills: savedSkills.filter(({ id }) => id !== skill.id) }));
  };

  if (searching && !skills.length) return null;
  return (
    <section>
      <SectionTitle hint={t("skills.mine.hint")} action={<>
        <input ref={file} type="file" accept="application/json,.json" hidden onChange={event => { void bringIn(event.target.files?.[0]); event.target.value = ""; }} />
        <Button size="sm" variant="ghost" icon={<Upload className="size-3.5" aria-hidden />} onClick={() => file.current?.click()}>{t("common.import")}</Button>
      </>}>{t("skills.mine.title")}</SectionTitle>
      {skills.length ? (
        <Card className="divide-y divide-line">
          {skills.map(skill => <Row key={skill.id} skill={skill} onRemove={() => setRemoving(skill)} />)}
        </Card>
      ) : (
        <Card className="flex items-start gap-3 px-4 py-3.5 text-[0.875rem] sm:px-5">
          <Wand className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
          <p className="text-ink-2"><span className="font-medium text-ink">{t("skills.mine.none")}</span> {t("skills.mine.how")}</p>
        </Card>
      )}
      <Modal open={!!removing} onOpenChange={next => { if (!next && !busy) setRemoving(undefined); }} size="sm" title={t("skills.mine.deleteTitle")}
        description={t("skills.mine.deleteBody", { name: removing?.name ?? "" })}
        footer={<><Button variant="ghost" disabled={busy} onClick={() => setRemoving(undefined)}>{t("common.cancel")}</Button>
          <Button variant="danger" loading={busy} onClick={() => { if (removing) void remove(removing); }}>{t("common.delete")}</Button></>} />
    </section>
  );
}

function Row({ skill, onRemove }: { skill: ShownSkill; onRemove: () => void }) {
  const t = useT();
  const on = skill.state === "on", waits = skill.state === "review";
  const change = () => void attempt(() => api.switchSkill(skill.id, !on)).then(done => { if (done) putSkill(done.skill); });
  const save = () => void attempt(() => api.exportSkill(skill.id)).then(made => {
    if (made) downloadBlob(new Blob([JSON.stringify(made, null, 2)], { type: "application/json" }), `${safeFilename(skill.name, "skill")}.json`);
  });
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5 sm:flex-nowrap sm:px-5">
      <div className="min-w-0 flex-1 basis-40">
        <h3 className="row-title"><button type="button" onClick={() => open(skill)} className="rounded-md text-left underline-offset-4 [overflow-wrap:anywhere] hover:text-accent hover:underline">{skill.name}</button></h3>
        <p className="mt-1 line-clamp-2 text-[0.875rem] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{skill.text}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {waits ? <StatusPill tone="warn">{t("skills.mine.waits")}</StatusPill> : !on && <StatusPill>{t("common.off")}</StatusPill>}
        <Button size="sm" variant={waits ? "primary" : "ghost"} aria-label={t(waits ? "skills.mine.reviewNamed" : "skills.mine.editNamed", { name: skill.name })} onClick={() => open(skill)}>
          {t(waits ? "skills.mine.review" : "common.edit")}
        </Button>
        <Menu align="end" trigger={<IconButton label={t("skills.moreOptions", { name: skill.name })} tip={false} size="sm"><Ellipsis className="size-4" /></IconButton>}>
          {/* Turning one on is a decision, so voice can't press it. */}
          {!waits && <div data-hands={on ? undefined : ""}><MenuItem icon={<Power className="size-4" />} onSelect={change}>{t(on ? "skills.mine.turnOff" : "common.turnOn")}</MenuItem></div>}
          <MenuItem icon={<Download className="size-4" />} onSelect={save}>{t("common.export")}</MenuItem>
          <MenuItem danger icon={<Trash2 className="size-4" />} onSelect={onRemove}>{t("common.delete")}</MenuItem>
        </Menu>
      </div>
    </div>
  );
}
