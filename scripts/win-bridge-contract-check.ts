import fs from "node:fs";
import path from "node:path";
import desktopGuardrails from "../shared/desktop-guardrails.json" with { type: "json" };
import { desktopScope, isDesktopScope } from "../server/broker/desktop-state.ts";

export interface WinBridgeContractViolation {
  rule: "win-bridge-contract";
  file: string;
  line?: number;
  message: string;
}

function lineNumberAt(text: string, index: number): number {
  return text.slice(0, Math.max(0, index)).split("\n").length;
}

function extractRegexLiteral(csSource: string, name: string): { pattern: string; line: number } | null {
  const re = new RegExp(`Regex\\s+${name}\\s*=\\s*new\\s+Regex\\((@"([^"]+)"|"((?:\\\\.|[^"\\\\])*)")`);
  const m = re.exec(csSource);
  if (!m) return null;
  const verbatim = m[2];
  const escaped = m[3];
  const pattern = verbatim !== undefined ? verbatim : (escaped ?? "").replace(/\\\\/g, "\\");
  return { pattern, line: lineNumberAt(csSource, m.index) };
}

/** Collects `packaging/windows/Launcher.cs` plus all modular `packaging/windows/launcher/*.cs` sources. */
export function readWindowsLauncherSources(rootDir: string): { combined: string; files: string[] } | null {
  const winDir = path.join(rootDir, "packaging", "windows");
  const entryAbs = path.join(winDir, "Launcher.cs");
  if (!fs.existsSync(entryAbs)) return null;
  const files: string[] = [entryAbs];
  const partsDir = path.join(winDir, "launcher");
  if (fs.existsSync(partsDir)) {
    for (const name of fs.readdirSync(partsDir).filter((f) => f.endsWith(".cs")).sort()) {
      files.push(path.join(partsDir, name));
    }
  }
  const combined = files.map((f) => `// === ${path.relative(rootDir, f)} ===\n${fs.readFileSync(f, "utf8")}`).join("\n");
  return { combined, files };
}

/**
 * Enforces cross-language contract invariants between TypeScript (`WinHostBridge`, `DesktopAuthority`,
 * `shared/desktop-guardrails.json`) and C# (`packaging/windows/Launcher.cs` + `launcher/*.cs`)
 * so prefix, op names, scope/session regexes, blocklists, ACL/UI-Automation guards, focus ordering,
 * and MAX_PATH-safe scoped workdirs cannot drift apart.
 */
export function checkWinBridgeContract(rootDir: string): WinBridgeContractViolation[] {
  const launcherRel = "packaging/windows/Launcher.cs";
  const bridgeRel = "server/broker/win-host-bridge.ts";
  const bridgeAbs = path.join(rootDir, bridgeRel);
  const loaded = readWindowsLauncherSources(rootDir);
  if (!loaded || !fs.existsSync(bridgeAbs)) return [];

  const cs = loaded.combined;
  const ts = fs.readFileSync(bridgeAbs, "utf8");
  const violations: WinBridgeContractViolation[] = [];

  // 1. Frame prefix parity
  const csPrefixMatch = /const\s+string\s+FramePrefix\s*=\s*"([^"]+)"/.exec(cs);
  const tsPrefixMatch = /WIN_HOST_PREFIX\s*=\s*"([^"]+)"/.exec(ts);
  if (!csPrefixMatch || !tsPrefixMatch || csPrefixMatch[1] !== tsPrefixMatch[1]) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      line: csPrefixMatch ? lineNumberAt(cs, csPrefixMatch.index) : undefined,
      message: `FramePrefix mismatch between Windows launcher (${csPrefixMatch?.[1] ?? "missing"}) and ${bridgeRel} (${tsPrefixMatch?.[1] ?? "missing"}).`,
    });
  }

  // 2. Bidirectional op parity between WinHostBridge.call("<op>") and C# `op == "<op>"`
  const tsOps = new Map<string, number>();
  for (const m of ts.matchAll(/this\.call\(\s*"([a-z0-9_]+)"/g)) {
    const op = m[1]!;
    if (!tsOps.has(op)) tsOps.set(op, lineNumberAt(ts, m.index ?? 0));
  }
  const csOps = new Map<string, number>();
  for (const m of cs.matchAll(/\bop\s*==\s*"([a-z0-9_]+)"/g)) {
    const op = m[1]!;
    if (!csOps.has(op)) csOps.set(op, lineNumberAt(cs, m.index ?? 0));
  }
  for (const [op, line] of tsOps) {
    if (!csOps.has(op)) {
      violations.push({
        rule: "win-bridge-contract",
        file: bridgeRel,
        line,
        message: `WinHostBridge calls "${op}" but Windows launcher has no handler for op == "${op}".`,
      });
    }
  }
  for (const [op, line] of csOps) {
    if (op === "ping") continue;
    if (!tsOps.has(op)) {
      violations.push({
        rule: "win-bridge-contract",
        file: launcherRel,
        line,
        message: `Windows launcher handles op == "${op}" but WinHostBridge never calls "${op}".`,
      });
    }
  }

  // 3. Desktop scope regex parity with server/broker/desktop-state.ts (101-char `<sha256>-<uuid>`)
  const scopeInfo = extractRegexLiteral(cs, "ValidScopeRe");
  if (!scopeInfo) {
    violations.push({ rule: "win-bridge-contract", file: launcherRel, message: "Missing ValidScopeRe in Windows launcher." });
  } else {
    let scopeRe: RegExp | null = null;
    try {
      scopeRe = new RegExp(scopeInfo.pattern);
    } catch (err) {
      violations.push({
        rule: "win-bridge-contract",
        file: launcherRel,
        line: scopeInfo.line,
        message: `Invalid ValidScopeRe pattern in Windows launcher: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (scopeRe) {
      const realSamples = [desktopScope("observer"), desktopScope("chat-123")];
      for (const sample of realSamples) {
        if (!isDesktopScope(sample) || !scopeRe.test(sample)) {
          violations.push({
            rule: "win-bridge-contract",
            file: launcherRel,
            line: scopeInfo.line,
            message: `Windows launcher ValidScopeRe (${scopeInfo.pattern}) must accept real desktopScope() tokens like "${sample}".`,
          });
        }
      }
      for (const bad of ["", "short", "../evil", "A".repeat(101)]) {
        if (scopeRe.test(bad)) {
          violations.push({
            rule: "win-bridge-contract",
            file: launcherRel,
            line: scopeInfo.line,
            message: `Windows launcher ValidScopeRe (${scopeInfo.pattern}) must reject invalid scope "${bad}".`,
          });
        }
      }
    }
  }

  // 4. Desktop session regex parity with server/broker/desktop-command.ts
  const sessionInfo = extractRegexLiteral(cs, "ValidSessionRe");
  if (!sessionInfo) {
    violations.push({ rule: "win-bridge-contract", file: launcherRel, message: "Missing ValidSessionRe in Windows launcher." });
  } else {
    let sessionRe: RegExp | null = null;
    try {
      sessionRe = new RegExp(sessionInfo.pattern);
    } catch (err) {
      violations.push({
        rule: "win-bridge-contract",
        file: launcherRel,
        line: sessionInfo.line,
        message: `Invalid ValidSessionRe pattern in Windows launcher: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (sessionRe) {
      for (const good of ["s1", "a".repeat(120)]) {
        if (!sessionRe.test(good)) {
          violations.push({
            rule: "win-bridge-contract",
            file: launcherRel,
            line: sessionInfo.line,
            message: `Windows launcher ValidSessionRe (${sessionInfo.pattern}) must accept valid session ID "${good}".`,
          });
        }
      }
      for (const bad of ["", "-leading", "a".repeat(121), "a/b"]) {
        if (sessionRe.test(bad)) {
          violations.push({
            rule: "win-bridge-contract",
            file: launcherRel,
            line: sessionInfo.line,
            message: `Windows launcher ValidSessionRe (${sessionInfo.pattern}) must reject invalid session ID "${bad}".`,
          });
        }
      }
    }
  }

  // 5. Launcher process startup ordering, non-stealing hotkey order, and hashed workdirs
  const procIdx = cs.indexOf("wslProcess = proc;");
  const beginOutIdx = cs.indexOf("proc.BeginOutputReadLine();");
  if (procIdx === -1 || beginOutIdx === -1 || procIdx > beginOutIdx) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      message: "Windows launcher must assign `wslProcess = proc;` before `proc.BeginOutputReadLine();`.",
    });
  }

  const hotkeyMsgIdx = cs.indexOf("msg.message == 0x0312");
  const sendHotkeyIdx = cs.indexOf('SendEvent("fastforward_hotkey"');
  if (hotkeyMsgIdx === -1 || sendHotkeyIdx === -1 || sendHotkeyIdx < hotkeyMsgIdx) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      message: 'Windows launcher must emit `SendEvent("fastforward_hotkey", ...)` inside hotkey message loop.',
    });
  } else if (cs.slice(hotkeyMsgIdx, sendHotkeyIdx).includes("FocusUnswitchBrowserWindow")) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      line: lineNumberAt(cs, hotkeyMsgIdx),
      message: "Windows launcher must not focus Unswitch before sending fastforward_hotkey (breaks active-window capture).",
    });
  }

  const rawScopeDirMatch = /"ad-"\s*\+\s*scope\b/.exec(cs);
  if (rawScopeDirMatch) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      line: lineNumberAt(cs, rawScopeDirMatch.index),
      message: 'Windows launcher must hash long desktop scopes (`ScopeWorkDir(scope)`) instead of using raw `"ad-" + scope`.',
    });
  }

  // 6. Native Windows overlay must stay non-activating, click-through, and capture-excluded,
  //    and finding and focusing the Unswitch window must ignore Unswitch.exe's own PID without ASFW_ANY.
  if (!cs.includes("0x08000000") || !cs.includes("0x00000020") || !cs.includes("WDA_EXCLUDEFROMCAPTURE")) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      message: "Windows launcher native overlay must apply WS_EX_NOACTIVATE, WS_EX_TRANSPARENT, and WDA_EXCLUDEFROMCAPTURE.",
    });
  }
  const focusIdx = cs.indexOf("IntPtr FindUnswitchBrowserWindow()");
  const focusSlice = focusIdx >= 0 ? cs.slice(focusIdx, focusIdx + 1400) : "";
  if (!focusSlice.includes("pid == currentPid") || focusSlice.includes("AllowSetForegroundWindow")) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      line: focusIdx >= 0 ? lineNumberAt(cs, focusIdx) : undefined,
      message: "Windows launcher FocusUnswitchBrowserWindow must skip Unswitch.exe's own PID and never call AllowSetForegroundWindow(ASFW_ANY).",
    });
  }

  // 7. Native window opacity must restore 100% on hardware Escape and bridge disposal.
  const escapeIdx = cs.indexOf("EscapeHookCallback(");
  const escapeSlice = escapeIdx >= 0 ? cs.slice(escapeIdx, escapeIdx + 900) : "";
  const disposeMatches = [...cs.matchAll(/public void Dispose\(\)/g)];
  const bridgeDisposeRestoresOpacity = disposeMatches.some((m) =>
    cs.slice(m.index ?? 0, (m.index ?? 0) + 500).includes("SetUnswitchWindowOpacity(1.0)"),
  );
  if (!cs.includes("SetLayeredWindowAttributes") || !escapeSlice.includes("SetUnswitchWindowOpacity(1.0)") || !bridgeDisposeRestoresOpacity) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      message: "Windows launcher must use SetLayeredWindowAttributes and restore SetUnswitchWindowOpacity(1.0) in EscapeHookCallback and Dispose().",
    });
  }

  // 8. Canonical BlockedExeStems & CardRunRe parity with shared/desktop-guardrails.json
  const blockedBlockMatch = /BlockedExeStems\s*=\s*new\s+HashSet<string>\([^)]*\)\s*\{([\s\S]*?)\};/.exec(cs);
  if (!blockedBlockMatch) {
    violations.push({ rule: "win-bridge-contract", file: launcherRel, message: "Missing BlockedExeStems set in Windows launcher." });
  } else {
    const csStems = new Set([...blockedBlockMatch[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!.toLowerCase()));
    const missingStems = desktopGuardrails.windowsBlockedExeStems.filter((s) => !csStems.has(s.toLowerCase()));
    if (missingStems.length > 0) {
      violations.push({
        rule: "win-bridge-contract",
        file: launcherRel,
        line: lineNumberAt(cs, blockedBlockMatch.index),
        message: `Windows launcher BlockedExeStems is missing canonical stems from shared/desktop-guardrails.json: ${missingStems.join(", ")}`,
      });
    }
  }
  const cardInfo = extractRegexLiteral(cs, "CardRunRe");
  if (!cardInfo || cardInfo.pattern !== desktopGuardrails.cardNumberPattern) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      line: cardInfo?.line,
      message: `Windows launcher CardRunRe must match shared/desktop-guardrails.json cardNumberPattern (${desktopGuardrails.cardNumberPattern}).`,
    });
  }

  // 9. Windows security invariants: Escape event before ready signal, owner-only pipe ACL,
  //    NTFS ACL check, canonical PATH prefix check, Job Object, UIA password check, Z-order masking,
  //    host-authoritative capture_window gate, and SafeWaitSignal (no ManualResetEvent timeout dispose races).
  const startEscapeIdx = cs.indexOf("private bool StartEscapeWatch()");
  const startEscapeSlice = startEscapeIdx >= 0 ? cs.slice(startEscapeIdx, startEscapeIdx + 1800) : "";
  const emitReadyIdx = startEscapeSlice.indexOf('SendEvent("hardware_escape_state"');
  const signalReadyIdx = startEscapeSlice.indexOf("readySignal.Signal()");
  if (emitReadyIdx === -1 || signalReadyIdx === -1 || emitReadyIdx > signalReadyIdx) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      message: 'StartEscapeWatch must emit SendEvent("hardware_escape_state", ...) before calling readySignal.Signal().',
    });
  }

  const requiredSecuritySymbols: Array<[string, string]> = [
    ["BuildOwnerOnlyPipeSecurity", "named pipe must enforce owner-only PipeSecurity"],
    ["ReadPipeLineBounded", "named pipe listener must use bounded/timed reads"],
    ["HasTrustedExecutableAcl", "IsSafeExeFile must verify NTFS ACLs and reject reparse points"],
    ["IsPathUnderTrustedPrefix", "PATH search must canonicalize with trailing separator before StartsWith"],
    ["CreateKillOnCloseJob", "agent-desktop.exe must be assigned to a KILL_ON_JOB_CLOSE Job Object"],
    ["IsUiaFocusedElementPassword", "observation must check Windows UI Automation IsPasswordProperty (fail closed)"],
    ["CollectOverlappingHigherZRects", "window capture must mask higher-Z overlapping windows"],
    ["ResolveWindowExeStem", "foreground inspection must resolve UWP child process under ApplicationFrameHost"],
    ["observation-not-active", "capture_window must refuse capture when observation watch is inactive"],
  ];
  for (const [symbol, reason] of requiredSecuritySymbols) {
    if (!cs.includes(symbol)) {
      violations.push({
        rule: "win-bridge-contract",
        file: launcherRel,
        message: `Windows launcher missing ${symbol}: ${reason}.`,
      });
    }
  }

  const csOutsideSafeWaitSignal = cs.replace(/private sealed class SafeWaitSignal[\s\S]*?\n        \}/, "");
  if (/\bnew\s+ManualResetEvent\b/.test(csOutsideSafeWaitSignal)) {
    violations.push({
      rule: "win-bridge-contract",
      file: launcherRel,
      message: "Windows launcher must use SafeWaitSignal instead of raw ManualResetEvent to avoid timeout Dispose() races.",
    });
  }

  return violations;
}
