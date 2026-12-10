// Runs before the broker imports provider libraries. Retain only the names for the
// startup notice, never the ignored values or credentials from a .env file.
export function sanitizeLaunchEnvironment(env, platform) {
  if (platform !== "linux" && env.UNSWITCH_MASTER_KEY !== undefined) {
    throw new Error(platform === "darwin" ? "Remove UNSWITCH_MASTER_KEY and use the macOS Keychain." : "UNSWITCH_MASTER_KEY is supported only on headless Linux.");
  }
  const ignored = Object.keys(env).filter(name => {
    if (/(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_KEY_ID|SECRET_ACCESS_KEY|CREDENTIALS|CREDENTIALS_FILE)$/i.test(name)) return true;
    if (!/^(?:HTTP|HTTPS|ALL)_PROXY$/i.test(name)) return false;
    try {
      const proxy = new URL(env[name]);
      return Boolean(proxy.username || proxy.password);
    } catch { return true; }
  });
  for (const name of ignored) delete env[name];
  delete env.UNSWITCH_LAUNCH_SECRET_WARNING;
  if (platform === "darwin" && ignored.length) env.UNSWITCH_LAUNCH_SECRET_WARNING = "1";
  return ignored.sort();
}
