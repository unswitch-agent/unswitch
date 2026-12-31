#!/bin/sh
# Verifies that core startup, security, broker, guest, packaging, and guardrail files are tracked in git
# and that no untracked source/test files were accidentally left uncommitted.
set -eu

git ls-files --error-unmatch server/boot.mjs server/start.ts server/index.ts \
  server/broker/main.ts server/broker/service.ts server/broker/client.ts server/broker/protocol.ts \
  server/broker/spawn-policy.ts server/broker/child-env.ts server/security/process-sandbox.ts \
  server/security/secret-pipe.ts server/security/isolation.ts server/store/vault-paths.ts \
  server/broker/desktop-command.ts server/broker/desktop-authority.ts server/broker/host-permissions.ts \
  server/guest/verify-bundle.mjs server/guest/verify-bundle.d.mts server/connectors/composio/transport.ts \
  server/connectors/health-consent.ts server/connectors/composio/file-stage.ts server/connectors/composio/dispatch.ts \
  server/security/http-gateway.ts server/broker/mac-ui.ts server/desktop/mac-helper-binary.ts server/desktop/guardrails.ts tests/NativePolicyChecks.swift \
  server/documents/renderer.d.mts shared/http-target.ts tsconfig.tests.json tests/host-permissions.test.ts \
  tests/setup-env.mjs \
  AGENTS.md packaging/mac/licenses/Roboto-OFL.txt packaging/mac/licenses/GPL-2.0.txt \
  packaging/mac/licenses/GPL-3.0.txt packaging/mac/licenses/LGPL-3.0.txt \
  packaging/mac/licenses/ONNXRuntime-MIT.txt packaging/mac/licenses/Whisper-MIT.txt \
  packaging/mac/licenses/whisper-model-card.md packaging/mac/licenses/SileroVAD-MIT.txt \
  server/voice/tinyasr.mjs server/voice/tinyasr.d.mts server/voice/tinyasr.wasm server/voice/tinyasr.sha256 scripts/build-tinyasr.mjs \
  packaging/guest/THIRD_PARTY_NOTICES.txt src/design/ErrorBoundary.tsx \
  server/connectors/composio/catalog.ts server/connectors/composio/files.ts \
  server/connectors/direct/calendar-edit.ts server/connectors/read-policy.ts \
  server/documents/prose.mjs server/documents/render.ts \
  server/documents/spreadsheet.mjs server/documents/spreadsheet.d.mts server/documents/excel-formula.mjs \
  server/documents/renderer.mjs server/documents/worker.mjs \
  server/models/google-models.ts server/files/rules.d.mts \
  server/files/rules.mjs server/files/sandbox/shadow.ts \
  server/html-text.ts server/security/ssrf.ts \
  server/store/chat-files.ts server/store/web-permissions.ts \
  server/workers/framing.d.mts server/workers/framing.mjs \
  shared/connector-files.ts shared/office.ts \
  src/features/chat/OfficeArtifact.tsx src/features/chat/useAudioUrl.ts \
  src/features/voice/voiceApproval.ts \
  src/lib/attachments.ts src/lib/webApproval.ts \
  tests/browser-storage.test.ts tests/connector-completeness.test.ts \
  tests/connector-read-workflow.test.ts tests/office-artifacts.test.ts \
  tests/web-permissions.test.ts \
  public/voice-capture-worklet.js public/phone-worker.js \
  server/files/notes-roots.ts server/voice/kokoro.mjs server/voice/kokoro.d.mts \
  server/voice/en-g2p.mjs server/voice/en-g2p.d.mts server/voice/pt-br.mjs server/voice/pt-br.d.mts \
  server/voice/pt-br-g2p.mjs server/voice/pt-br-g2p.d.mts server/voice/tugaphone-ptbr-data.json \
  server/security/secret-patterns.ts server/workers/worker-frame.mjs server/workers/worker-frame.d.mts \
  server/store/model-context.ts src/features/connections/ModelContextPermissions.tsx \
  src/features/chat/approvalCopy.ts src/lib/download.ts \
  tests/helpers/batch-receipt.ts tests/helpers/broker-harness.ts tests/helpers/deferred.ts \
  tests/helpers/hosted-operation-examples.ts tests/helpers/permission-dispatch.ts \
  tests/helpers/resume-schedules.ts tests/helpers/signed-request.ts \
  tests/helpers/storage-failure.ts tests/helpers/web-policy-owner.ts tests/helpers/web-redirect.ts \
  tests/RecorderWindowTargetChecks.swift \
  tests/broker-hardening.test.ts tests/broker-rpc-coverage.test.ts tests/voice-kokoro.test.ts \
  tests/voice-runtime.test.mjs \
  server/broker/listeners.ts server/broker/model-downloads.ts \
  server/disclosure/CMakeLists.txt server/disclosure/policy.ts server/disclosure/precheck.ts \
  server/disclosure/reviewer.cpp server/disclosure/service.ts server/disclosure/worker.ts \
  server/egress/approval.ts server/egress/dispatch.ts server/egress/http-worker.mjs \
  server/egress/local-completion.ts server/egress/mail-relay.mjs server/egress/mail.ts \
  server/egress/request.ts server/models/pi-models.ts \
  server/models/download-adapter.ts server/models/download-client.ts \
  server/security/web-policy-ops.ts server/security/web-policy.ts \
  shared/disclosure.ts shared/web-policy.ts \
  src/lib/disclosureDecision.ts src/features/settings/DisclosureModel.tsx \
  src/features/connections/WebPolicies.tsx scripts/evaluate-disclosure.ts \
  scripts/disclosure-qualification.ts packaging/mac/check-minos.sh \
  server/broker/connector-requests.ts server/broker/file-transfers.ts server/broker/provider-authority.ts \
  server/connectors/composio/account-routing.ts server/connectors/composio/batch-result.ts \
  server/connectors/composio/document-contract.ts server/connectors/composio/field-shapes.ts \
  server/connectors/composio/parameters.ts server/connectors/composio/sensitive-changes.ts \
  server/connectors/connection-permissions.ts \
  server/disclosure/auxiliary-input.ts server/disclosure/model-transfer.ts \
  server/engine/model-tool-result.ts \
  server/security/permission-change.ts server/security/permission-revision.ts server/security/sealed-binary.ts \
  server/security/policy-kernel.mjs server/security/policy-kernel.generated.mjs server/security/policy-kernel.d.mts \
  server/security/policy-kernel.wasm server/security/policy-kernel.sha256 \
  shared/connector-policy-tables.mjs shared/connector-policy-tables.d.mts \
  scripts/build-policy-kernel.mjs scripts/generate-policy-rules.mjs scripts/generate-policy-bridge.mjs scripts/check-formal.mjs \
  scripts/check-decision-tables.mjs scripts/check-policy-kernel-if-present.mjs scripts/policy-rust-toolchain.mjs \
  scripts/verify-policy-kernel.mjs scripts/check-cargo-mutants.mjs formal/decision-tables.json \
  scripts/generate-tool-policy-manifest.mjs scripts/tool-kernel-decisions.ts formal/tool-policy-manifest.json \
  server/security/card-consent.ts tests/policy-kernel-step5-differential.test.ts \
  rust/policy-kernel/src/card_consent.rs rust/policy-kernel/src/browser_review.rs rust/policy-kernel/src/browser_review_domain.rs rust/policy-kernel/src/desktop_commit_gate.rs \
  rust/.cargo/mutants.toml rust/rust-toolchain.toml rust/Cargo.lock rust/Cargo.toml rust/policy-kernel/Cargo.toml \
  rust/policy-kernel/src/host_rules.generated.rs rust/policy-kernel/src/connector_rules.generated.rs rust/policy-kernel/src/card_rules.generated.rs \
  rust/policy-kernel/src/decision_tables.rs rust/policy-kernel/src/bin/decision_tables.rs \
  tests/helpers/quint-itf.ts tests/helpers/quint-replay-drivers.ts tests/quint-trace-replay.test.ts \
  tests/policy-kernel-verdicts-differential.test.ts \
  formal/quint/traces/permission_commit_0.itf.json formal/quint/traces/vault_removal_journal_0.itf.json \
  formal/quint/traces/account_recovery_0.itf.json formal/quint/traces/live_owner_leases_0.itf.json \
  server/security/text-scan.ts \
  server/store/permission-commit.ts server/voice/g2p-shared.mjs server/voice/g2p-shared.d.mts \
  shared/review-json.ts shared/sensitive-changes.ts shared/voice-speech.ts \
  src/features/connections/ConnectionActions.tsx src/features/connections/DisclosurePolicyControl.tsx \
  src/features/connections/SensitiveChanges.tsx src/lib/useFocusReload.ts \
  tests/disclosure.test.ts tests/egress-transport.test.ts tests/round2-security-regressions.test.ts \
  tests/audit-round4-regressions.test.ts tests/audit-round5-regressions.test.ts \
  tests/audit-round6-regressions.test.ts \
  tests/claude-model-transfer.test.ts tests/connector-broker.test.ts \
  tests/fastforward-disclosure.test.ts tests/fastforward-window-inventory.test.ts \
  tests/permission-lifecycle.test.ts tests/permission-ownership.test.ts \
  packaging/guest/alpine-pins.json packaging/guest/alpine-verify.mjs \
  packaging/mac/LauncherProof.swift packaging/mac/node-pin.json packaging/mac/bundle-lib.sh packaging/mac/build-helpers.sh packaging/mac/build-finder-menu.sh packaging/mac/FinderMenu.swift packaging/mac/finder-menu.entitlements packaging/qemu/verify-bundle.mjs \
  packaging/toolchain-pins.json packaging/windows/common.ps1 \
  server/desktop/agent-desktop-parse.ts server/core/delay.ts server/documents/client.ts \
  shared/desktop-guardrails.json shared/paths.mjs shared/paths.d.mts src/lib/useCopyFeedback.ts \
  server/broker/active.ts server/broker/direct-caldav-transport.ts server/broker/direct-mail-transport.ts \
  server/broker/garmin-token.ts server/connectors/composio/constants.ts \
  server/connectors/direct/caldav-url.ts server/connectors/direct/icloud-drive-probe.ts \
  server/connectors/direct/mail-rules.ts server/files/sandbox/local-probe.ts \
  server/guest/build-inputs.mjs server/guest/build-inputs.d.mts \
  server/security/gate-helpers.ts server/security/mcp-tools.ts server/security/mcp-url.ts \
  server/security/release-signing.ts server/security/web-policy-eval.ts server/store/data-dir.ts \
  shared/security-headers.ts src/features/chat/ApprovalCardBody.tsx \
  tests/LauncherProofChecks.swift tests/doc-invariants.test.ts \
  tests/egress-harness.test.ts tests/broker-recovery-and-rpc.test.ts \
  tests/guest-protocol-and-engine.test.ts tests/sandbox-registry-and-boundaries.test.ts \
  tests/ui-voice-visuals-hardening.test.ts \
  .oxlintrc.json knip.json tsconfig.strict-core.json \
  plugins/fastforward/types.ts scripts/check-invariants.ts scripts/quality-ratchet.json \
  server/files/restricted-roots.ts server/models/failure-classification.ts \
  server/models/openrouter-models.ts server/models/stream-errors.ts \
  server/security/same-secret.ts shared/types/policy-primitives.ts \
  tests/static-invariants.test.ts tests/property-invariants.test.ts \
  scripts/permission-ownership-check.ts scripts/security-ast-rules.ts \
  server/models/google-models.ts shared/capabilities.ts shared/consent-registry.ts \
  src/features/chat/approvalPresentation.ts src/features/connections/consentControls.ts \
  tests/connector-plugin-uniformity.test.ts tests/consent-and-voice-parity-ui.test.mjs \
  tests/consent-and-voice-parity.test.ts \
  server/engine/background-model.ts server/engine/compaction.ts \
  server/engine/context-archive.ts tests/context-compaction-and-caching.test.ts \
  plugins/fastforward/core/desktop-observer.ts scripts/win-bridge-contract-check.ts \
  server/broker/linux-desktop.ts server/broker/linux-window-opacity.ts server/broker/win-host-bridge.ts \
  shared/host-platform.ts tests/cross-platform-computer-use.test.ts \
  shared/release-policy.mjs shared/release-policy.d.mts shared/release-signature.mjs shared/release-signature.d.mts \
  server/files/note-inspectors.mjs server/files/binary-inspectors.mjs server/files/office-markup.mjs \
  server/broker/web-policy-owner.ts \
  server/broker/rpc/desktop.ts server/broker/rpc/llm.ts \
  server/broker/rpc/signed-actions.ts server/broker/rpc/vault-and-connectors.ts \
  shared/presentation/themes.mjs shared/presentation/validate.mjs \
  shared/presentation/helpers.mjs shared/presentation/slides-content.mjs \
  shared/presentation/slides-charts.mjs shared/presentation/slides-closing.mjs \
  shared/presentation/markdown.mjs \
  scripts/open-source-invariants.ts tests/open-source-security-invariants.test.ts \
  scripts/pii-guard.mjs scripts/pii-guard.d.mts scripts/install-git-hooks.mjs \
  scripts/check-committed-files.sh \
  .githooks/pre-commit .githooks/pre-push .github/CODEOWNERS \
  .github/actions/build-guest/action.yml .github/actions/restore-macos/action.yml .github/actions/prepare-linux/action.yml \
  scripts/ci-wsl.mjs scripts/ci-codeql.mjs tests/ci-workflows.test.mjs \
  server/store/zip-archive.ts server/store/data-transfer-sanitize.ts \
  server/store/data-transfer.ts tests/export-import.test.ts \
  server/store/data-transfer-limits.ts server/store/data-transfer-notes.ts server/store/transcript-privacy.ts \
  server/security/sandbox-evidence.ts server/disclosure/targets.ts \
  cli/activate-install.mjs cli/release-install.mjs shared/node-support.mjs shared/node-support.d.mts \
  packaging/release-key.pub tests/helpers/release-signing.mjs \
  scripts/sync-installers.mjs scripts/guest-cache-key.mjs scripts/prepare-guest-toolchains.sh \
  scripts/smoke-session.mjs scripts/smoke-wsl-release.mjs scripts/smoke-wsl-image.mjs scripts/frontend-budget.ts \
  tests/restore-safety.test.ts tests/transcript-privacy.test.ts tests/sandbox-evidence.test.ts \
  tests/release-integrity.test.mjs tests/release-qualification.test.mjs tests/recovery-and-retention.test.ts

untracked="$(git ls-files --others --exclude-standard -- server shared src plugins scripts tests packaging cli)"
test -z "$untracked"
