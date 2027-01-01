// Tests that leave themselves out where they can't run, such as on a computer without Chrome or the browser image, and
// the CI job that has what they need. Their files pass either way, so that job fails unless each one ran and passed.
// Add a test here when it depends on something that most computers lack.
export const REQUIRED_TESTS = [
  { job: "static-analysis", file: "tests/typography-ui.test.mjs", name: "IMAP Reads and Changes keep the same computed type and left edge on desktop and phones" },
  { job: "static-analysis", file: "tests/google-connection-flow.test.mjs", name: "Google OAuth in Chrome reaches Ready after a popup or a blocked-popup fallback" },
  { job: "browser-linux", file: "tests/browser-guest-e2e.test.ts", name: "runs full stack (real Gondolin VM + real http-worker.mjs + BrokerServer + Hono routes + signed SSE + tools + takeover + stop)" },
  { job: "browser-linux", file: "tests/browser-tab-crash.test.ts", name: "heavy pages keep working, and a crashed tab closes cleanly and opens again" },
  { job: "browser-linux", file: "tests/browser-launcher.test.ts", name: "the browser and its proxy run as different users without privileges, and only with a session certificate" },
  { job: "wsl-arm", file: "tests/browser-emulated.test.ts", name: "the browser opens pages, fills in forms and clicks on an emulated processor" },
];
