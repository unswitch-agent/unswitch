import { BUILT_IN_CONNECTOR_IDS, type BuiltInConnectorId, isBuiltInConnector } from "@shared/types";
import { ChevronRight, Globe, Search } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { Card, Modal, SectionTitle } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { WebPermissionSettings } from "./WebPermissionSettings";

export function BuiltInConnectorLinks({ ids = BUILT_IN_CONNECTOR_IDS }: { ids?: BuiltInConnectorId[] }) {
  const t = useT();
  return (
    <Card className="divide-y divide-line">
      {ids.map(id => {
        const Icon = id === "web_search" ? Search : Globe;
        return (
          <Link key={id} to={`/connections?builtin=${id}`} className="flex min-h-12 items-center gap-3 rounded-xl px-4 py-4 hover:bg-sunken sm:px-5">
            <Icon className="size-5 shrink-0 text-ink-2" aria-hidden />
            <div className="min-w-0 flex-1">
              <h3 className="text-[0.9375rem] font-semibold text-ink">{t(`web.connectors.${id}`)}</h3>
              <p className="mt-0.5 text-sm text-ink-2">{t(`web.connectors.${id}Desc`)}</p>
            </div>
            <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden />
          </Link>
        );
      })}
    </Card>
  );
}

export function BuiltInConnectors({ ids = BUILT_IN_CONNECTOR_IDS }: { ids?: BuiltInConnectorId[] }) {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const id = params.get("builtin") ?? "";
  const close = () => setParams(current => {
    const next = new URLSearchParams(current);
    next.delete("builtin");
    return next;
  }, { replace: true });

  return (
    <section>
      {ids.length > 0 && <>
        <SectionTitle hint={t("web.connectors.hint")}>{t("web.connectors.title")}</SectionTitle>
        <BuiltInConnectorLinks ids={ids} />
      </>}
      {isBuiltInConnector(id) && (
        <Modal open onOpenChange={open => { if (!open) close(); }} title={t(`web.connectors.${id}`)} description={t(`web.connectors.${id}Desc`)}>
          <WebPermissionSettings key={id} id={id} />
        </Modal>
      )}
    </section>
  );
}
