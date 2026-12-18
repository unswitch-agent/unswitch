import { directSignIn } from "./direct-sign-in.ts";

export const googleCalendar = directSignIn({
  app: "caldav-calendar", path: "google", rpc: "direct.googleCalendar", name: "Google Calendar",
  // The broker derives the CalDAV address from the verified Google identity.
  accepts: input => Object.keys(input).every(key => key === "email" || key === "alias"),
});
