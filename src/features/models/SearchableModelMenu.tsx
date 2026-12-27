import { cn, Menu } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { ComponentProps, ReactNode } from "react";
import { ModelMenuList } from "./ModelMenuList";

/** A button that opens a searchable list of the models from the connected providers. */
export function SearchableModelMenu({
  trigger,
  align = "start",
  side = "bottom",
  contentClassName,
  ...list
}: {
  trigger: ReactNode;
  align?: "start" | "end" | "center";
  side?: "top" | "bottom";
  contentClassName?: string;
} & Omit<ComponentProps<typeof ModelMenuList>, "label" | "compact">) {
  const t = useT();
  return (
    <Menu align={align} side={side} contentClassName={cn("flex w-80 max-w-[calc(100vw-1.5rem)] flex-col sm:w-96", contentClassName)} trigger={trigger}>
      <ModelMenuList label={t("models.modelLabel")} {...list} />
    </Menu>
  );
}
