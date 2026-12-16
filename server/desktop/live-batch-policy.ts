// Shared by the Live tool contract and the broker's independent dispatch checks.
export const LIVE_BATCH_MIN = 1;
export const LIVE_BATCH_MAX = 25;
export const LIVE_BATCH_ACTIONS: readonly string[] = ["click", "double_click", "right_click", "hover", "drag", "scroll", "press"];
export const LIVE_BATCH_MODIFIERS: readonly string[] = ["cmd", "shift", "alt", "ctrl"];
export const LIVE_BATCH_KEYS: readonly string[] = [
  "tab", "up", "down", "left", "right", "pageup", "pagedown", "home", "end", "escape",
];
