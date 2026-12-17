import { translator } from "../../shared/messages.ts";
import type { LiveSharingState } from "../../server/desktop/live-stream-tools.ts";

const labels = {
  sharing: "plugin.fastforward.liveSharing",
  paused: "plugin.fastforward.livePaused",
  reconnecting: "plugin.fastforward.liveReconnecting",
} as const;

/** The single Live session owns the native pill, including between turns and during approvals. */
export class LiveDesktopIndicator {
  private current?: { chatId: string; state: LiveSharingState };

  constructor(private readonly deps: {
    locale: () => string;
    show: (cue: { active: true; liveDesktop: true; label: string; escHint: string }) => Promise<boolean>;
    restore: () => void;
    lost: (chatId: string) => void;
  }) {}

  get active(): boolean {
    return Boolean(this.current);
  }

  private async show(state: LiveSharingState): Promise<boolean> {
    const t = translator(this.deps.locale());
    return this.deps.show({
      active: true,
      liveDesktop: true,
      label: t(labels[state]),
      escHint: t("plugin.fastforward.stop"),
    });
  }

  async start(chatId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const error = () => new Error(translator(this.deps.locale())("plugin.fastforward.liveIndicatorUnavailable"));
    if (this.current) throw error();
    this.current = { chatId, state: "sharing" };
    const cue = this.current;
    const visible = await this.show(cue.state).catch(() => false);
    if (signal.aborted || !visible || this.current !== cue) {
      if (this.current === cue) this.end(chatId);
      signal.throwIfAborted();
      throw error();
    }
  }

  update(chatId: string, state: LiveSharingState): void {
    if (this.current?.chatId !== chatId || this.current.state === state) return;
    this.current = { chatId, state };
    const cue = this.current;
    void this.show(state).catch(() => false).then(visible => {
      if (!visible && this.current === cue) this.deps.lost(chatId);
    });
  }

  end(chatId: string): void {
    if (this.current?.chatId !== chatId) return;
    this.current = undefined;
    this.deps.restore();
  }
}
