import "./tiles.css";
import { TILE_CATALOG, type TileSize } from "@unswitch/cards/tiles";
import { useId, useState } from "react";
import { answerTile, fileTile, readableMarkdown } from "@shared/cards";
import { MAX_TILE_INSTRUCTIONS, MAX_TILE_TITLE } from "@shared/tiles";
import type { ChatMessage } from "@shared/types";
import { Button, Choices, Field, Modal, TextArea, TextInput } from "@/design/ui";
import { mainChatText } from "@/features/chat/activityModel";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { type Refresh, RefreshFields, refreshFor } from "./RefreshFields";
import { changeTile } from "./savedTiles";
import { SizePreviews } from "./SizePreviews";
import { useMinute } from "./useMinute";

/** What a result looks like at every size, what to call it, and whether the assistant keeps it up to date. */
export function KeepDialog({ message, artifactId, onClose }: { message: ChatMessage; artifactId?: string; onClose: () => void }) {
  const t = useT();
  const field = useId();
  const artifact = useApp(s => s.artifacts.find(item => item.id === artifactId));
  const chatTitle = useApp(s => s.chats.find(chat => chat.id === message.chatId)?.title);
  const asked = useApp(s => {
    const messages = s.messages[message.chatId] ?? [];
    return messages.slice(0, messages.findIndex(item => item.id === message.id)).findLast(item => item.role === "user");
  });
  const words = mainChatText(message.parts ?? []);
  const { content, tone } = artifact ? fileTile(artifact) : { content: answerTile(words), tone: "paper" as const };
  const [title, setTitle] = useState((artifact?.title.replace(/\.[a-z0-9]{1,5}$/i, "") ?? readableMarkdown(words).title ?? chatTitle ?? "").slice(0, MAX_TILE_TITLE));
  const [size, setSize] = useState<TileSize>(TILE_CATALOG[content.type].startsAt);
  const [keep, setKeep] = useState<"now" | "current">("now");
  const [instructions, setInstructions] = useState(mainChatText(asked?.parts ?? []).trim().slice(0, MAX_TILE_INSTRUCTIONS));
  const [chosen, setRefresh] = useState<Refresh>({ every: "daily", at: "07:00" });
  const refresh = refreshFor(content.type, chosen);
  const [busy, setBusy] = useState(false);
  const now = useMinute();
  const written = instructions.trim();

  const save = async () => {
    setBusy(true);
    const tile = await changeTile(() => api.createTile({
      title: title.trim(), size, source: artifactId ? { artifactId } : { chatId: message.chatId, messageId: message.id },
      ...(keep === "current" ? { instructions: written } : {}),
    }));
    if (tile && keep === "current" && refresh !== "custom") await attempt(() => api.scheduleTile(tile.id, refresh));
    setBusy(false);
    if (!tile) return;
    useApp.getState().toast(t("tile.keep.done", { name: tile.title }), "ok");
    onClose();
  };
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={t("tile.keep")} size="lg"
      footer={<>
        <Button variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" loading={busy} disabled={busy || !title.trim() || (keep === "current" && !written)} onClick={() => void save()}>{t("tile.keep")}</Button>
      </>}>
      <div className="space-y-6">
        <Field label={t("tile.name")} htmlFor={`${field}-name`}><TextInput id={`${field}-name`} value={title} maxLength={MAX_TILE_TITLE} onChange={event => setTitle(event.target.value)} /></Field>
        <Choices<"now" | "current"> label={t("tile.keep.content")} value={keep} onChange={setKeep} options={[
          { value: "now", label: t("tile.keep.now"), hint: t("tile.keep.nowHint") },
          { value: "current", label: t("tile.keep.current"), hint: t("tile.keep.currentHint") },
        ]} />
        {keep === "current" && <>
          <Field label={t("tile.shows")} hint={t("tile.showsHint")} htmlFor={`${field}-shows`}>
            <TextArea id={`${field}-shows`} rows={3} value={instructions} maxLength={MAX_TILE_INSTRUCTIONS} onChange={event => setInstructions(event.target.value)} />
          </Field>
          <RefreshFields id={`${field}-repeat`} type={content.type} value={refresh} hint={t("tile.repeatHint")} onChange={setRefresh} />
        </>}
        <section aria-label={t("start.size")}>
          <h3 className="ui-label mb-2">{t("start.size")}</h3>
          <SizePreviews content={content} tone={tone} name={title.trim()} now={now} size={size} onSize={setSize} />
        </section>
      </div>
    </Modal>
  );
}
