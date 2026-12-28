// The installers run this inside a release they have verified and unpacked, before they switch to it.
// Usage: node add-cuda-runner.mjs <staged release> <install root> <release base URL> <release tag>
import { addCudaRunner } from "./updater.mjs";

const [stageDir, installRoot, manifestBaseUrl, version] = process.argv.slice(2);
await addCudaRunner({ stageDir, installRoot, manifestBaseUrl, version });
