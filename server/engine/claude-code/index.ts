// Claude Code provider registration and public exports.

import { registerModelProvider } from "../../core/providers.ts";
import { signInSettled } from "../renewal.ts";
import {
  claudeCodeModels,
  claudeCodeProviderInfo,
  claudeCodeStatus,
  isClaudeCodeLinked,
  signOutClaudeCode,
  startClaudeCodeSignIn,
  syncClaudeCodeLinkedFromBroker,
  unlinkClaudeCode,
  verifyClaudeCode,
} from "./auth.ts";
import { clearRunFiles, forgetAllClaudeSessions } from "./cli.ts";
import { claudeCodeMcp } from "./mcp-server.ts";
import { completeClaudeCode, runClaudeCode, runClaudeCodeTurn } from "./runner.ts";

export {
  claudeCodeMcp,
  claudeCodeModels,
  claudeCodeStatus,
  clearRunFiles,
  forgetAllClaudeSessions,
  isClaudeCodeLinked,
  runClaudeCode,
  completeClaudeCode,
  verifyClaudeCode,
  signOutClaudeCode,
  syncClaudeCodeLinkedFromBroker,
  unlinkClaudeCode,
};

/** Registers Claude Code as a model provider on the central provider registry. */
export function registerClaudeCodeProvider(): void {
  registerModelProvider({
    id: "claude-code",
    displayName: "Claude Code",
    order: 1,
    listInfo: claudeCodeProviderInfo,
    allModels: claudeCodeModels,
    modelInfo: (modelId) => claudeCodeModels().find((m) => m.id === modelId) ?? { provider: "claude-code", id: modelId, name: `Claude ${modelId}` },
    verify: (modelId) => verifyClaudeCode(modelId),
    removeKey: async () => {
      signInSettled("claude-code");
      await signOutClaudeCode();
    },
    completeOnce: completeClaudeCode,
    runTurn: runClaudeCodeTurn,
    signIn: { start: startClaudeCodeSignIn },
  });
}
