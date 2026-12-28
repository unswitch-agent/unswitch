// Puts the latest release's CUDA archive at <archive> when this commit would only build the same program again.
// The build takes almost an hour, and a rebuilt archive never has the same digest, so everyone with an NVIDIA card
// would download its 570 MB again.
// Usage: node scripts/reuse-cuda-archive.mjs <archive.tar.gz>
// When it cannot be sure it fails, and the release then builds the archive.
import { execFileSync } from "node:child_process";
import { appendFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CUDA_ASSET } from "../cli/cuda-runner.mjs";
import { checkForUpdate, downloadCheckedToFile, verifyFileSha256 } from "../cli/updater.mjs";
import { RELEASES_PAGE_URL } from "../shared/release-policy.mjs";

/** Everything the archive is made from. The cache key in release.yml names the same files. */
export const CUDA_INPUTS = ["server/local-llm/CMakeLists.txt", "packaging/linux/build-cuda-runner.sh", "shared/cuda-runner.mjs"];

/** Returns the tag whose archive is now at `archive`, or the reason to build one. */
export async function reuseCudaArchive(archive, { cwd = process.cwd(), fetchImpl = globalThis.fetch } = {}) {
  // This checks the manifest's signature with the pinned release key.
  const { manifest: { tag, assets } } = await checkForUpdate({ fetchImpl });
  const asset = assets[CUDA_ASSET];
  if (!asset) return { reason: `${tag} has no CUDA archive` };
  // That release may have reused its archive too, but only from a release with the same files.
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("fetch", "--quiet", "--depth=1", "origin", `refs/tags/${tag}`);
  const changed = git("diff", "--name-only", "FETCH_HEAD", "HEAD", "--", ...CUDA_INPUTS).split("\n").filter(Boolean);
  if (changed.length) return { reason: `${changed.join(", ")} changed since ${tag}` };
  const download = archive + ".download";
  await downloadCheckedToFile(`${RELEASES_PAGE_URL}/download/${tag}/${asset.file}`, download, fetchImpl);
  verifyFileSha256(download, asset.sha256);
  renameSync(download, archive);
  return { tag };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { tag, reason } = await reuseCudaArchive(process.argv[2]);
  const message = tag ? `Reusing the CUDA archive of ${tag}: nothing in it changed.` : `Building the CUDA archive: ${reason}.`;
  console.log(message);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n");
  if (tag) appendFileSync(process.env.GITHUB_OUTPUT, "reused=true\n");
}
