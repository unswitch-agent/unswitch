// Live routing is independent of the chat picker and ordinary Computer Use preferences.
// A missing direct Google model must never trigger a fallback to another provider.
export const LIVE_DELEGATE_MODEL = Object.freeze({ provider: "google", id: "gemini-helium" });
export const LIVE_DELEGATE_DISPLAY_NAME = "Google Gemini Helium";
export const LIVE_DELEGATE_EFFORT = "low";
