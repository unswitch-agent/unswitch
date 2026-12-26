// Where tiles go while one is moved by hand. It has to be where the browser's grid puts them, or they jump when it is dropped.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { TileSize } from "@unswitch/cards/tiles";
import { pack } from "../src/features/start/pack.ts";

const places = (sizes: TileSize[], columns: number) => pack(sizes, columns).map(({ x, y, w, h }) => [x, y, w, h].join());

it("fills rows from the left, and a gap with the first tile that fits", () => {
  assert.deepEqual(places(["medium", "small", "small", "small"], 4), ["0,0,2,2", "2,0,1,1", "3,0,1,1", "2,1,1,1"]);
  assert.deepEqual(places(["small", "wide", "medium", "small"], 4), ["0,0,1,1", "0,1,4,2", "0,3,2,2", "1,0,1,1"]);
  assert.deepEqual(places(["large", "wide", "medium", "medium"], 8), ["0,0,4,4", "4,0,4,2", "4,2,2,2", "6,2,2,2"]);
});

it("never puts two tiles in one place, or one past the edge", () => {
  const sizes: TileSize[] = ["wide", "small", "large", "medium", "small", "wide", "medium", "small", "large", "medium"];
  for (const columns of [4, 6, 8, 10, 12, 16]) {
    const taken = new Set<string>();
    for (const { x, y, w, h } of pack(sizes, columns)) {
      assert.ok(x + w <= columns);
      for (let i = 0; i < w * h; i++) {
        const cell = `${x + i % w},${y + Math.floor(i / w)}`;
        assert.ok(!taken.has(cell), `${cell} in ${columns} columns`);
        taken.add(cell);
      }
    }
  }
});

it("has room for nothing on an empty wall", () => assert.deepEqual(pack([], 8), []));
