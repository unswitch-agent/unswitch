// Standalone bootstrap files cannot import the project until release verification succeeds.
// Generate the embedded helpers from the same modules the installed CLI uses.
import { readFileSync, writeFileSync } from "node:fs";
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

export function syncInstallers(checkOnly) {
  const pins = generateNodePins();
  const policy = read("shared/release-policy.mjs");
  const helper = read("cli/release-install.mjs").replace(/^import .* from "\.\.\/shared\/release-policy\.mjs";\n/m, "");
  const common = read("packaging/windows/common.ps1").split("function Get-WslLauncherAssets")[0];
  const blocks = {
    "install.ps1": common.trimEnd(),
    "install.sh": [
      'cat > "$SCRATCH/tar-safety.mjs" <<\'JS\'', read("shared/tar-safety.mjs").trimEnd(), "JS",
      'cat > "$RELEASE_HELPER" <<\'JS\'', policy.trimEnd(), helper.trimEnd(), "JS",
    ].join("\n"),
  };
  function sync(name, generated) {
    if (read(name) === generated) return;
    if (checkOnly) throw new Error(name + " is out of sync. Run node scripts/sync-installers.mjs.");
    writeFileSync(new URL(name, root), generated);
  }
  sync("packaging/mac/node-pin.json", pins.mac);
  for (const [name, body] of Object.entries(blocks)) {
    const source = replaceBlock(read(name), start, end, body);
    sync(name, replaceBlock(source, "# BEGIN generated Node pins", "# END generated Node pins", pins[name]));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) syncInstallers(process.argv.includes("--check"));
