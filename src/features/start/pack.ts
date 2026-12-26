// Where the wall's grid puts tiles, worked out before they are there. The browser fills every gap with the first tile that fits, and so does this.
import type { TileSize } from "@unswitch/cards/tiles";

const SPANS: Record<TileSize, readonly [number, number]> = { small: [1, 1], medium: [2, 2], wide: [4, 2], large: [4, 4] };

export interface Cell { x: number; y: number; w: number; h: number }

/** The column, row and size of each tile, in tiles of the smallest size. */
export function pack(sizes: readonly TileSize[], columns: number): Cell[] {
  const used = new Set<number>();
  const key = (x: number, y: number) => y * 64 + x;
  return sizes.map(size => {
    const [wide, h] = SPANS[size], w = Math.min(wide, columns);
    for (let i = 0; ; i++) {
      const x = i % columns, y = Math.floor(i / columns);
      if (x + w > columns) continue;
      const cells = Array.from({ length: w * h }, (_, n) => key(x + n % w, y + Math.floor(n / w)));
      if (cells.some(cell => used.has(cell))) continue;
      for (const cell of cells) used.add(cell);
      return { x, y, w, h };
    }
  });
}
