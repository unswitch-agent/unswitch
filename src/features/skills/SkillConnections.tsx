import { isConnectionGroup, resolveRequirement, type ConnectionRequirement } from "@shared/connection-requirements";
import type { Connection } from "@shared/types";
import { Calendar, ChevronDown, Cloud, Mail } from "lucide-react";
import { AppIcon } from "@/design/icons";
import { Button, cn, Menu, MenuItem } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

const groups = {
  email: { icon: Mail, label: "setup.step.email", action: "setup.email.title" },
  calendar: { icon: Calendar, label: "setup.step.calendar", action: "setup.calendar.title" },
  drive: { icon: Cloud, label: "setup.step.cloud", action: "setup.cloud.title" },
} as const;

export function useSkillConnections(requires: ConnectionRequirement[], connections: Connection[]) {
  const t = useT();
  return requires.map(requirement => {
    const match = resolveRequirement(requirement, connections);
    const name = isConnectionGroup(requirement) ? t(groups[requirement].label) : match.choices[0]?.name ?? requirement;
    return { ...match, name };
  });
}

type SkillConnection = ReturnType<typeof useSkillConnections>[number];

export function RequirementIcon({ requirement, size }: { requirement: ConnectionRequirement; size: "xs" | "sm" }) {
  if (!isConnectionGroup(requirement)) return <AppIcon app={requirement} size={size} />;
  const Icon = groups[requirement].icon;
  return (
    <span className={cn("grid shrink-0 place-items-center bg-sunken text-ink-2", size === "xs" ? "size-6 rounded-md" : "size-8 rounded-lg")} aria-hidden>
      <Icon className={size === "xs" ? "size-3.5" : "size-4"} />
    </span>
  );
}

export function ConnectRequirement({ match, onClose }: { match: SkillConnection; onClose?: () => void }) {
  const t = useT();
  const { requirement, choices, name } = match;
  const action = (c: Connection) => c.state === "disabled" ? t("common.turnOn")
    : c.state === "needs-attention" ? t("connections.reconnect") : t("connections.connect");
  const connect = (c: Connection) => {
    onClose?.();
    useApp.getState().set({ connectApp: c.app, connectAddAnother: false });
  };
  const variant = onClose ? "secondary" : "primary";
  if (!isConnectionGroup(requirement)) {
    const [conn] = choices;
    if (!conn) return null;
    const label = `${action(conn)} ${name}`;
    return (
      <Button size="sm" variant={variant} className="h-auto! min-h-8 max-w-full whitespace-normal!" aria-label={label} onClick={() => connect(conn)}>
        {onClose ? action(conn) : label}
      </Button>
    );
  }
  const label = t(groups[requirement].action);
  return (
    <Menu
      align={onClose ? "end" : "start"}
      trigger={
        <Button size="sm" variant={variant} className="h-auto! min-h-8 max-w-full whitespace-normal!" aria-label={label} disabled={!choices.length}>
          {onClose ? t("connections.connect") : label}
          <ChevronDown className="size-3.5" aria-hidden />
        </Button>
      }
    >
      {choices.map(c => (
        <MenuItem key={c.app} icon={<AppIcon app={c.app} size="xs" />} hint={action(c)} onSelect={() => connect(c)}>
          {c.name}
        </MenuItem>
      ))}
    </Menu>
  );
}
