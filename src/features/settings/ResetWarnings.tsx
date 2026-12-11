import { TriangleAlert } from "lucide-react";
import { Notice } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

export function ResetWarnings() {
  const warnings = useApp((s) => s.resetWarnings);
  const t = useT();
  if (!warnings?.length) return null;
  return (
    <Notice tone="warn" icon={<TriangleAlert className="size-4" />} className="mb-4">
      <div role="alert" className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
        <p className="font-semibold">{t("settings.cleanup.title")}</p>
        <p>{t("settings.cleanup.description")}</p>
        <ul className="list-disc ps-5">
          {warnings.map((area) => <li key={area}>{t(`settings.cleanup.${area}`)}</li>)}
        </ul>
      </div>
    </Notice>
  );
}
