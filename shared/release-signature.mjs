// Verification is shared by the broker, installed CLI and generated Unix installer.
import crypto from "node:crypto";
import { RELEASE_REPO, isValidReleaseVersion } from "./release-policy.mjs";

// BEGIN generated release key
const RELEASE_RSA_MODULUS = "uphFq7Ag5ri0WyXZuR2F9ZRCEo/RWP7Wj2zyjqka3SxnS09hgKEVnhRdJQNmagffRtwZ326ruAjk0Ymmx/bTAdi4B2baBHpkxd5FJPqvCH+OG9PDkWyqSGwgWcI3D05J6X6Qt48oBrR5qUfDsxcdsYhvwLbNiNSrSdtjdC108JTDFfQLmEPBd0WEPwdVUCafWmi6qpnfk8WlK3FlkGRiiPxiFhnDLwpPKF3wjhR3wfig2i2e5T3N+4pBHw9Cuwj0wz5lwyZFa/MjF5WTgP266jAQ3LVLptBG2mbAkQhw88XrPiqq4rykUYKGDfCNSiC3eMwGSH7PbFUJQG82F1E41fx56icGTDBtQX6NJGTpAJbZgTopf+d2FpucJSPMd5qb1faDqJ1ELaN4J+h27OI57IrTvhk+eFUuH1Cggxdk38ICiww1tfB1u0/vnKNdXvtWdQef5Saw+Lhwbj2Spxa7EjIKOgJN7vM1WBMqvz2tpAkaWbtsC4hfmds9rHg8CkBH";
// END generated release key

// The only trust anchor is embedded at build time. Never accept a key from a
// download, an environment variable or a command-line argument.
export function verifyReleaseManifest(bytes, signature, requestedVersion) {
  if (!RELEASE_RSA_MODULUS) throw new Error("Missing pinned Unswitch release key.");
  const key = crypto.createPublicKey({
    format: "jwk",
    key: { kty: "RSA", n: Buffer.from(RELEASE_RSA_MODULUS, "base64").toString("base64url"), e: "AQAB" },
  });
  if (signature.length !== 384 || !crypto.verify("sha256", bytes, key, signature)) {
    throw new Error("Invalid Unswitch release manifest signature.");
  }
  const manifest = JSON.parse(bytes.toString("utf8"));
  const version = manifest?.version;
  if (manifest?.repository !== RELEASE_REPO || typeof version !== "string" || version.trim() !== version ||
      version.startsWith("v") || !isValidReleaseVersion(version)) {
    throw new Error("Release manifest contained an invalid repository or version.");
  }
  if (manifest.tag !== "v" + version || (requestedVersion && requestedVersion.replace(/^v/, "") !== version)) {
    throw new Error("Release manifest does not match the requested tag.");
  }
  return manifest;
}
