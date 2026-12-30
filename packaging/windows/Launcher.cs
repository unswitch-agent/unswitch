// Unswitch for Windows: dependency-free WinForms system tray launcher.
// Compiled locally on the user's machine with .NET csc.exe (zero SmartScreen prompt).
// Handles Windows DPAPI and recovery over authenticated inherited pipes into
// the managed `Unswitch` WSL 2 distro, verifies loopback readiness
// via `/internal/launcher-pair`, and opens Chromium `--app=` (with default browser fallback).
using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private static readonly string AppDataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Unswitch"
        );
        private static readonly string BinDir = Path.Combine(AppDataDir, "bin");
        private static readonly string LogDir = Path.Combine(AppDataDir, "logs");
        private static readonly string LogFile = Path.Combine(LogDir, "runtime.log");
        private static readonly string DpapiKeyFile = Path.Combine(AppDataDir, "vault.key.dpapi");
        private static readonly string PrefsFile = Path.Combine(AppDataDir, "launcher-prefs.json");
        private static readonly string PairDir = Path.Combine(AppDataDir, "pair");
        private static readonly string PipeName = BuildUserPipeName();

        private static string BuildUserPipeName()
        {
            string sid = WindowsIdentity.GetCurrent().User != null
                ? WindowsIdentity.GetCurrent().User.Value
                : Environment.UserName;
            string safe = Regex.Replace(sid, @"[^A-Za-z0-9_-]", "_");
            return "UnswitchLauncher_" + safe;
        }

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            if (args.Length > 0 && args[0] == "--storage")
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                try { Environment.ExitCode = WinHostBridgeHandler.RunStorageCommand(args); }
                catch (Exception) { Environment.ExitCode = 78; }
                return;
            }
            HandedRequest handed = HandedRequest.FromArguments(args);
            if (handed == null && args.Length > 0 && args[0] == "--send") return;
            bool background = false;
            foreach (string arg in args)
            {
                if (string.Equals(arg, "--background", StringComparison.OrdinalIgnoreCase)) background = true;
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, "Local\\" + PipeName, out createdNew))
            {
                if (!createdNew)
                {
                    // File Explorer starts one of these for each file, and all of them wait for their turn.
                    if (handed != null) SignalExistingInstance("SEND " + handed.ToLine() + "\n", 10000);
                    else if (!background) SignalExistingInstance("OPEN\n", 1500);
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayContext(background, handed));
            }
        }

        private static void SignalExistingInstance(string line, int waitMs)
        {
            try
            {
                using (NamedPipeClientStream client = new NamedPipeClientStream(".", PipeName, PipeDirection.Out))
                {
                    client.Connect(waitMs);
                    byte[] msg = Encoding.UTF8.GetBytes(line);
                    client.Write(msg, 0, msg.Length);
                    client.Flush();
                }
            }
            catch
            {
                // Best effort; existing tray may be closing.
            }
        }
    }
}
