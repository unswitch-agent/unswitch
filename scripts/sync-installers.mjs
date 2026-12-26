// Standalone bootstrap files cannot import the project until release verification succeeds.
// Generate the embedded helpers from the same modules the installed CLI uses.
import { createHash, createPublicKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { supportsNode } from "../shared/node-support.mjs";

const root = new URL("../", import.meta.url);
const read = name => readFileSync(new URL(name, root), "utf8").replaceAll("\r\n", "\n");
const start = "# BEGIN generated verification helpers (node scripts/sync-installers.mjs)";
const end = "# END generated verification helpers";

function generateNodePins() {
  const { version, minimums, tarballs } = JSON.parse(read("packaging/toolchain-pins.json")).node;
  if (!supportsNode(version, minimums) || !Object.entries(minimums).every(([major, value]) =>
    /^\d+$/.test(major) && value.startsWith(major + ".") && supportsNode(value, minimums))) {
    throw new Error("Invalid Node.js release or minimum versions");
  }
  const platforms = ["darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64"];
  for (const platform of platforms) {
    const { file, sha256 } = tarballs[platform];
    if (file !== `node-v${version}-${platform}.tar.xz` || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error("Invalid Node.js tarball pin for " + platform);
    }
  }
  const url = platform => `https://nodejs.org/dist/v${version}/${tarballs[platform].file}`;
  const mac = tarballs["darwin-arm64"];
  const support = read("shared/node-support.mjs").replace(/^export /m, "").trimEnd();
  if (support.includes("'")) throw new Error("The embedded Node.js check must be safe to single-quote");
  return {
    mac: JSON.stringify({ version, arch: "arm64", tarball: mac.file, url: url("darwin-arm64"), tarballSha256: mac.sha256 }, null, 2) + "\n",
    "install.sh": [
      `PINNED_NODE_VERSION="${version}"`,
      ...platforms.map(key => `PINNED_${key.toUpperCase().replace("-", "_")}_NODE_SHA256="${tarballs[key].sha256}"`),
      `node_is_supported() {
  [ -x "$1" ] || return 1
  node_version="$("$1" --version 2>/dev/null)" || return 1
  "$1" -e '
${support}
if (!supportsNode(process.argv[1], ${JSON.stringify(minimums)})) process.exit(1);
  ' "$node_version" 2>/dev/null
}`,
    ].join("\n"),
    "install.ps1": `$NODE_VERSION = '${version}'
$NODE_LINUX_URLS = @{
    x64   = '${url("linux-x64")}'
    arm64 = '${url("linux-arm64")}'
}
$NODE_LINUX_SHA256 = @{
    x64   = '${tarballs["linux-x64"].sha256}'
    arm64 = '${tarballs["linux-arm64"].sha256}'
}`,
  };
}

function replaceBlock(source, startMarker, endMarker, body) {
  const first = source.indexOf(startMarker);
  const last = source.indexOf(endMarker);
  if (first < 0 || last <= first) throw new Error("Missing installer markers for " + startMarker);
  return source.slice(0, first) + startMarker + "\n" + body + "\n" + source.slice(last);
}

const publicKeyPath = new URL("packaging/release-key.pub", root);

function releaseModulus() {
  const pem = readFileSync(publicKeyPath, "utf8");
  if (!/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/.test(pem.replaceAll("\r\n", "\n"))) {
    throw new Error("Expected a single public key in SPKI PEM format.");
  }
  const key = createPublicKey(pem);
  const jwk = key.export({ format: "jwk" });
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails.modulusLength !== 3072 || jwk.e !== "AQAB") {
    throw new Error("Expected an RSA-3072 release key with exponent 65537.");
  }
  return Buffer.from(jwk.n, "base64url").toString("base64");
}

export function syncInstallers(checkOnly, website) {
  const pins = generateNodePins();
  const modulus = releaseModulus();
  const policy = read("shared/release-policy.mjs");
  const signer = replaceBlock(read("shared/release-signature.mjs"), "// BEGIN generated release key", "// END generated release key",
    `const RELEASE_RSA_MODULUS = "${modulus}";`);
  const windows = replaceBlock(read("packaging/windows/common.ps1"), "    # BEGIN generated release key", "    # END generated release key",
    `    $modulus = '${modulus}'`);
  const verifier = signer.replace(/^import .* from "\.\/release-policy\.mjs";\n/m, "");
  const helper = read("cli/release-install.mjs").replace(/^import .* from "\.\.\/shared\/release-policy\.mjs";\n/m, "")
    .replace("../shared/paths.mjs", "./paths.mjs");
  const common = windows.split("function Get-WslLauncherAssets")[0];
  // The WSL installer also stages code before an app exists. Run the same
  // reader checks inside the distribution, where the profile actually lives.
  const storage = helper.split("// BEGIN storage compatibility")[1]?.split("// END storage compatibility")[0];
  if (!storage) throw new Error("Missing installation storage checks.");
  const wslGuard = [
    "# Unswitch storage compatibility check v2", "$storageGuard = @'", "check_storage() {",
    '  /usr/bin/node --disable-sigusr1 --input-type=module - "$@" <<\'JS\'',
    'import fs from "node:fs";', 'import { execFileSync } from "node:child_process";',
    read("shared/paths.mjs").trimEnd(), policy.trimEnd(), storage.trim(),
    'const [action, dir, version] = process.argv.slice(2);',
    'assertSeparateInstall("/opt/unswitch/app");',
    'if (action === "checkout") updateSourceCheckout(execFileSync, dir, version);',
    'if (action === "reader") requireStorageReader(dir);',
    "JS", "}", "'@",
  ].join("\n");
  const blocks = {
    "install.ps1": common.trimEnd() + "\n\n" + wslGuard,
    "install.sh": [
      'cat > "$SCRATCH/tar-safety.mjs" <<\'JS\'', read("shared/tar-safety.mjs").trimEnd(), "JS",
      'cat > "$SCRATCH/paths.mjs" <<\'JS\'', read("shared/paths.mjs").trimEnd(), "JS",
      'cat > "$RELEASE_HELPER" <<\'JS\'', policy.trimEnd(), verifier.trimEnd(), helper.trimEnd(), "JS",
    ].join("\n"),
  };
  function sync(name, generated) {
    if (read(name) === generated) return;
    if (checkOnly) throw new Error(name + " is out of sync. Run node scripts/sync-installers.mjs.");
    writeFileSync(new URL(name, root), generated);
  }
  sync("shared/release-signature.mjs", signer);
  sync("packaging/windows/common.ps1", windows);
  sync("packaging/mac/node-pin.json", pins.mac);
  for (const [name, body] of Object.entries(blocks)) {
    const source = replaceBlock(read(name), start, end, body);
    sync(name, replaceBlock(source, "# BEGIN generated Node pins", "# END generated Node pins", pins[name]));
  }
  const version = JSON.parse(read("package.json")).version;
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("Invalid package version for installer commands.");
  }
  // A released tag is immutable. Edits to the next installer must never change the
  // checksum used to download the current release. Keep checking both source files.
  const manifest = "packaging/installer-pins.json";
  const { published } = JSON.parse(read(manifest));
  const names = ["install.sh", "install.ps1"];
  const source = Object.fromEntries(names.map(name => [name, createHash("sha256").update(read(name)).digest("hex")]));
  const downloads = published?.version === version ? published : source;
  for (const name of names) {
    if (!/^[0-9a-f]{64}$/.test(downloads[name])) throw new Error("Invalid installer pin for " + name);
    if (downloads[name] !== source[name] && (website || process.env.GITHUB_REF === "refs/tags/v" + version)) {
      throw new Error(name + " differs from the published installer. Use the tagged checkout or prepare a new version.");
    }
  }
  let readme = read("README.md");
  for (const name of names) {
    const digest = downloads[name];
    const startBlock = "<!-- BEGIN verified " + name + " -->";
    const endBlock = "<!-- END verified " + name + " -->";
    const block = readme.split(startBlock)[1]?.split(endBlock)[0].trim();
    if (!block) throw new Error("Missing verified installer block for " + name);
    const updated = block.replace(/(tag=v|\$tag = 'v)[0-9A-Za-z.+-]+/, "$1" + version)
      .replace(/(expected_sh=|\$expectedPs1 = ')[0-9a-f]{64}/, "$1" + digest);
    if (!updated.includes(digest) || !updated.includes("v" + version)) throw new Error("Missing installer digest or tag.");
    readme = replaceBlock(readme, startBlock, endBlock, updated);
    if (website) {
      const script = updated.split("\n").slice(1, -1).join("\n") + "\n";
      const target = join(website, "public", name);
      if (checkOnly) {
        if (readFileSync(target, "utf8") !== script) throw new Error("Stale website installer: " + name);
      } else {
        writeFileSync(target, script);
      }
    }
  }
  sync(manifest, JSON.stringify({ published, source }, null, 2) + "\n");
  sync("README.md", readme);
  return { version, downloads };
}

// Comparison only. A download must never supply or change a pin.
export async function requirePublicInstallers({ version, downloads }, fetchImpl = fetch) {
  for (const name of ["install.sh", "install.ps1"]) {
    const url = `https://github.com/unswitch-agent/unswitch/releases/download/v${version}/${name}`;
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) {
      throw new Error(`${url} returned ${response.status}. Publish v${version} before its README reaches main.`);
    }
    const digest = createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex");
    if (digest !== downloads[name]) throw new Error("The public " + name + " for v" + version + " does not match its README pin.");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf("--website");
  if (index >= 0 && !process.argv[index + 1]) throw new Error("Expected a website directory.");
  const requirePublic = process.argv.includes("--public");
  const pins = syncInstallers(requirePublic || process.argv.includes("--check"), index < 0 ? undefined : process.argv[index + 1]);
  if (requirePublic) await requirePublicInstallers(pins);
}
