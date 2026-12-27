import { DROPBOX_PORTS_BUSY } from "../connectors/direct/dropbox-protocol.ts";
import { directSignIn } from "./direct-sign-in.ts";

export const dropbox = directSignIn({
  app: "dropbox", path: "sign-in", rpc: "direct.dropbox", name: "Dropbox", needsEmail: false, elsewhere: true,
  accepts: input => Object.keys(input).every(key => key === "alias"),
  explain: error => error instanceof Error && error.message === DROPBOX_PORTS_BUSY ? "ports-busy" : undefined,
});
