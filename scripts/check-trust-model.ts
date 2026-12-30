import { runRequiredChecks } from "./run-required-checks.ts";
import { PLUGIN_READ_POLICIES } from "../shared/consent-registry.ts";
import { APP_IDS, HEALTH_PROVIDERS } from "../shared/types.ts";

const scopes = [
  ...APP_IDS,
  ...HEALTH_PROVIDERS.map(id => id + ".readPolicy"),
  ...Object.entries(PLUGIN_READ_POLICIES).flatMap(([id, keys]) => keys.map(key => id + "." + key)),
];
const required = [
  ...scopes.map(name => "exhaustive trust graph for " + name),
  "exhaustive trust graph for signed web access and disclosure",
  "exhaustive trust graph for independent outbound plugin owners",
  "exhaustive trust graph for Composio metadata, Other apps and MCP",
  "all 128 signed permission transitions agree with runtime disclosure and actual broker delivery",
];
const integration = process.argv.includes("--integration");
const files = [
  "tests/trust-lifecycle.test.ts", "tests/lookup-consent-matrix.test.ts",
  "tests/connector-plugin-uniformity.test.ts", "tests/broker-transactions.test.ts",
];
if (integration) files.push("tests/paired-read-ui.test.mjs", "tests/telegram-plugin.test.ts", "tests/broker-read-consent.test.ts");
await runRequiredChecks(files, required, { testNamePatterns: integration ? undefined : /^(exhaustive trust|all 128 signed)/ });
console.log("Verified all " + required.length + " required trust checks across " + scopes.length + " registered lookup scopes and all disclosure owners.");
