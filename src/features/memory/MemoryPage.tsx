import { Navigate, useSearchParams } from "react-router";
import { Page, TabPanel, Tabs } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { MemoryListTab } from "./MemoryListTab";
import { MemoryMap } from "./MemoryMap";

type TabId = "memory" | "map";

export function MemoryPage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const requested = params.get("tab");
  const count = useApp((s) => s.memories.length);
  const mapped = useApp((s) => s.graph.entities.length);

  if (requested === "personality") return <Navigate to="/settings?section=personality" replace />;

  const tab: TabId = requested === "map" ? "map" : "memory";

  return (
    <Page title={t("memory.title")} description={t("memory.description")}>
      <Tabs
        label={t("memory.tabsAria")}
        value={tab}
        onChange={(next) => setParams(next === "memory" ? {} : { tab: next }, { replace: true })}
        tabs={[
          { value: "memory", label: t("memory.tab.memory"), count },
          { value: "map", label: t("memory.tab.map"), count: mapped },
        ]}
      >
        <TabPanel value="memory">
          <MemoryListTab />
        </TabPanel>
        <TabPanel value="map">
          <MemoryMap />
        </TabPanel>
      </Tabs>
    </Page>
  );
}
