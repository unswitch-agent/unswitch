// Used by the updater, `unswitch doctor` and the script that writes the pins into the installers. Keep it dependency-free.
export function supportsNode(version, minimums) {
  if (!/^v?\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.replace(/^v/, "").split(".").map(Number);
  const minimum = minimums[major];
  if (!minimum || !/^\d+\.\d+\.\d+$/.test(minimum)) return false;
  const [requiredMajor, requiredMinor, requiredPatch] = minimum.split(".").map(Number);
  return major === requiredMajor && (minor > requiredMinor || (minor === requiredMinor && patch >= requiredPatch));
}
