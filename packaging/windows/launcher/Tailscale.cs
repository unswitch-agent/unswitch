// Pairing through Tailscale's Windows app. The broker runs in WSL 2, which can neither start Windows programs nor
// listen on this computer's Tailscale address. So the launcher asks Tailscale on its behalf, and has Tailscale pass
// connections on to the broker. They stay encrypted up to the broker, as on macOS and Linux.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private const string TailnetName = @"(?=.{1,253}\z)[a-z0-9][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62})+\.ts\.net\z";
            private static readonly Regex TailnetNameRe = new Regex("^" + TailnetName);
            // All that pairing needs. Nothing else in Tailscale can be read or changed through the bridge.
            private static readonly Regex TailscaleCommandRe = new Regex(
                @"^(status --json\z|up --timeout=[1-9]s\z|cert --cert-file=- --key-file=- --min-validity=168h " + TailnetName + ")");
            private static readonly Regex CertSha256Re = new Regex(@"^[a-f0-9]{64}\z");

            // Only the tests on Windows change this.
            private static string tailscaleFolder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale");

            // Held while forwarding starts, which can take seconds. Dispose does not wait for it.
            private readonly object forwardLock = new object();
            private volatile ActiveDesktopProc forwarder;
            private int forwardedPort;
            private string forwardedName, forwardedCertificate;

            private string FindTailscale()
            {
                string exe = Path.Combine(tailscaleFolder, "tailscale.exe");
                if (!File.Exists(exe)) return null;
                if (HasTrustedExecutableAcl(exe)) return exe;
                log("Tailscale was not used, because other accounts can change its files");
                return null;
            }

            private static ProcessStartInfo TailscaleStart(string exe, string arguments)
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = exe,
                    Arguments = arguments,
                    WorkingDirectory = Path.GetDirectoryName(exe),
                    UseShellExecute = false,
                    CreateNoWindow = true,
                };
                PopulateScrubbedChildEnv(psi, null, Path.GetTempPath());
                // Tailscale reads its own settings from there.
                string programData = Environment.GetEnvironmentVariable("ProgramData");
                if (!string.IsNullOrEmpty(programData)) psi.EnvironmentVariables["ProgramData"] = programData;
                return psi;
            }

            private Dictionary<string, object> ExecTailscale(Dictionary<string, object> args)
            {
                IEnumerable raw = args.ContainsKey("args") ? args["args"] as IEnumerable : null;
                List<string> words = new List<string>();
                if (raw != null) foreach (object word in raw) words.Add(word as string ?? "");
                string command = string.Join(" ", words.ToArray());
                if (!TailscaleCommandRe.IsMatch(command)) throw new ArgumentException("Unsupported Tailscale command.");
                string exe = FindTailscale();
                if (exe == null) throw new InvalidOperationException("Tailscale is not installed.");
                int timeoutMs = ClampInt(args.ContainsKey("timeoutMs") ? args["timeoutMs"] : null, 5000, 1000, 120000);
                return RunToEnd(TailscaleStart(exe, command), new ActiveDesktopProc { Scope = "tailscale" }, null, timeoutMs, 2 * 1024 * 1024, false);
            }

            /// <summary>
            /// Has Tailscale pass connections on a port of this computer's Tailscale address on to the same port of the broker.
            /// It lasts as long as the launcher keeps `tailscale serve` running, so nothing stays behind in Tailscale's settings.
            /// </summary>
            private Dictionary<string, object> ForwardTailscale(Dictionary<string, object> args)
            {
                int port = ClampInt(args.ContainsKey("port") ? args["port"] : null, 0, 0, 65535);
                string name = args.ContainsKey("hostname") ? args["hostname"] as string : null;
                string certificate = args.ContainsKey("certSha256") ? args["certSha256"] as string : null;
                if (port < 1024 || name == null || !TailnetNameRe.IsMatch(name) || certificate == null || !CertSha256Re.IsMatch(certificate))
                    throw new ArgumentException("Invalid Tailscale forwarding request.");
                lock (forwardLock)
                {
                    ActiveDesktopProc current = forwarder;
                    forwardedName = name;
                    forwardedCertificate = certificate;
                    if (current != null && forwardedPort == port && IsRunning(current)) return ForwardState("ready", "");
                    forwarder = null;
                    TerminateDesktopProc(current);

                    string problem = CheckBrokerPort(name, port, certificate);
                    if (problem != null) return ForwardState(problem, "");
                    ActiveDesktopProc next = new ActiveDesktopProc { Scope = "tailscale" };
                    string failure = StartForwarding(next, port);
                    if (failure != null)
                    {
                        forwarder = null;
                        // Tailscale itself already uses this port of its address for something else.
                        return ForwardState(failure.Contains("already exists") ? "port_taken" : "failed", failure);
                    }
                    forwardedPort = port;
                    new Thread(delegate() { KeepForwarding(next, port); }) { IsBackground = true }.Start();
                    log("Tailscale passes connections on to port " + port);
                    return ForwardState("ready", "");
                }
            }

            private static Dictionary<string, object> ForwardState(string state, string detail)
            {
                return new Dictionary<string, object> { { "state", state }, { "detail", detail } };
            }

            private static bool IsRunning(ActiveDesktopProc entry)
            {
                try { return !entry.Cancelled && entry.Process != null && !entry.Process.HasExited; }
                catch (InvalidOperationException) { return false; }
            }

            /// <summary>
            /// Null once the broker answers on this port of Windows, with its own certificate. Another program may hold the
            /// port here although it is free in WSL, and must never be the one that Tailscale opens to other devices.
            /// </summary>
            private static string CheckBrokerPort(string name, int port, string certificate)
            {
                // WSL needs a second or two until a new port of its own answers on Windows.
                DateTime end = DateTime.UtcNow.AddSeconds(8);
                int answers = 0;
                do
                {
                    string seen = null;
                    try
                    {
                        using (TcpClient client = new TcpClient(AddressFamily.InterNetwork))
                        {
                            client.SendTimeout = 2000;
                            client.ReceiveTimeout = 2000;
                            client.Connect(IPAddress.Loopback, port);
                            answers++;
                            RemoteCertificateValidationCallback isBroker = delegate(object sender, X509Certificate shown, X509Chain chain, SslPolicyErrors errors)
                            {
                                if (shown == null) return false;
                                using (SHA256 sha = SHA256.Create())
                                    seen = BitConverter.ToString(sha.ComputeHash(shown.GetRawCertData())).Replace("-", "").ToLowerInvariant();
                                return seen == certificate;
                            };
                            using (SslStream tls = new SslStream(client.GetStream(), false, isBroker))
                                tls.AuthenticateAsClient(name, null, SslProtocols.Tls12, false);
                            return null;
                        }
                    }
                    catch (Exception)
                    {
                        // Not there yet, or not the broker.
                        if (seen != null || answers >= 3) return "port_taken";
                    }
                    Thread.Sleep(250);
                } while (DateTime.UtcNow < end);
                // Windows can also reserve a port without any program listening on it.
                return answers > 0 || !TrayContext.IsPortFree(port) ? "port_taken" : "unreachable";
            }

            /// <summary>Starts `tailscale serve`. Null once it passes connections on, or else what it said.</summary>
            private string StartForwarding(ActiveDesktopProc next, int port)
            {
                // Dispose stops the one it finds here, also while it starts.
                forwarder = next;
                if (disposed) return "Unswitch is closing.";
                string exe = FindTailscale();
                if (exe == null) return "Tailscale is not installed.";
                AnonymousPipeServerStream input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
                AnonymousPipeServerStream output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
                AnonymousPipeServerStream errors = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
                StringBuilder said = new StringBuilder(), complaint = new StringBuilder();
                Process proc;
                try
                {
                    proc = StartConfined(TailscaleStart(exe, "serve --tcp=" + port + " tcp://127.0.0.1:" + port), next, input, output, errors);
                }
                catch (Exception ex)
                {
                    output.Dispose();
                    errors.Dispose();
                    return ex.Message;
                }
                finally { input.Dispose(); }
                Thread saying = Collect(output, said), complaining = Collect(errors, complaint);
                // It announces the address only after Tailscale has accepted it, and then keeps running.
                for (int waited = 0; waited < 10000; waited += 100)
                {
                    lock (said) if (said.Length > 0) return null;
                    if (proc.WaitForExit(100)) break;
                }
                TerminateDesktopProc(next);
                saying.Join(1000);
                complaining.Join(1000);
                lock (complaint)
                {
                    string text = complaint.ToString().Trim();
                    return text.Length > 0 ? text : "Tailscale did not start to pass connections on.";
                }
            }

            private static Thread Collect(Stream from, StringBuilder into)
            {
                Thread reader = new Thread(delegate()
                {
                    byte[] buffer = new byte[1024];
                    try
                    {
                        using (from)
                        {
                            int read;
                            // Keeps reading after that, or the program would wait for room.
                            while ((read = from.Read(buffer, 0, buffer.Length)) > 0)
                                lock (into) if (into.Length < 4096) into.Append(Encoding.UTF8.GetString(buffer, 0, read));
                        }
                    }
                    catch (IOException) { }
                }) { IsBackground = true };
                reader.Start();
                return reader;
            }

            /// <summary>Tailscale ends the command when it restarts itself, for example after an update. Paired phones need it back.</summary>
            private void KeepForwarding(ActiveDesktopProc current, int port)
            {
                int pause = 5000;
                while (true)
                {
                    Stopwatch ran = Stopwatch.StartNew();
                    try { if (current.Process != null) current.Process.WaitForExit(); }
                    catch (InvalidOperationException) { }
                    pause = ran.ElapsedMilliseconds > 60000 ? 5000 : Math.Min(60000, pause * 2);
                    Thread.Sleep(pause);
                    lock (forwardLock)
                    {
                        // Stopped, or replaced by a newer request.
                        if (disposed || forwarder != current) return;
                        // By now, the port may belong to another program.
                        if (CheckBrokerPort(forwardedName, port, forwardedCertificate) != null) continue;
                        ActiveDesktopProc next = new ActiveDesktopProc { Scope = "tailscale" };
                        if (StartForwarding(next, port) == null) log("Tailscale passes connections on again");
                        TerminateDesktopProc(current);
                        current = next;
                    }
                }
            }
        }
    }
}
