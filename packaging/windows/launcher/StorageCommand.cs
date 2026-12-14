// Foreground maintenance for the managed WSL 2 profile. No shell, terminal
// credentials, log files, or desktop-control RPCs are available in this mode.
using System;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            public static int RunStorageCommand(string[] args)
            {
                if (args.Length < 2) return 2;
                string action = args[1];
                int paths = action == "restore" ? 2 :
                    (action == "verify" || action == "backup" || action == "renew") ? 1 :
                    action == "recover" ? 0 : -1;
                if (paths < 0 || args.Length != paths + 2) return 2;
                string command = "-d Unswitch -u unswitch --exec /usr/bin/env --chdir=/opt/unswitch/app/current " +
                    "UNSWITCH_DATA_DIR=/home/unswitch/.local/share/unswitch UNSWITCH_HOME=/opt/unswitch/app " +
                    "UNSWITCH_LAUNCHER_SECRET_STDIN=1 UNSWITCH_WIN_HOST_BRIDGE=1 TSX_DISABLE_CACHE=1 " +
                    "/usr/bin/node --disable-sigusr1 --import tsx/esm server/storage-command.ts " + action;
                for (int i = 2; i < args.Length; i++)
                {
                    string path = args[i];
                    if (!path.StartsWith("/", StringComparison.Ordinal) || path.Length > 4096 ||
                        Regex.IsMatch(path, @"[\p{Cc}""\\]")) return 2;
                    command += " " + QuoteWindowsArg(path);
                }

                EnsureOwnerOnlyDir(AppDataDir);
                ProcessStartInfo info = new ProcessStartInfo
                {
                    FileName = ResolveSystemBinary("wsl.exe"),
                    Arguments = command,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8,
                };
                info.EnvironmentVariables.Remove("WSLENV");
                string secret = RandomHex(32);
                using (Process proc = new Process { StartInfo = info })
                {
                    Action<string> send = delegate(string json)
                    {
                        byte[] line = Encoding.UTF8.GetBytes(json + "\n");
                        try
                        {
                            proc.StandardInput.BaseStream.Write(line, 0, line.Length);
                            proc.StandardInput.BaseStream.Flush();
                        }
                        finally { Array.Clear(line, 0, line.Length); }
                    };
                    using (WinHostBridgeHandler bridge = new WinHostBridgeHandler(secret, AppDataDir, send,
                        delegate { /* Maintenance emits only a fixed exit status. */ }) { storageOnly = true })
                    {
                        proc.Start();
                        proc.BeginErrorReadLine();
                        send(secret);
                        string line;
                        while ((line = proc.StandardOutput.ReadLine()) != null)
                        {
                            if (line.StartsWith(FramePrefix, StringComparison.Ordinal))
                                bridge.HandleLine(line.Substring(FramePrefix.Length));
                        }
                        proc.WaitForExit();
                        return proc.ExitCode;
                    }
                }
            }
        }
    }
}
