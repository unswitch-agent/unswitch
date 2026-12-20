import { useMemo, useRef, useState } from "react";

export function useMultiSelect(orderedIds: readonly string[]) {
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const lastClickedRef = useRef<string | null>(null);

  const orderedIdSet = useMemo(() => new Set(orderedIds), [orderedIds]);
  const activeSelectedIds = useMemo(
    () => selectedIds.filter((id) => orderedIdSet.has(id)),
    [selectedIds, orderedIdSet],
  );
  const selectedIdSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const allSelected = orderedIds.length > 0 && activeSelectedIds.length === orderedIds.length;
  const showSelecting = selecting && orderedIds.length > 0;

  const exitSelection = () => {
    setSelecting(false);
    setSelectedIds([]);
    lastClickedRef.current = null;
  };

  const toggleRow = (id: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const current = prev.filter((k) => orderedIdSet.has(k));
      if (shiftKey && lastClickedRef.current && orderedIdSet.has(lastClickedRef.current)) {
        const fromIdx = orderedIds.indexOf(lastClickedRef.current);
        const toIdx = orderedIds.indexOf(id);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [start, end] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
          const next = new Set(current);
          for (let i = start; i <= end; i++) {
            const entryId = orderedIds[i];
            if (entryId !== undefined) next.add(entryId);
          }
          lastClickedRef.current = id;
          return [...next];
        }
      }
      lastClickedRef.current = id;
      return current.includes(id) ? current.filter((k) => k !== id) : [...current, id];
    });
  };

  const toggleAll = () => {
    setSelectedIds(allSelected ? [] : [...orderedIds]);
  };

  return {
    selecting,
    setSelecting,
    activeSelectedIds,
    selectedIdSet,
    allSelected,
    showSelecting,
    toggleRow,
    toggleAll,
    exitSelection,
  };
}
