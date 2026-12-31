// Trusted Windows agent-desktop.exe discovery (ACL + reparse-point + canonical PATH prefix),
// Job-Object-confined execution, and exact-match Start Menu app lookup/launch.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private static bool IsPathUnderTrustedPrefix(string rawDir, string rawPrefix)
            {
                try
                {
                    if (string.IsNullOrEmpty(rawDir) || string.IsNullOrEmpty(rawPrefix)) return false;
                    string fullDir = Path.GetFullPath(rawDir.Trim().Trim('"')).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    string fullPrefix = Path.GetFullPath(rawPrefix.Trim().Trim('"')).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    if (string.Equals(fullDir, fullPrefix, StringComparison.OrdinalIgnoreCase)) return true;
                    return fullDir.StartsWith(fullPrefix + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
                }
                catch
                {
                    return false;
                }
            }

            private static bool IsSafeExeFile(string candidate)
            {
                try
                {
                    if (string.IsNullOrEmpty(candidate) || candidate.IndexOf('\0') >= 0) return false;
                    string full = Path.GetFullPath(candidate.Trim());
                    if (!File.Exists(full)) return false;
                    FileAttributes attrs = File.GetAttributes(full);
                    if ((attrs & FileAttributes.Directory) != 0 || (attrs & FileAttributes.ReparsePoint) != 0) return false;
                    string name = Path.GetFileName(full);
                    if (!ValidDesktopBinaryRe.IsMatch(name)) return false;
                    return HasTrustedExecutableAcl(full);
                }
                catch
                {
                    return false;
                }
            }

            private string FindAgentDesktopOnWindows(string overridePath)
            {
                List<string> candidates = new List<string>();
                if (!string.IsNullOrEmpty(overridePath)) candidates.Add(overridePath.Trim());
                string envOverride = Environment.GetEnvironmentVariable("UNSWITCH_AGENT_DESKTOP_PATH");
                if (!string.IsNullOrEmpty(envOverride)) candidates.Add(envOverride.Trim());

                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
                string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);

                if (!string.IsNullOrEmpty(localAppData))
                {
                    candidates.Add(Path.Combine(localAppData, "Unswitch", "bin", "agent-desktop.exe"));
                    candidates.Add(Path.Combine(localAppData, "Programs", "agent-desktop", "agent-desktop.exe"));
                }
                if (!string.IsNullOrEmpty(userProfile))
                {
                    candidates.Add(Path.Combine(userProfile, ".cargo", "bin", "agent-desktop.exe"));
                }
                if (!string.IsNullOrEmpty(progFiles))
                {
                    candidates.Add(Path.Combine(progFiles, "agent-desktop", "agent-desktop.exe"));
                }

                string[] npmRoots = {
                    !string.IsNullOrEmpty(appData) ? Path.Combine(appData, "npm", "node_modules", "agent-desktop") : null,
                    !string.IsNullOrEmpty(localAppData) ? Path.Combine(localAppData, "npm", "node_modules", "agent-desktop") : null,
                    !string.IsNullOrEmpty(progFiles) ? Path.Combine(progFiles, "nodejs", "node_modules", "agent-desktop") : null,
                    @"C:\nvm4w\nodejs\node_modules\agent-desktop",
                };
                string[] adNames = {
                    "agent-desktop.exe",
                    "agent-desktop-win32-x64.exe",
                    "agent-desktop-win32-arm64.exe",
                };
                foreach (string npmRoot in npmRoots)
                {
                    if (string.IsNullOrEmpty(npmRoot)) continue;
                    foreach (string exeName in adNames)
                    {
                        candidates.Add(Path.Combine(npmRoot, "bin", exeName));
                        candidates.Add(Path.Combine(npmRoot, "native", exeName));
                        candidates.Add(Path.Combine(npmRoot, exeName));
                    }
                }

                string[] trustedPrefixes = {
                    progFiles,
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                    localAppData,
                    appData,
                    !string.IsNullOrEmpty(userProfile) ? Path.Combine(userProfile, ".cargo", "bin") : null,
                    @"C:\nvm4w\nodejs",
                };
                string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
                foreach (string rawDir in pathEnv.Split(';'))
                {
                    string dir = rawDir.Trim().Trim('"');
                    if (string.IsNullOrEmpty(dir)) continue;
                    bool trustedDir = false;
                    foreach (string prefix in trustedPrefixes)
                    {
                        if (IsPathUnderTrustedPrefix(dir, prefix))
                        {
                            trustedDir = true;
                            break;
                        }
                    }
                    if (!trustedDir) continue;
                    string canonicalDir;
                    try { canonicalDir = Path.GetFullPath(dir); } catch { continue; }
                    foreach (string exeName in adNames) candidates.Add(Path.Combine(canonicalDir, exeName));
                }

                foreach (string c in candidates)
                {
                    if (IsSafeExeFile(c)) return Path.GetFullPath(c);
                }
                return null;
            }

            private static string QuoteWindowsArg(string arg)
            {
                if (arg.Length == 0) return "\"\"";
                bool needsQuotes = false;
                foreach (char c in arg)
                {
                    if (c == ' ' || c == '\t' || c == '"') { needsQuotes = true; break; }
                }
                if (!needsQuotes) return arg;
                StringBuilder sb = new StringBuilder("\"");
                int backslashes = 0;
                foreach (char c in arg)
                {
                    if (c == '\\')
                    {
                        backslashes++;
                    }
                    else if (c == '"')
                    {
                        sb.Append('\\', backslashes * 2 + 1).Append('"');
                        backslashes = 0;
                    }
                    else
                    {
                        if (backslashes > 0) sb.Append('\\', backslashes);
                        backslashes = 0;
                        sb.Append(c);
                    }
                }
                if (backslashes > 0) sb.Append('\\', backslashes * 2);
                sb.Append('"');
                return sb.ToString();
            }

            private static byte[] ReadStreamCapped(Stream stream, int maxBytes, out bool overflow)
            {
                overflow = false;
                using (MemoryStream ms = new MemoryStream())
                {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = stream.Read(buf, 0, buf.Length)) > 0)
                    {
                        if (ms.Length + n > maxBytes)
                        {
                            overflow = true;
                            break;
                        }
                        ms.Write(buf, 0, n);
                    }
                    return ms.ToArray();
                }
            }

            private static IntPtr CreateKillOnCloseJob(Process proc)
            {
                IntPtr job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return IntPtr.Zero;
                try
                {
                    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | 0x8; // JOB_OBJECT_LIMIT_ACTIVE_PROCESS
                    info.BasicLimitInformation.ActiveProcessLimit = 1;
                    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                    IntPtr ptr = Marshal.AllocHGlobal(size);
                    try
                    {
                        Marshal.StructureToPtr(info, ptr, false);
                        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)size))
                        {
                            CloseHandle(job);
                            return IntPtr.Zero;
                        }
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(ptr);
                    }
                    if (!AssignProcessToJobObject(job, proc.Handle))
                    {
                        CloseHandle(job);
                        return IntPtr.Zero;
                    }
                    return job;
                }
                catch
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
            }

            private static void PopulateScrubbedChildEnv(ProcessStartInfo psi, string exeDir, string tmpDir)
            {
                psi.EnvironmentVariables.Clear();
                string[] safeEnvKeys = {
                    "SystemRoot", "WINDIR", "LOCALAPPDATA", "APPDATA", "USERPROFILE",
                    "PATHEXT", "COMSPEC", "COMPUTERNAME", "USERNAME",
                };
                foreach (string k in safeEnvKeys)
                {
                    string v = Environment.GetEnvironmentVariable(k);
                    if (!string.IsNullOrEmpty(v)) psi.EnvironmentVariables[k] = v;
                }
                string sysDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
                psi.EnvironmentVariables["PATH"] = !string.IsNullOrEmpty(exeDir) ? (sysDir + ";" + exeDir) : sysDir;
                if (!string.IsNullOrEmpty(tmpDir))
                {
                    psi.EnvironmentVariables["TEMP"] = tmpDir;
                    psi.EnvironmentVariables["TMP"] = tmpDir;
                }
            }

            private Dictionary<string, object> ExecAgentDesktop(string reqId, Dictionary<string, object> args)
            {
                string reqOverride = args.ContainsKey("overridePath") ? args["overridePath"] as string : null;
                string exePath = FindAgentDesktopOnWindows(!string.IsNullOrEmpty(reqOverride) ? reqOverride : cachedOverridePath);
                if (string.IsNullOrEmpty(exePath)) throw new InvalidOperationException("agent-desktop.exe was not found on Windows.");

                object[] rawArgs = args.ContainsKey("args") ? args["args"] as object[] : null;
                if (rawArgs == null)
                {
                    System.Collections.ArrayList listArgs = args.ContainsKey("args") ? args["args"] as System.Collections.ArrayList : null;
                    if (listArgs != null) rawArgs = listArgs.ToArray();
                }
                if (rawArgs == null || rawArgs.Length > 64) throw new ArgumentException("Invalid agent-desktop arguments.");
                List<string> quotedArgs = new List<string>(rawArgs.Length);
                foreach (object item in rawArgs)
                {
                    string s = item as string;
                    if (s == null || s.IndexOf('\0') >= 0) throw new ArgumentException("Invalid agent-desktop argument.");
                    quotedArgs.Add(QuoteWindowsArg(s));
                }

                string scope = args.ContainsKey("scope") ? args["scope"] as string : null;
                if (!string.IsNullOrEmpty(scope) && !ValidScopeRe.IsMatch(scope)) throw new ArgumentException("Invalid desktop scope.");
                string session = args.ContainsKey("session") ? args["session"] as string : null;
                if (!string.IsNullOrEmpty(session) && !ValidSessionRe.IsMatch(session)) throw new ArgumentException("Invalid desktop session.");
                string stdinB64 = args.ContainsKey("stdinB64") ? args["stdinB64"] as string : null;
                int timeoutMs = ClampInt(args.ContainsKey("timeoutMs") ? args["timeoutMs"] : null, 15000, 1000, 120000);
                int maxBytes = ClampInt(args.ContainsKey("maxBytes") ? args["maxBytes"] : null, MaxOutputBytes, 4096, MaxOutputBytes);

                string childWorkRoot = Path.Combine(appDataDir, "child-work");
                EnsureOwnerOnlyDir(appDataDir);
                EnsureOwnerOnlyDir(childWorkRoot);
                string homeDir = ScopeWorkDir(scope);
                string tmpDir = Path.Combine(homeDir, "tmp");
                EnsureOwnerOnlyDir(homeDir);
                EnsureOwnerOnlyDir(tmpDir);

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = exePath,
                    Arguments = string.Join(" ", quotedArgs.ToArray()),
                    WorkingDirectory = tmpDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                PopulateScrubbedChildEnv(psi, Path.GetDirectoryName(exePath), tmpDir);
                psi.EnvironmentVariables["AGENT_DESKTOP_HOME"] = homeDir;
                if (!string.IsNullOrEmpty(session)) psi.EnvironmentVariables["AGENT_DESKTOP_SESSION"] = session;

                ActiveDesktopProc tracked = new ActiveDesktopProc { JobHandle = IntPtr.Zero, Scope = scope ?? "" };
                lock (procLock) activeProcs[reqId] = tracked;
                try { return RunToEnd(psi, tracked, stdinB64, timeoutMs, maxBytes, true); }
                finally { lock (procLock) activeProcs.Remove(reqId); }
            }

            /// <summary>Runs a confined program, and returns its exit code and what it wrote.</summary>
            private Dictionary<string, object> RunToEnd(ProcessStartInfo psi, ActiveDesktopProc tracked, string stdinB64, int timeoutMs, int maxBytes, bool desktop)
            {
                System.Threading.Timer timer = null;
                byte[] stdoutBytes = new byte[0];
                byte[] stderrBytes = new byte[0];
                bool outOverflow = false;
                bool errOverflow = false;

                try
                {
                    using (var input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable))
                    using (var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
                    using (var errors = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
                    {
                    Process proc = desktop
                        ? StartDesktopRestricted(psi, tracked, input, output, errors)
                        : StartConfined(psi, tracked, input, output, errors);
                    timer = new System.Threading.Timer(delegate
                    {
                        tracked.TimedOut = true;
                        TerminateDesktopProc(tracked);
                    }, null, timeoutMs, Timeout.Infinite);

                    if (!string.IsNullOrEmpty(stdinB64))
                    {
                        byte[] inputBytes = Convert.FromBase64String(stdinB64);
                        input.Write(inputBytes, 0, inputBytes.Length);
                    }
                    input.Close();

                    SafeWaitSignal outDone = new SafeWaitSignal();
                    SafeWaitSignal errDone = new SafeWaitSignal();
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        try { stdoutBytes = ReadStreamCapped(output, maxBytes, out outOverflow); }
                        catch { }
                        finally
                        {
                            if (outOverflow) TerminateDesktopProc(tracked);
                            outDone.Signal();
                        }
                    });
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        try { stderrBytes = ReadStreamCapped(errors, 64 * 1024, out errOverflow); }
                        catch { }
                        finally { errDone.Signal(); }
                    });

                    proc.WaitForExit(timeoutMs + 2000);
                    outDone.WaitAndRelease(2000);
                    errDone.WaitAndRelease(2000);

                    int code = proc.HasExited ? proc.ExitCode : 1;
                    return new Dictionary<string, object>
                    {
                        { "code", code },
                        { "stdoutB64", Convert.ToBase64String(stdoutBytes) },
                        { "stderrB64", Convert.ToBase64String(stderrBytes) },
                        { "timedOut", tracked.TimedOut },
                    };
                    }
                }
                finally
                {
                    if (timer != null) timer.Dispose();
                    TerminateDesktopProc(tracked);
                    if (tracked.Process != null) tracked.Process.Dispose();
                }
            }

            private void TerminateDesktopProc(ActiveDesktopProc entry)
            {
                if (entry == null) return;
                IntPtr jobToClose = IntPtr.Zero;
                lock (procLock)
                {
                    entry.Cancelled = true;
                    jobToClose = entry.JobHandle;
                    entry.JobHandle = IntPtr.Zero;
                }
                if (jobToClose != IntPtr.Zero)
                {
                    try { CloseHandle(jobToClose); } catch { }
                }
                try { if (entry.Process != null && !entry.Process.HasExited) entry.Process.Kill(); } catch { }
            }

            private void KillActiveDesktopProcs(string reqId, string scope)
            {
                List<ActiveDesktopProc> toKill = new List<ActiveDesktopProc>();
                lock (procLock)
                {
                    foreach (KeyValuePair<string, ActiveDesktopProc> kv in activeProcs)
                    {
                        if (!string.IsNullOrEmpty(reqId) && kv.Key != reqId) continue;
                        if (!string.IsNullOrEmpty(scope) && kv.Value.Scope != scope) continue;
                        toKill.Add(kv.Value);
                    }
                }
                foreach (ActiveDesktopProc entry in toKill)
                {
                    TerminateDesktopProc(entry);
                }
                if (!string.IsNullOrEmpty(scope) && ValidScopeRe.IsMatch(scope))
                {
                    string homeDir = ScopeWorkDir(scope);
                    try
                    {
                        if (Directory.Exists(homeDir) && !HasReparsePointInPath(homeDir))
                        {
                            Directory.Delete(homeDir, true);
                        }
                    }
                    catch { }
                }
            }

            private static bool TryResolveStartMenuApp(string input, out string displayName, out string bundleId, out string exePath)
            {
                displayName = null;
                bundleId = null;
                exePath = null;
                if (string.IsNullOrEmpty(input)) return false;
                string needle = input.Trim();
                if (needle.Length == 0 || needle.Length > 120) return false;
                string stemNeedle = needle.StartsWith("win:", StringComparison.OrdinalIgnoreCase) ? needle.Substring(4) : needle;
                if (stemNeedle.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                {
                    stemNeedle = stemNeedle.Substring(0, stemNeedle.Length - 4);
                }

                string[] roots = {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu), "Programs"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs"),
                };
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return false;
                object shell = null;
                try
                {
                    shell = Activator.CreateInstance(shellType);
                    foreach (string root in roots)
                    {
                        if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
                        string[] links;
                        try { links = Directory.GetFiles(root, "*.lnk", SearchOption.AllDirectories); }
                        catch { continue; }
                        foreach (string lnk in links)
                        {
                            string lnkName = Path.GetFileNameWithoutExtension(lnk);
                            object shortcut = null;
                            try
                            {
                                shortcut = shellType.InvokeMember("CreateShortcut", System.Reflection.BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
                                string target = shortcut != null
                                    ? shortcut.GetType().InvokeMember("TargetPath", System.Reflection.BindingFlags.GetProperty, null, shortcut, null) as string
                                    : null;
                                if (string.IsNullOrEmpty(target) || !target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(target)) continue;
                                if (HasReparsePointInPath(target)) continue;
                                string stem = Path.GetFileNameWithoutExtension(target);
                                if (string.IsNullOrEmpty(stem) || BlockedExeStems.Contains(stem)) continue;
                                // Exact match only on shortcut display name or exe stem (never loose substring match).
                                bool matched =
                                    string.Equals(lnkName, stemNeedle, StringComparison.OrdinalIgnoreCase) ||
                                    string.Equals(stem, stemNeedle, StringComparison.OrdinalIgnoreCase);
                                if (!matched) continue;
                                displayName = lnkName;
                                bundleId = "win:" + Regex.Replace(stem.ToLowerInvariant(), @"[^a-z0-9._-]", "");
                                exePath = Path.GetFullPath(target);
                                return !string.IsNullOrEmpty(bundleId) && ValidLaunchIdRe.IsMatch(bundleId);
                            }
                            catch { }
                            finally
                            {
                                if (shortcut != null && Marshal.IsComObject(shortcut)) Marshal.ReleaseComObject(shortcut);
                            }
                        }
                    }
                }
                finally
                {
                    if (shell != null && Marshal.IsComObject(shell)) Marshal.ReleaseComObject(shell);
                }
                return false;
            }

            private static void LaunchResolvedWindowsApp(string bundleId)
            {
                if (string.IsNullOrEmpty(bundleId) || !ValidLaunchIdRe.IsMatch(bundleId))
                {
                    throw new ArgumentException("Invalid Windows app identifier.");
                }
                string displayName;
                string verifiedId;
                string exePath;
                if (!TryResolveStartMenuApp(bundleId, out displayName, out verifiedId, out exePath) ||
                    !string.Equals(verifiedId, bundleId, StringComparison.OrdinalIgnoreCase) ||
                    string.IsNullOrEmpty(exePath))
                {
                    throw new InvalidOperationException("Windows app could not be verified.");
                }
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = exePath,
                    UseShellExecute = false,
                    WorkingDirectory = Path.GetDirectoryName(exePath),
                };
                PopulateScrubbedChildEnv(psi, Path.GetDirectoryName(exePath), Path.GetTempPath());
                Process.Start(psi);
            }
        }
    }
}
