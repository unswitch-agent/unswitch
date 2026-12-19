// Curated regressions run in a disposable Rust workspace. Compilation errors,
// missing tests and unrelated test failures never count as detection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requirePolicyRustToolchain } from "./policy-rust-toolchain.mjs";

const grant = "connector_access::tests::sensitive_sendmail_requires_exact_target";
const folders = "host_permissions::tests::preserves_nested_ro_fence_and_legacy_defaults";
export const CURATED_MUTATIONS = [
  ...["accounts", "policy", "target", "action", "disclosure", "schedule_scope", "task", "task_revision", "mode"].map(field =>
    ["authorization::exact_snapshot", "approved." + field + " == live." + field, "true"]),
  ["authorization::exact_snapshot", "now < expires", "now <= expires"],
  ...["target", "accounts", "disclosure"].map(field =>
    ["authorization::assembly_requires_every_bound_dimension", `f.requires_${field} != f.${field}.is_some()`, "false"]),
  ["authorization::assembly_requires_every_bound_dimension", "f.scheduled != f.schedule_scope.is_some()", "false"],
  ["authorization::assembly_requires_every_bound_dimension", "f.unattended && !f.scheduled", "false"],
  ["authorization::assembly_derives_the_mode", "let mode = if f.unattended", "let mode = if false"],
  ["authorization::incomplete_snapshot", "assemble(facts).filter(Snapshot::complete)", "assemble(facts)"],
  ["authorization::check_allowed_boundaries", "current(&self.approved, &live, self.now, self.expires)", "current(&live, &live, self.now, self.expires)"],
  ["ssrf::tests::classifies_ipv4_and_ipv6", "if a == 169 && b == 254", "if false && a == 169 && b == 254"],
  ["web_policy::tests::web_decision_core_rules", "if connector_matched", "if false && connector_matched"],
  ["host_write::tests::secret_and_autorun_rules", "if (matches_env_file(base)", "if false && (matches_env_file(base)"],
  ["host_write::tests::auto_run_script_rules", "if matches_tool_config(base) || matches_script_ext(base)", "if matches_tool_config(base)"],
  ["host_write::tests::host_write_policy_core_covers_all_branches", "if !f.grant_is_write", "if false && !f.grant_is_write"],
  ["connector_access::tests::classify_action_flags_all_branches", "if !matches!(known_app, Some(true)) && reads && !changes && !paired && !joined", "if reads && !changes && !paired && !joined"],
  ["connector_access::tests::is_lasting_flags_all_branches", "!resolved_kind_is_read && (has_send_as || has_lasting_word)", "has_send_as || has_lasting_word"],
  [grant, "a.connected_at == b.connected_at", "true"],
  [grant, "a.sensitive_target == b.sensitive_target", "true"],
  ["connector_access::tests::core_blocks_sensitive_allow_on_alternate_account", "allowed && !outbound && !f.has_alternate_account", "allowed && !outbound"],
  ["connector_access::tests::decide_other_app_core_all_branches", "if explicit_read && f.has_account_selector", "if false && explicit_read && f.has_account_selector"],
  [folders, "if restricts_parent && !already_present", "if false && restricts_parent && !already_present"],
  [folders, "if !blocked.contains(item)", "if blocked.contains(item)"],
  ["permission_commit::tests::fail_closed_dispositions", "if spec.has_restriction", "if false && spec.has_restriction"],
  ["card_consent::tests::decide_card_consent_core_all_branches", "if f.lookup && f.card_kind != CardKind::Read", "if false && f.lookup && f.card_kind != CardKind::Read"],
  ["card_consent::tests::other_app_chat_grant_never_covers_an_ordinary_read", "if f.card_ctx != CardContext::Composio || (f.card_kind == CardKind::Read && !f.lookup) {", "if f.card_ctx != CardContext::Composio {"],
  ["browser_review::tests::evaluate_browser_review_core_all_branches", "if !*url_valid {\n                return BrowserReviewDecision::Refuse {\n                    code: BrowserRefuseCode::InvalidUrl,\n                };\n            }\n            if *web_rule_denied", "if *web_rule_denied"],
  ["desktop_commit_gate::tests::evaluate_desktop_commit_core_all_branches", "if is_secure {\n                return DesktopCommitDecision::Refuse {\n                    code: CommitRefuseCode::SecureFieldClick,\n                };\n            }", "if false && is_secure {\n                return DesktopCommitDecision::Refuse {\n                    code: CommitRefuseCode::SecureFieldClick,\n                };\n            }"],
];

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const toolchain = requirePolicyRustToolchain();
  const cwd = mkdtempSync(join(tmpdir(), "unswitch-mutation-"));
  const run = (test) => {
    const result = spawnSync(toolchain.cargo, ["test", "--locked", "--offline", "--lib", ...(test ? [test, "--", "--exact"] : [])],
      { cwd, encoding: "utf8", timeout: 120000, env: { ...toolchain.env, CARGO_TARGET_DIR: join(cwd, "target") } });
    if (result.error) throw result.error;
    if (test && result.status === 101 && result.stdout.includes("test " + test + " ... FAILED") &&
        result.stdout.includes("assertion")) return;
    if (!test && result.status === 0) return;
    throw new Error("Unexpected mutation result for " + (test ?? "baseline") + "\n" + result.stdout + result.stderr);
  };

  try {
    for (const item of ["rust-toolchain.toml", "Cargo.toml", "Cargo.lock", "policy-kernel"]) {
      cpSync(join("rust", item), join(cwd, item), { recursive: true });
    }
    run();
    for (const [test, from, to] of CURATED_MUTATIONS) {
      const file = join(cwd, "policy-kernel/src", test.split("::")[0] + ".rs");
      const source = readFileSync(file, "utf8");
      assert.equal(source.split(from).length, 2, "Mutation must match exactly once " + from);
      writeFileSync(file, source.replace(from, to));
      run(test);
      writeFileSync(file, source);
      console.log("Detected regression in", test, from);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
