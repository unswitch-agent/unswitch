import { useSearchParams } from "react-router";
import { Field, Page, Select } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { FileList } from "./FileList";

export function FilesPage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const projects = useApp(s => s.projects);
  const artifacts = useApp(s => s.artifacts);
  const requested = params.get("scope");
  const scope = requested === "general" || projects.some(p => p.id === requested) ? requested : null;
  const files = scope ? artifacts.filter(a => (a.projectId ?? "general") === scope) : artifacts;
  return <Page title={t("nav.files")} description={t("files.description")}>
    <div className="mb-4 max-w-sm">
      <Field htmlFor="file-scope" label={t("files.location")}>
        <Select id="file-scope" value={scope ?? ""} onChange={value => setParams(value ? { scope: value } : {})}>
          <option value="">{t("files.all")}</option>
          <option value="general">{t("files.general")}</option>
          {projects.length > 0 && <optgroup label={t("nav.projects")}>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </optgroup>}
        </Select>
      </Field>
    </div>
    <FileList artifacts={files} showLocation={!scope} />
  </Page>;
}
