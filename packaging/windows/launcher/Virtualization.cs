// Hardware virtualization for the virtual machines inside WSL 2: Hosted Browser and the code sandbox.
// WSL starts without it. Its kernel has KVM as modules that nothing loads, and no service gives /dev/kvm to a user.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        internal static class Virtualization
        {
            // Every distribution shares this device, so it gets the mode that systemd gives it by default. A PC without
            // nested virtualization (ARM, Windows 10, or turned off in .wslconfig) has no device, and exits with 3.
            private const string Script =
                "export PATH=/usr/sbin:/usr/bin:/sbin:/bin\n" +
                "if [ ! -c /dev/kvm ]; then modprobe kvm_intel || modprobe kvm_amd; fi >/dev/null 2>&1\n" +
                "[ -c /dev/kvm ] || exit 3\n" +
                "chmod 0666 /dev/kvm\n";

            internal static void Enable(Action<string> log)
            {
                ProcessStartInfo info = new ProcessStartInfo
                {
                    FileName = ResolveSystemBinary("wsl.exe"),
                    Arguments = "-d Unswitch -u root --exec /bin/sh -s",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                info.EnvironmentVariables.Remove("WSLENV");
                try
                {
                    using (Process proc = new Process { StartInfo = info })
                    {
                        proc.Start();
                        proc.BeginOutputReadLine();
                        proc.BeginErrorReadLine();
                        byte[] input = new UTF8Encoding(false).GetBytes(Script);
                        using (Stream stdin = proc.StandardInput.BaseStream) stdin.Write(input, 0, input.Length);
                        if (!proc.WaitForExit(60000))
                        {
                            try { proc.Kill(); } catch (InvalidOperationException) { /* It has just exited. */ }
                            log("hardware virtualization: no answer from WSL");
                            return;
                        }
                        log("hardware virtualization: " + (proc.ExitCode == 0 ? "on" : proc.ExitCode == 3 ? "not available" : "exit " + proc.ExitCode));
                    }
                }
                catch (Win32Exception ex) { log("hardware virtualization: " + ex.Message); }
                catch (IOException ex) { log("hardware virtualization: " + ex.Message); }
                catch (InvalidOperationException ex) { log("hardware virtualization: " + ex.Message); }
            }
        }
    }
}
