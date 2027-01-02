// System tray lifecycle, WSL 2 runtime process supervision, DPAPI vault key handoff,
// browser pairing, and bounded owner-ACL single-instance named pipe listener.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed class TrayContext : ApplicationContext
        {
            private const long MaxLogBytes = 5 * 1024 * 1024;
            private readonly NotifyIcon trayIcon;
            private readonly ToolStripMenuItem statusItem;
            private volatile Process wslProcess;
            private Thread pipeThread;
            private volatile bool quitting;
            private int updating;
            private volatile string state = "stopped";
            private int port = 8787;
            private string launcherSecret = "";
            private bool openWhenUp;
            private bool openPlainWhenUp;
            private readonly object logLock = new object();
            private readonly object stdinLock = new object();
            private WinHostBridgeHandler winHostBridge;
            private readonly object handedLock = new object();
            private readonly List<HandedRequest> handedWaiting = new List<HandedRequest>();
            private System.Threading.Timer handedTimer;
            private bool pairHanded;
            private readonly ToolStripMenuItem skillsItem = new ToolStripMenuItem("Run Skill");
            private readonly ToolStripMenuItem shortcutsItem = new ToolStripMenuItem("Keyboard Shortcuts");
            private ToolStripItem screenPartItem;
            private ShortcutWindow shortcuts;
            private bool choosingPart;

            public TrayContext(bool background, HandedRequest handed)
            {
                EnsureOwnerOnlyDir(AppDataDir);
                EnsureOwnerOnlyDir(LogDir);
                openWhenUp = !background;

                Icon icon = LoadAppIcon(AppDataDir) ?? SystemIcons.Application;
                statusItem = new ToolStripMenuItem("Starting...") { Enabled = false };

                ContextMenuStrip menu = new ContextMenuStrip();
                menu.Items.Add("Open Unswitch", null, delegate { OpenAction(); });
                menu.Items.Add("New Window", null, delegate { OpenNewWindowAction(); });
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add(skillsItem);
                screenPartItem = menu.Items.Add("Capture Part of the Screen...", null, delegate { CapturePart(); });
                shortcutsItem.ToolTipText = "Ctrl+Alt+Shift+U runs a skill on the selected text. Ctrl+Alt+Shift+S captures part of the screen.";
                shortcutsItem.Click += delegate { ToggleShortcuts(); };
                menu.Items.Add(shortcutsItem);
                menu.Items.Add(new ToolStripSeparator());
                FillSkills();
                menu.Opening += delegate { FillSkills(); };
                menu.Items.Add("Pair Browser", null, delegate { PairBrowserAction(); });
                menu.Items.Add(statusItem);
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Check for Updates...", null, delegate { CheckUpdates(); });
                menu.Items.Add("Show Log", null, delegate { ShowLog(); });
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Quit Unswitch", null, delegate { Quit(); });

                trayIcon = new NotifyIcon
                {
                    Icon = icon,
                    Text = "Unswitch",
                    ContextMenuStrip = menu,
                    Visible = true,
                };
                trayIcon.DoubleClick += delegate { OpenAction(); };

                if (ShortcutChoice.On) SetShortcuts(true);
                StartPipeListener();
                StartRuntime();
                if (handed != null) CollectHanded(handed);
            }

            private void FillSkills()
            {
                skillsItem.DropDownItems.Clear();
                foreach (KeyValuePair<string, string> skill in FileMenu.Skills)
                {
                    string id = skill.Key;
                    // Without anything to work on. The skill asks for what it needs.
                    skillsItem.DropDownItems.Add(FileMenu.MenuText(skill.Value), null, delegate { StartHanded(new HandedRequest { Skill = id }); });
                }
                if (skillsItem.DropDownItems.Count > 0) skillsItem.DropDownItems.Add(new ToolStripSeparator());
                skillsItem.DropDownItems.Add("All Skills...", null, delegate { StartHanded(new HandedRequest { Choose = true }); });
            }

            private void StartHanded(HandedRequest request)
            {
                CollectHanded(request);
                if (state == "stopped") StartRuntime();
            }

            /// <summary>Off until the person turns them on here.</summary>
            private void ToggleShortcuts()
            {
                bool on = shortcuts == null;
                SetShortcuts(on);
                if (on && shortcuts == null)
                {
                    trayIcon.ShowBalloonTip(8000, "Unswitch", "Another app already uses Ctrl+Alt+Shift+U or Ctrl+Alt+Shift+S.", ToolTipIcon.Warning);
                    return;
                }
                try { ShortcutChoice.On = on; }
                catch (IOException) { NoteLog("could not keep the choice of keyboard shortcuts"); }
                catch (UnauthorizedAccessException) { NoteLog("could not keep the choice of keyboard shortcuts"); }
            }

            private void SetShortcuts(bool on)
            {
                if (shortcuts != null) shortcuts.Dispose();
                shortcuts = on ? ShortcutWindow.Open(PressedShortcut) : null;
                shortcutsItem.Checked = shortcuts != null;
                ((ToolStripMenuItem)screenPartItem).ShortcutKeyDisplayString = shortcuts != null ? "Ctrl+Alt+Shift+S" : "";
                if (on && shortcuts == null) NoteLog("another app uses a keyboard shortcut of Unswitch");
            }

            private void PressedShortcut(int id)
            {
                if (id == ShortcutWindow.ScreenPart)
                {
                    CapturePart();
                    return;
                }
                // The app in front may take a moment to say what is selected.
                Thread reader = new Thread(delegate() { StartHanded(new HandedRequest { Text = WinHostBridgeHandler.SelectedText(), Choose = true }); }) { IsBackground = true };
                reader.Start();
            }

            private void CapturePart()
            {
                if (choosingPart) return;
                choosingPart = true;
                // Not with this menu in the picture.
                System.Windows.Forms.Timer soon = new System.Windows.Forms.Timer { Interval = 250 };
                soon.Tick += delegate
                {
                    soon.Dispose();
                    try
                    {
                        byte[] picture = ScreenPartForm.Ask();
                        if (picture != null) StartHanded(new HandedRequest { Picture = PickedPicture.Keep(picture), Choose = true });
                    }
                    catch (Exception ex) { NoteLog("could not capture a part of the screen: " + ex.GetType().Name); }
                    finally { choosingPart = false; }
                };
                soon.Start();
            }

            private void NoteLog(string text)
            {
                try
                {
                    lock (logLock)
                    {
                        if (File.Exists(LogFile))
                        {
                            FileInfo fi = new FileInfo(LogFile);
                            if (fi.Length >= MaxLogBytes)
                            {
                                string rotated = LogFile + ".1";
                                try
                                {
                                    if (File.Exists(rotated)) File.Delete(rotated);
                                    File.Move(LogFile, rotated);
                                }
                                catch { }
                            }
                        }
                        File.AppendAllText(LogFile, "[launcher] " + text + Environment.NewLine, Encoding.UTF8);
                    }
                }
                catch
                {
                }
            }

            private void UpdateStatus(string nextState, string label)
            {
                state = nextState;
                try
                {
                    if (statusItem.Owner != null && statusItem.Owner.IsHandleCreated)
                    {
                        statusItem.Owner.BeginInvoke((Action)(delegate { statusItem.Text = label; }));
                    }
                    else
                    {
                        statusItem.Text = label;
                    }
                }
                catch
                {
                    statusItem.Text = label;
                }
            }

            /// <summary>A connection brings one line and nothing after it.</summary>
            private static string ReadPipeLineBounded(NamedPipeServerStream server, int maxBytes, int timeoutMs)
            {
                byte[] buf = new byte[maxBytes];
                int total = 0;
                DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
                while (total < maxBytes)
                {
                    int remaining = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                    if (remaining <= 0) break;
                    IAsyncResult ar = server.BeginRead(buf, total, Math.Min(64 * 1024, maxBytes - total), null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(remaining))
                    {
                        try { server.Disconnect(); } catch { }
                        return null;
                    }
                    int read = server.EndRead(ar);
                    if (read <= 0) break;
                    total += read;
                    if (buf[total - 1] == (byte)'\n') break;
                }
                return Encoding.UTF8.GetString(buf, 0, total).Trim();
            }

            private void StartPipeListener()
            {
                pipeThread = new Thread(delegate()
                {
                    while (!quitting)
                    {
                        try
                        {
                            PipeSecurity pipeSec = BuildOwnerOnlyPipeSecurity();
                            using (NamedPipeServerStream server = pipeSec != null
                                ? new NamedPipeServerStream(PipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 256, 256, pipeSec)
                                : new NamedPipeServerStream(PipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
                            {
                                server.WaitForConnection();
                                string cmd = ReadPipeLineBounded(server, HandedRequest.MaxLineBytes, 2000);
                                if (!quitting && cmd == "OPEN")
                                {
                                    HandleSecondLaunch();
                                }
                                else if (!quitting && cmd != null && cmd.StartsWith("SEND ", StringComparison.Ordinal))
                                {
                                    HandedRequest handed = HandedRequest.FromLine(cmd.Substring(5));
                                    if (handed != null) CollectHanded(handed);
                                    if (handed != null && state == "stopped") StartRuntime();
                                }
                            }
                        }
                        catch
                        {
                            Thread.Sleep(250);
                        }
                    }
                })
                { IsBackground = true };
                pipeThread.Start();
            }

            internal static bool IsPortFree(int candidate)
            {
                try
                {
                    TcpListener l4 = new TcpListener(IPAddress.Loopback, candidate);
                    l4.Start();
                    l4.Stop();
                }
                catch
                {
                    return false;
                }
                try
                {
                    if (Socket.OSSupportsIPv6)
                    {
                        TcpListener l6 = new TcpListener(IPAddress.IPv6Loopback, candidate);
                        l6.Start();
                        l6.Stop();
                    }
                }
                catch (SocketException ex)
                {
                    if (ex.SocketErrorCode == SocketError.AddressAlreadyInUse || ex.SocketErrorCode == SocketError.AccessDenied)
                    {
                        return false;
                    }
                }
                catch
                {
                    return false;
                }
                return true;
            }

            private void StartRuntime()
            {
                if (quitting || (wslProcess != null && !wslProcess.HasExited)) return;
                int chosen = -1;
                for (int p = 8787; p <= 8796; p++)
                {
                    if (IsPortFree(p)) { chosen = p; break; }
                }
                if (chosen < 0)
                {
                    UpdateStatus("stopped", "Port unavailable");
                    MessageBox.Show("Ports 8787-8796 are busy on this computer.", "Unswitch", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                port = chosen;
                launcherSecret = RandomHex(32);
                string masterKeyHex;
                try
                {
                    // A missing legacy key means an empty second pipe line. Only the WSL
                    // broker can authorize provisioning after classifying the profile.
                    masterKeyHex = LoadLegacyMasterKeyHex();
                }
                catch (Exception ex)
                {
                    UpdateStatus("stopped", "Vault locked");
                    MessageBox.Show("Could not unlock Windows DPAPI vault key: " + ex.Message, "Unswitch", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }

                UpdateStatus("starting", "Starting...");
                NoteLog("starting Unswitch WSL 2 runtime on port " + port);

                string wslExe = ResolveSystemBinary("wsl.exe");
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = wslExe,
                    Arguments = "-d Unswitch -u unswitch --exec /usr/bin/env UNSWITCH_PORT=" + port + " UNSWITCH_LAUNCHER_SECRET_STDIN=1 UNSWITCH_MASTER_KEY_STDIN=1 UNSWITCH_WIN_HOST_BRIDGE=1 /usr/local/libexec/unswitch-wsl-start",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8,
                };

                WinHostBridgeHandler oldBridge = winHostBridge;
                if (oldBridge != null) oldBridge.Dispose();

                Process proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                WinHostBridgeHandler bridge = new WinHostBridgeHandler(
                    launcherSecret,
                    AppDataDir,
                    delegate(string jsonLine)
                    {
                        lock (stdinLock)
                        {
                            if (wslProcess == proc && !proc.HasExited)
                            {
                                byte[] lineBytes = Encoding.UTF8.GetBytes(jsonLine + "\n");
                                proc.StandardInput.BaseStream.Write(lineBytes, 0, lineBytes.Length);
                                proc.StandardInput.BaseStream.Flush();
                            }
                            else
                            {
                                NoteLog("[win-bridge] reply dropped (runtime inactive)");
                            }
                        }
                    },
                    delegate(string logMsg) { NoteLog("[win-bridge] " + logMsg); }
                );
                bridge.InstallUpdate = delegate(string version) { return InstallUpdate(ResolveSystemBinary(@"WindowsPowerShell\v1.0\powershell.exe"), Path.Combine(BinDir, "unswitch.ps1"), version); };
                winHostBridge = bridge;

                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data == null) return;
                    if (e.Data.StartsWith(WinHostBridgeHandler.FramePrefix, StringComparison.Ordinal))
                    {
                        string payload = e.Data.Substring(WinHostBridgeHandler.FramePrefix.Length);
                        ThreadPool.QueueUserWorkItem(delegate { bridge.HandleLine(payload); });
                        return;
                    }
                    // Discard other output. It may contain credentials or private data.
                };
                // BeginErrorReadLine drains stderr without persisting it.
                proc.Exited += delegate { HandleRuntimeExited(bridge); };
                proc.Start();
                lock (stdinLock)
                {
                    wslProcess = proc;
                    byte[] initBytes = Encoding.UTF8.GetBytes(launcherSecret + "\n" + masterKeyHex + "\n");
                    try
                    {
                        proc.StandardInput.BaseStream.Write(initBytes, 0, initBytes.Length);
                        proc.StandardInput.BaseStream.Flush();
                    }
                    finally { Array.Clear(initBytes, 0, initBytes.Length); }
                }
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();

                new Thread(delegate() { VerifyReadinessLoop(proc); }) { IsBackground = true }.Start();
                // Hosted Browser works without it, only slower, so the app never waits for it.
                new Thread(delegate() { Virtualization.Enable(NoteLog); }) { IsBackground = true }.Start();
            }

            private string CallLauncherPair(bool mint, out bool hasSessions)
            {
                hasSessions = false;
                if (string.IsNullOrEmpty(launcherSecret)) return null;
                try
                {
                    string nonce = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString("x12") + RandomHex(24);
                    string prefix = mint ? "pair" : "check";
                    string proof = HmacSha256Hex(launcherSecret, prefix + ":" + nonce);
                    JavaScriptSerializer json = new JavaScriptSerializer();
                    string body = json.Serialize(new Dictionary<string, object> {
                        { "nonce", nonce },
                        { "proof", proof },
                        { "mint", mint },
                    });

                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/internal/launcher-pair");
                    req.Method = "POST";
                    req.Timeout = 2000;
                    req.AllowAutoRedirect = false;
                    req.Proxy = null;
                    req.ContentType = "application/json";
                    byte[] bytes = Encoding.UTF8.GetBytes(body);
                    req.ContentLength = bytes.Length;
                    using (Stream s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);

                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        if (resp.StatusCode != HttpStatusCode.OK) return null;
                        using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                        {
                            Dictionary<string, object> obj = json.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                            if (obj == null || !obj.ContainsKey("ok") || !(obj["ok"] is bool) || !(bool)obj["ok"]) return null;
                            string replyProof = obj.ContainsKey("proof") ? obj["proof"] as string : null;
                            if (string.IsNullOrEmpty(replyProof)) return null;
                            if (obj.ContainsKey("hasSessions") && obj["hasSessions"] is bool)
                            {
                                hasSessions = (bool)obj["hasSessions"];
                            }
                            if (!mint)
                            {
                                string expected = HmacSha256Hex(launcherSecret, "ok:" + nonce);
                                return ConstantTimeEquals(replyProof, expected) ? "" : null;
                            }
                            string token = obj.ContainsKey("token") ? obj["token"] as string : null;
                            if (string.IsNullOrEmpty(token)) return null;
                            string expectedPair = HmacSha256Hex(launcherSecret, "reply:" + nonce + ":" + token);
                            return ConstantTimeEquals(replyProof, expectedPair) ? token : null;
                        }
                    }
                }
                catch
                {
                    return null;
                }
            }

            /// <summary>
            /// Hands over files. The proof covers their locations, and the one in the answer shows that it comes from the
            /// runtime started here. Null when it does not.
            /// </summary>
            private string CallLauncherFiles(string files)
            {
                if (string.IsNullOrEmpty(launcherSecret)) return null;
                try
                {
                    string nonce = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString("x12") + RandomHex(24);
                    JavaScriptSerializer json = new JavaScriptSerializer();
                    byte[] bytes = Encoding.UTF8.GetBytes(json.Serialize(new Dictionary<string, object> {
                        { "nonce", nonce },
                        { "proof", HmacSha256Hex(launcherSecret, "files:" + nonce + ":" + files) },
                        { "body", files },
                    }));
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/internal/launcher-files");
                    req.Method = "POST";
                    // Looking at files on a slow drive takes a while.
                    req.Timeout = 30000;
                    req.AllowAutoRedirect = false;
                    req.Proxy = null;
                    req.ContentType = "application/json";
                    req.ContentLength = bytes.Length;
                    using (Stream s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        Dictionary<string, object> obj = json.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                        string id = obj != null && obj.ContainsKey("answer") ? obj["answer"] as string : null;
                        string proof = obj != null && obj.ContainsKey("proof") ? obj["proof"] as string : null;
                        if (id == null || proof == null || !Regex.IsMatch(id, "^[a-f0-9]{32}$")) return null;
                        return ConstantTimeEquals(proof, HmacSha256Hex(launcherSecret, "files-ok:" + nonce + ":" + id)) ? id : null;
                    }
                }
                catch (Exception ex)
                {
                    NoteLog("could not hand over files from File Explorer: " + ex.GetType().Name);
                    return null;
                }
            }

            /// <summary>One press in File Explorer arrives as a message for each file, so with files this waits until no more come.</summary>
            private void CollectHanded(HandedRequest request)
            {
                lock (handedLock)
                {
                    request.AddTo(handedWaiting);
                    if (handedTimer == null) handedTimer = new System.Threading.Timer(delegate { SendHanded(); }, null, Timeout.Infinite, Timeout.Infinite);
                    handedTimer.Change(request.Paths.Count > 0 ? 700 : 0, Timeout.Infinite);
                }
            }

            private void SendHanded()
            {
                List<HandedRequest> ready;
                bool pairing;
                lock (handedLock)
                {
                    // Until the runtime is up they wait, and the check for that sends them.
                    if (quitting || state != "running") return;
                    ready = new List<HandedRequest>(handedWaiting);
                    handedWaiting.Clear();
                    pairing = pairHanded;
                    pairHanded = false;
                }
                foreach (HandedRequest request in ready)
                {
                    PickedFiles.Add(request.Paths);
                    string id = CallLauncherFiles(request.ToBody());
                    if (id == null)
                    {
                        // Without the files, but never without any answer to the press.
                        if (pairing) OpenPaired();
                        else OpenPlain();
                        pairing = false;
                        continue;
                    }
                    bool unused;
                    string token = pairing ? CallLauncherPair(true, out unused) : null;
                    pairing = false;
                    LaunchBrowser("http://localhost:" + port + "/#" + (string.IsNullOrEmpty(token) ? "" : "k=" + token + "&") + "f=" + id);
                }
            }

            private void VerifyReadinessLoop(Process proc)
            {
                // Allow time to save and confirm the recovery code and verify the migration.
                DateTime deadline = DateTime.UtcNow.AddMinutes(30);
                while (!quitting && wslProcess == proc && !proc.HasExited)
                {
                    bool hasSessions;
                    if (CallLauncherPair(false, out hasSessions) != null)
                    {
                        UpdateStatus("running", "Running (port " + port + ")");
                        NoteLog("runtime is up and verified");
                        bool files;
                        lock (handedLock)
                        {
                            files = handedWaiting.Count > 0;
                            if (files) pairHanded = openWhenUp && !hasSessions;
                        }
                        // The window with the files takes the place of the one that opens at the start.
                        if (files) SendHanded();
                        else if (openWhenUp)
                        {
                            if (hasSessions) OpenPlain();
                            else OpenPaired();
                        }
                        else if (openPlainWhenUp) OpenPlain();
                        openWhenUp = false;
                        openPlainWhenUp = false;
                        return;
                    }
                    // Keep monitoring a large migration. Never start a second writer.
                    Thread.Sleep(DateTime.UtcNow < deadline ? 400 : 5000);
                }
            }

            private static bool PrefersDefaultBrowser()
            {
                try
                {
                    if (!File.Exists(PrefsFile)) return false;
                    string txt = File.ReadAllText(PrefsFile, Encoding.UTF8);
                    return Regex.IsMatch(txt, "\"browser\"\\s*:\\s*\"default\"", RegexOptions.IgnoreCase);
                }
                catch
                {
                    return false;
                }
            }

            private static string FindChromiumBrowser()
            {
                string[] roots = {
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                };
                string[] rels = {
                    @"Google\Chrome\Application\chrome.exe",
                    @"Microsoft\Edge\Application\msedge.exe",
                    @"BraveSoftware\Brave-Browser\Application\brave.exe",
                    @"Vivaldi\Application\vivaldi.exe",
                };
                foreach (string rel in rels)
                {
                    foreach (string root in roots)
                    {
                        if (string.IsNullOrEmpty(root)) continue;
                        string candidate = Path.Combine(root, rel);
                        if (File.Exists(candidate)) return candidate;
                    }
                }
                return null;
            }

            private static void SweepPairingHandoffs(bool all)
            {
                try
                {
                    if (!Directory.Exists(PairDir)) return;
                    DateTime cutoff = DateTime.UtcNow.AddMinutes(-2);
                    foreach (string file in Directory.GetFiles(PairDir, "pair-*.html"))
                    {
                        try
                        {
                            if (all || File.GetLastWriteTimeUtc(file) <= cutoff) File.Delete(file);
                        }
                        catch { }
                    }
                }
                catch { }
            }

            private static string CreatePairingHandoffFile(string url)
            {
                EnsureOwnerOnlyDir(PairDir);
                SweepPairingHandoffs(false);
                string filePath = Path.Combine(PairDir, "pair-" + RandomHex(16) + ".html");
                string html = "<!doctype html>\n"
                    + "<meta charset=\"utf-8\">\n"
                    + "<meta name=\"referrer\" content=\"no-referrer\">\n"
                    + "<meta http-equiv=\"refresh\" content=\"0;url=" + url.Replace("&", "&amp;") + "\">\n"
                    + "<script>location.replace(\"" + url + "\");</script>\n";
                WriteOwnerOnlyFileAtomic(filePath, Encoding.UTF8.GetBytes(html));
                System.Threading.Timer timer = null;
                timer = new System.Threading.Timer(delegate {
                    try { if (File.Exists(filePath)) File.Delete(filePath); } catch { }
                    try { if (timer != null) timer.Dispose(); } catch { }
                }, null, 30000, Timeout.Infinite);
                return filePath;
            }

            private static void LaunchBrowser(string url)
            {
                if (!Regex.IsMatch(url, "^http://localhost:\\d{4,5}/(#(k=[a-f0-9]{64}(&f=[a-f0-9]{32})?|f=[a-f0-9]{32}))?$")) return;
                bool hasPairingToken = url.Contains("#k=");
                if (hasPairingToken)
                {
                    string handoffPath = CreatePairingHandoffFile(url);
                    string fileUri = new Uri(handoffPath).AbsoluteUri;
                    if (!PrefersDefaultBrowser())
                    {
                        string browser = FindChromiumBrowser();
                        if (browser != null)
                        {
                            Process.Start(new ProcessStartInfo
                            {
                                FileName = browser,
                                Arguments = "\"" + fileUri + "\"",
                                UseShellExecute = false,
                            });
                            return;
                        }
                    }
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = fileUri,
                        UseShellExecute = true,
                    });
                    return;
                }
                if (!PrefersDefaultBrowser())
                {
                    string browser = FindChromiumBrowser();
                    if (browser != null)
                    {
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = browser,
                            Arguments = "--app=" + url,
                            UseShellExecute = false,
                        });
                        return;
                    }
                }
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true,
                });
            }

            private void OpenPaired()
            {
                bool unused;
                string token = CallLauncherPair(true, out unused);
                if (!string.IsNullOrEmpty(token)) LaunchBrowser("http://localhost:" + port + "/#k=" + token);
            }

            private void OpenPlain()
            {
                LaunchBrowser("http://localhost:" + port + "/");
            }

            private void OpenAction()
            {
                if (state == "running")
                {
                    bool hasSessions;
                    if (CallLauncherPair(false, out hasSessions) != null && hasSessions)
                    {
                        OpenPlain();
                    }
                    else
                    {
                        OpenPaired();
                    }
                }
                else
                {
                    openWhenUp = true;
                    if (state == "stopped") StartRuntime();
                }
            }

            private void OpenNewWindowAction()
            {
                if (state == "running") OpenPlain();
                else
                {
                    openPlainWhenUp = true;
                    if (state == "stopped") StartRuntime();
                }
            }

            private void PairBrowserAction()
            {
                if (state == "running") OpenPaired();
                else
                {
                    openWhenUp = true;
                    if (state == "stopped") StartRuntime();
                }
            }

            private void HandleSecondLaunch()
            {
                if (state == "running") OpenPlain();
                else
                {
                    openPlainWhenUp = true;
                    if (state == "stopped") StartRuntime();
                }
            }

            private void HandleRuntimeExited(WinHostBridgeHandler bridge)
            {
                if (bridge != null) bridge.Dispose();
                if (quitting) return;
                UpdateStatus("stopped", "Stopped");
            }

            private void CheckUpdates()
            {
                if (Interlocked.CompareExchange(ref updating, 0, 0) != 0)
                {
                    MessageBox.Show("Unswitch is currently installing an update.", "Unswitch Updates", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                string psScript = Path.Combine(BinDir, "unswitch.ps1");
                if (!File.Exists(psScript)) return;
                new Thread(delegate()
                {
                    try
                    {
                        string psExe = ResolveSystemBinary(@"WindowsPowerShell\v1.0\powershell.exe");
                        Process p = new Process
                        {
                            StartInfo = new ProcessStartInfo
                            {
                                FileName = psExe,
                                Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + psScript + "\" update --check --json",
                                UseShellExecute = false,
                                CreateNoWindow = true,
                                RedirectStandardOutput = true,
                                RedirectStandardError = true,
                            }
                        };
                        StringBuilder stderrBuf = new StringBuilder();
                        p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                        {
                            if (e.Data != null) stderrBuf.AppendLine(e.Data);
                        };
                        p.Start();
                        p.BeginErrorReadLine();
                        string stdout = p.StandardOutput.ReadToEnd();
                        p.WaitForExit(15000);
                        string trimmed = stdout == null ? "" : stdout.Trim();
                        string errText = stderrBuf.ToString().Trim();
                        if (p.ExitCode == 0 && trimmed.Length > 0)
                        {
                            Dictionary<string, object> parsed = null;
                            try
                            {
                                parsed = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(trimmed);
                            }
                            catch
                            {
                                parsed = null;
                            }
                            if (parsed != null &&
                                parsed.ContainsKey("latestVersion") &&
                                parsed.ContainsKey("currentVersion") &&
                                parsed.ContainsKey("updateAvailable"))
                            {
                                string latestVersion = Convert.ToString(parsed["latestVersion"]);
                                string currentVersion = Convert.ToString(parsed["currentVersion"]);
                                bool updateAvailable = Convert.ToBoolean(parsed["updateAvailable"]);
                                if (updateAvailable && Regex.IsMatch(latestVersion, @"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$"))
                                {
                                    DialogResult choice = MessageBox.Show(
                                        "Unswitch " + latestVersion + " is available (current: " + currentVersion + ").\n\nInstall this signed update and restart Unswitch now?",
                                        "Update Available",
                                        MessageBoxButtons.YesNo,
                                        MessageBoxIcon.Information
                                    );
                                    if (choice == DialogResult.Yes)
                                    {
                                        InstallUpdate(psExe, psScript, latestVersion);
                                    }
                                    return;
                                }
                                MessageBox.Show("Unswitch is up to date (" + currentVersion + ").", "Unswitch Updates", MessageBoxButtons.OK, MessageBoxIcon.Information);
                                return;
                            }
                        }
                        string output = (trimmed + "\n" + errText).Trim();
                        if (output.Length == 0) output = "Could not check for updates.";
                        MessageBox.Show(output, "Unswitch Updates", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    catch (Exception ex)
                    {
                        MessageBox.Show("Update check failed: " + ex.Message, "Unswitch Updates", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                }) { IsBackground = true }.Start();
            }

            private bool InstallUpdate(string psExe, string psScript, string version)
            {
                if (!Regex.IsMatch(version, @"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$")) return false;
                if (Interlocked.CompareExchange(ref updating, 1, 0) != 0) return false;
                UpdateStatus(state, "Updating to " + version + "...");
                try
                {
                    Process updater = new Process
                    {
                        StartInfo = new ProcessStartInfo
                        {
                            FileName = psExe,
                            Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + psScript + "\" update --version v" + version + " --from-tray",
                            UseShellExecute = false,
                            CreateNoWindow = false,
                        }
                    };
                    updater.EnableRaisingEvents = true;
                    updater.Exited += delegate
                    {
                        Interlocked.Exchange(ref updating, 0);
                        if (!quitting)
                        {
                            UpdateStatus(state, state == "running" ? "Running on this computer" : (state == "starting" ? "Starting..." : "Stopped"));
                        }
                        updater.Dispose();
                    };
                    updater.Start();
                    return true;
                }
                catch (Exception ex)
                {
                    Interlocked.Exchange(ref updating, 0);
                    UpdateStatus(state, state == "running" ? "Running on this computer" : (state == "starting" ? "Starting..." : "Stopped"));
                    MessageBox.Show("Could not start update: " + ex.Message, "Unswitch Updates", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return false;
                }
            }

            private static void ShowLog()
            {
                if (File.Exists(LogFile))
                {
                    Process.Start(new ProcessStartInfo { FileName = ResolveSystemBinary("notepad.exe"), Arguments = "\"" + LogFile + "\"", UseShellExecute = false });
                }
                else
                {
                    string sysRoot = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";
                    string explorerExe = Path.Combine(sysRoot, "explorer.exe");
                    Process.Start(new ProcessStartInfo { FileName = explorerExe, Arguments = "\"" + LogDir + "\"", UseShellExecute = false });
                }
            }

            private void Quit()
            {
                quitting = true;
                trayIcon.Visible = false;
                if (winHostBridge != null) winHostBridge.Dispose();
                SweepPairingHandoffs(true);
                try
                {
                    lock (stdinLock)
                    {
                        if (wslProcess != null && !wslProcess.HasExited)
                        {
                            try { wslProcess.StandardInput.Close(); } catch { }
                        }
                    }
                    string wslExe = ResolveSystemBinary("wsl.exe");
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = wslExe,
                        Arguments = "-d Unswitch -u unswitch --exec /usr/bin/pkill -TERM -f server/boot.mjs",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                    });
                }
                catch
                {
                }
                try { if (wslProcess != null && !wslProcess.HasExited) wslProcess.WaitForExit(3000); } catch { }
                Application.ExitThread();
            }
        }
    }
}
