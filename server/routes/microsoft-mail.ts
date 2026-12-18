import { isMicrosoftMail } from "../../shared/direct-servers.ts";
import { directSignIn } from "./direct-sign-in.ts";

export const microsoftMail = directSignIn({
  app: "imap-mail", path: "microsoft", rpc: "direct.microsoft", name: "Microsoft mail",
  accepts: input => isMicrosoftMail(input.mailProvider) &&
    Object.keys(input).every(key => ["email", "alias", "mailProvider"].includes(key)),
});
