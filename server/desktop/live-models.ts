// Live routing is independent of the chat picker and ordinary Computer Use preferences.
// A missing direct Google model must never trigger a fallback to another provider.
export const LIVE_DELEGATE_MODEL = Object.freeze({ provider: "google", id: "gemini-4-hydrogen" });
export const LIVE_DELEGATE_EFFORT = "low";
