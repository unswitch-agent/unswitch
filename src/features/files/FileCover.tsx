import { TileFace, TileSketch } from "@unswitch/cards/tiles/react";
import { type CSSProperties, useRef } from "react";
import type { Artifact } from "@shared/types";
import { fileKind, fileTile } from "@shared/cards";
import { cn } from "@/design/ui";
import { AppTiles } from "@/features/tiles/TileWords";
import { relativeTime } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { useCoverPicture } from "./cover-picture";

/** Fills what it is in. A page shows its top, and a photo its middle. */
const Picture = ({ url, file }: { url: string; file: Artifact }) => <img src={url} alt="" className={cn("absolute inset-0 size-full bg-sunken object-cover", fileKind(file) === "pdf" && "object-top")} />;

/** A file's own content as a tile. It is a picture of the file, so whatever holds it also names the file in text. */
export function FileCover({ artifact, className }: { artifact: Artifact; className?: string }) {
  const { content, tone } = fileTile(artifact);
  const box = useRef<HTMLDivElement>(null);
  const url = useCoverPicture(artifact, box);
  return (
    <AppTiles now={artifact.createdAt}>
      <div ref={box} className={cn("uc-tile uc-cover", className)} data-tone={url ? undefined : tone} aria-hidden inert>
        {url ? <Picture url={url} file={artifact} /> : <TileFace content={content} size="medium" />}
      </div>
    </AppTiles>
  );
}

function SmallCover({ file }: { file: Artifact }) {
  const locale = useLocale();
  const box = useRef<HTMLLIElement>(null);
  const url = useCoverPicture(file, box);
  return (
    <li ref={box}>
      {url ? <span className="uc-sketch" data-kind="picture" aria-hidden><Picture url={url} file={file} /></span> : <TileSketch kind={fileKind(file)} />}
      <p><bdi>{file.title}</bdi><span>{relativeTime(file.createdAt, locale)}</span></p>
    </li>
  );
}

/** The newest files on Start, side by side. */
export function FileCovers({ files, columns }: { files: readonly Artifact[]; columns: number }) {
  return (
    <ul className="uc-covers" style={{ "--uc-columns": columns, "--uc-lines": Math.ceil(files.length / columns) } as CSSProperties}>
      {files.map(file => <SmallCover key={file.id} file={file} />)}
    </ul>
  );
}
