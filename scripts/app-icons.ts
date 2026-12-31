#!/usr/bin/env -S npx tsx
/**
 * Draws the pictures a pinned view has in the Dock, the taskbar or the Home Screen (shared/pins.ts). Each one looks like
 * its tile on Start: the same sign on the same color. Run it after changing either, and commit what it writes.
 *
 * Usage:
 *   node --import tsx scripts/app-icons.ts
 */
import { mkdirSync, readFileSync } from "node:fs";
import { TILE_CATALOG, TILE_TYPES } from "@unswitch/cards/tiles";
import {
  AudioLines, Brain, CalendarClock, CalendarDays, ChartLine, Files, FileText, FolderClosed, Gauge, Hash, Inbox, List, ListChecks, type LucideIcon,
  NotebookPen, NotebookText, PanelsTopLeft, Plug, Sun, TrendingUp, Wand,
} from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { PIN_ICONS, type PinIcon } from "../shared/pins.ts";

const SIZE = 512;
// Light from above, as on the pages. A sign is readable on each of them.
const TONES = {
  accent: { top: "#2b70e4", bottom: "#114bac", sign: "#fff" },
  deep: { top: "#1d3a68", bottom: "#0c1a31", sign: "#fff" },
  tint: { top: "#dbe7fb", bottom: "#b3c9ef", sign: "#10213c" },
  paper: { top: "#ffffff", bottom: "#e6edf8", sign: "#185ccc" },
} as const;
const SIGNS: Record<Exclude<PinIcon, "start">, [LucideIcon, keyof typeof TONES]> = {
  today: [Sun, "deep"], projects: [FolderClosed, "tint"], files: [Files, "accent"], notes: [NotebookPen, "deep"], schedules: [CalendarClock, "paper"],
  memory: [Brain, "deep"], canvas: [PanelsTopLeft, "accent"], connections: [Plug, "deep"], skills: [Wand, "tint"],
  calendar: [CalendarDays, "deep"], tasks: [ListChecks, "tint"], inbox: [Inbox, "accent"],
  list: [List, "tint"], note: [NotebookText, "paper"], file: [FileText, "paper"], audio: [AudioLines, "deep"], chart: [ChartLine, "paper"],
  number: [Hash, "paper"], stats: [Gauge, "paper"], progress: [TrendingUp, "paper"],
};
for (const type of TILE_TYPES) {
  if (type !== "today" && SIGNS[type][1] !== TILE_CATALOG[type].tone) throw new Error(`The icon of ${type} has another color than its tile.`);
}

/** The picture alone in the middle of `size` pixels. */
function sign(icon: PinIcon, size: number): string {
  const at = (SIZE - size) / 2;
  if (icon === "start") {
    const logo = readFileSync("public/logo-symbol.png").toString("base64");
    // The symbol has a wide margin of its own.
    const wide = size * 1.75, edge = (SIZE - wide) / 2;
    return `<image href="data:image/png;base64,${logo}" x="${edge}" y="${edge}" width="${wide}" height="${wide}"/>`;
  }
  const [Icon, tone] = SIGNS[icon];
  const drawn = renderToStaticMarkup(createElement(Icon, { size, color: TONES[tone].sign, strokeWidth: 1.75 }));
  return `<g transform="translate(${at} ${at})">${drawn}</g>`;
}

async function draw(icon: PinIcon, full: boolean) {
  const { top, bottom } = TONES[icon === "start" ? "paper" : SIGNS[icon][1]];
  // Apple's grid: the shape takes 824 of 1024, and the rest is margin. A phone cuts its own shape out of a full square.
  const edge = full ? 0 : (SIZE * 100) / 1024, side = SIZE - 2 * edge;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
    <defs><linearGradient id="light" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient></defs>
    <rect x="${edge}" y="${edge}" width="${side}" height="${side}" rx="${full ? 0 : side * 0.225}" fill="url(#light)"/>
    ${sign(icon, full ? 256 : 224)}
  </svg>`;
  await sharp(Buffer.from(svg)).png({ compressionLevel: 9, palette: true, quality: 95 }).toFile(`public/app-icons/${icon}${full ? "-full" : ""}.png`);
}

/** The small sign that Android puts in its status bar. It only looks at the shape, and paints that in its own color. */
async function drawBadge() {
  const shape = await sharp("public/logo-symbol.png").trim().resize(88, 88, { fit: "contain", background: "#0000" }).extractChannel("alpha").toBuffer();
  await sharp({ create: { width: 88, height: 88, channels: 3, background: "#fff" } }).joinChannel(shape).extend({ top: 4, bottom: 4, left: 4, right: 4, background: "#fff0" })
    .png({ compressionLevel: 9 }).toFile("public/app-icons/badge.png");
}

mkdirSync("public/app-icons", { recursive: true });
await Promise.all([...PIN_ICONS.flatMap(icon => [draw(icon, false), draw(icon, true)]), drawBadge()]);
console.log(`Drew ${PIN_ICONS.length * 2 + 1} pictures in public/app-icons`);
