import { Modal } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { ModelInfo } from "@shared/types";
import { ProviderList } from "./ProviderList";
import { ProviderSetup } from "./ProviderSetup";

/** Connect or change a model from anywhere in the app. */
export function ModelDialog() {
  const t = useT();
  const open = useApp((s) => s.modelDialog);
  const providerId = useApp((s) => s.modelDialogProvider);
  const set = useApp((s) => s.set);

  const done = async (model: ModelInfo) => {
    await useApp.getState().patchSettings({ defaultModel: { provider: model.provider, id: model.id } });
    set({ modelDialog: false, modelDialogProvider: null });
    useApp.getState().toast(t("models.newChatsWillUse", { name: model.name }), "ok");
  };

  return (
    <Modal
      open={open}
      onOpenChange={(o) => set({ modelDialog: o, ...(o ? {} : { modelDialogProvider: null }) })}
      title={providerId ? t("models.dialogConnectTitle") : t("models.dialogChooseTitle")}
      description={providerId ? undefined : t("models.dialogChooseDescription")}
      size="lg"
    >
      {providerId ? (
        <ProviderSetup providerId={providerId} onBack={() => set({ modelDialogProvider: null })} onDone={done} />
      ) : (
        <ProviderList onPick={(id) => set({ modelDialogProvider: id })} />
      )}
    </Modal>
  );
}
