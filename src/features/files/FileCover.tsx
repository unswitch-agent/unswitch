import { TileFace } from "@unswitch/cards/tiles/react";
import type { Artifact } from "@shared/types";
import { fileTile } from "@shared/cards";
import { cn } from "@/design/ui";
import { AppTiles } from "@/features/tiles/TileWords";

/** A file's own content as a tile. It is a picture of the file, so whatever holds it also names the file in text. */
export function FileCover({ artifact, className }: { artifact: Artifact; className?: string }) {
  const { content, tone } = fileTile(artifact);
  return (
    <AppTiles now={artifact.createdAt}>
      <div className={cn("uc-tile uc-cover", className)} data-tone={tone} aria-hidden inert>
        <TileFace content={content} size="medium" />
      </div>
    </AppTiles>
  );
}
