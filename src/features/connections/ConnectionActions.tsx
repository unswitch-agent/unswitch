import { RefreshCw } from "lucide-react";
import { Button, Spinner } from "@/design/ui";

interface Props {
  busy: boolean;
  testing: boolean;
  testLabel: string;
  editLabel: string;
  removeLabel: string;
  onTest: () => void;
  onEdit: () => void;
  onRemove: () => void;
}

export function ConnectionActions({ busy, testing, testLabel, editLabel, removeLabel, onTest, onEdit, onRemove }: Props) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button size="sm" variant="secondary" disabled={busy} onClick={onTest}
        icon={testing ? <Spinner /> : <RefreshCw className="size-3.5" aria-hidden />}>
        {testLabel}
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onEdit}>{editLabel}</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onRemove}>{removeLabel}</Button>
    </div>
  );
}
