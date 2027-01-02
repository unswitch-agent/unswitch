// Authenticated WinHostBridgeHandler core: HMAC framing, op dispatch, canonical blocklists,
// secret/card scrubbing, and Win32 interop declarations.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler : IDisposable
        {
            public const string FramePrefix = "__UNSWITCH_WIN_HOST__ ";
            private const int MaxJsonLength = 32 * 1024 * 1024;
            private const int MaxOutputBytes = 16 * 1024 * 1024;

            private static readonly Regex ValidScopeRe = new Regex("^[a-f0-9]{64}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$");
            private static readonly Regex ValidSessionRe = new Regex("^[A-Za-z0-9_.:][A-Za-z0-9_.:-]{0,119}$");
            private static readonly Regex ValidDesktopBinaryRe = new Regex("^agent-desktop(-win32-(x64|arm64))?\\.exe$", RegexOptions.IgnoreCase);
            private static readonly Regex ValidLaunchIdRe = new Regex("^win:[a-z0-9._-]{1,80}$");

            // Must match `windowsBlockedExeStems` in `shared/desktop-guardrails.json`
            // (enforced by scripts/win-bridge-contract-check.ts).
            private static readonly HashSet<string> BlockedExeStems = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "cmd", "powershell", "powershell_ise", "pwsh", "wt", "windowsterminal",
                "conhost", "openconsole", "wsl", "wslhost",
                "bash", "sh", "zsh", "git-bash", "mintty", "putty",
                "alacritty", "wezterm-gui", "wezterm", "kitty", "tabby", "cmder", "conemu", "conemu64", "mobaxterm",
                "taskmgr", "regedit", "reg", "mmc", "secpol", "gpedit", "systemsettings", "control",
                "consent", "credentialuibroker", "mstsc",
                "mshta", "wscript", "cscript", "rundll32", "msiexec", "schtasks", "certutil",
                "1password", "bitwarden", "keepassxc", "keepass", "lastpass", "dashlane",
                "protonpass", "enpass", "nordpass", "roboform", "unswitch",
            };

            private static readonly HashSet<string> VerifiedBrowserExeStems = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "chrome", "msedge", "brave", "vivaldi", "firefox", "opera", "arc", "zen", "chromium",
            };

            // Card pattern matches `cardNumberPattern` in `shared/desktop-guardrails.json`.
            private static readonly Regex CardRunRe = new Regex(@"\b\d(?:[ -]?\d){12,18}\b");
            private static readonly Regex[] SecretTokenRes = new Regex[]
            {
                new Regex(@"\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,})\b"),
                new Regex(@"\b(?:gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"),
                new Regex(@"\b(?:AKIA[0-9A-Z]{16})\b"),
                new Regex(@"\b(?:AIza[0-9A-Za-z_-]{35})\b"),
                new Regex(@"\b(?:xox[baprs]-[0-9A-Za-z-]{10,})\b"),
                new Regex(@"\b(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b"),
                new Regex(@"\bBearer\s+[A-Za-z0-9._~+/=-]{20,}", RegexOptions.IgnoreCase),
            };

            private readonly string secret;
            private readonly string appDataDir;
            private readonly Action<string> writeLine;
            private readonly Action<string> log;
            private readonly object procLock = new object();
            private readonly Dictionary<string, ActiveDesktopProc> activeProcs = new Dictionary<string, ActiveDesktopProc>();
            private readonly object escapeLock = new object();
            private readonly LowLevelKeyboardProc hookProcDelegate;
            private readonly LowLevelMouseProc obsMouseHookDelegate;
            private readonly LowLevelKeyboardProc obsKeyboardHookDelegate;
            private Thread escapeThread;
            private uint escapeThreadId;
            private IntPtr hookHandle = IntPtr.Zero;
            private readonly object hotkeyLock = new object();
            private Thread hotkeyThread;
            private uint hotkeyThreadId;
            private readonly object obsLock = new object();
            private Thread obsHookThread;
            private uint obsHookThreadId;
            private IntPtr obsMouseHookHandle = IntPtr.Zero;
            private IntPtr obsKeyHookHandle = IntPtr.Zero;
            private Thread obsWorkerThread;
            private volatile bool obsActive;
            private volatile bool obsShareTyped;
            private long obsStartedAtMs;
            private readonly HashSet<string> obsExtraBlocked = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            private int[] obsOwnPorts = new int[] { 8787, 5173 };
            private readonly object obsQueueLock = new object();
            private readonly Queue<ObsInputItem> obsQueue = new Queue<ObsInputItem>();
            private readonly AutoResetEvent obsQueueSignal = new AutoResetEvent(false);
            private readonly object opacityLock = new object();
            private readonly Dictionary<IntPtr, int> dimmedWindows = new Dictionary<IntPtr, int>();
            private WindowsOverlayManager overlayManager;
            private volatile string cachedOverridePath;
            private int eventSeq;
            private volatile bool disposed;
            private bool storageOnly;

            private sealed class ObsInputItem
            {
                public int Kind; // 1 = mouse, 2 = key, 3 = stop
                public bool IsRight;
                public int X;
                public int Y;
                public int VkCode;
                public int ScanCode;
                public bool Shift;
                public bool Ctrl;
                public bool Alt;
                public long Tick;
            }

            private sealed class ActiveDesktopProc
            {
                public Process Process;
                public IntPtr JobHandle;
                public string Scope;
                public bool Cancelled;
                public volatile bool TimedOut;
            }

            private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
            private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
            private delegate bool EnumChildProc(IntPtr hWnd, IntPtr lParam);
            private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

            [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
            private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

            [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
            private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

            [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool UnhookWindowsHookEx(IntPtr hhk);

            [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
            private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

            [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
            private static extern IntPtr GetModuleHandle(string lpModuleName);

            [DllImport("kernel32.dll")]
            private static extern uint GetCurrentThreadId();

            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool CloseHandle(IntPtr hObject);

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool PostThreadMessage(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);

            private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
            private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
            private const uint SWP_NOSIZE = 0x0001;
            private const uint SWP_NOMOVE = 0x0002;
            private const uint SWP_NOACTIVATE = 0x0010;
            private const uint SWP_SHOWWINDOW = 0x0040;
            private const int GWL_STYLE = -16;
            private const int GWL_EXSTYLE = -20;
            private const int WS_EX_LAYERED = 0x00080000;
            private const uint LWA_ALPHA = 0x00000002;
            private const int ES_PASSWORD = 0x0020;
            private const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
            private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
            private const int DWMWA_CLOAKED = 14;
            private const uint GW_HWNDPREV = 3;
            private const uint FLASHW_ALL = 3;
            private const uint FLASHW_TIMERNOFG = 12;
            private const int JobObjectExtendedLimitInformation = 9;
            private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

            [StructLayout(LayoutKind.Sequential)]
            private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

            [StructLayout(LayoutKind.Sequential)]
            private struct GUITHREADINFO
            {
                public int cbSize;
                public int flags;
                public IntPtr hwndActive;
                public IntPtr hwndFocus;
                public IntPtr hwndCapture;
                public IntPtr hwndMenuOwner;
                public IntPtr hwndMoveSize;
                public IntPtr hwndCaret;
                public RECT rcCaret;
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct POINT { public int X; public int Y; }

            [StructLayout(LayoutKind.Sequential)]
            private struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }

            [StructLayout(LayoutKind.Sequential)]
            private struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }

            [StructLayout(LayoutKind.Sequential)]
            private struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }

            [StructLayout(LayoutKind.Sequential)]
            private struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }

            [StructLayout(LayoutKind.Sequential)]
            private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
            {
                public long PerProcessUserTimeLimit;
                public long PerJobUserTimeLimit;
                public uint LimitFlags;
                public UIntPtr MinimumWorkingSetSize;
                public UIntPtr MaximumWorkingSetSize;
                public uint ActiveProcessLimit;
                public UIntPtr Affinity;
                public uint PriorityClass;
                public uint SchedulingClass;
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct IO_COUNTERS
            {
                public ulong ReadOperationCount;
                public ulong WriteOperationCount;
                public ulong OtherOperationCount;
                public ulong ReadTransferCount;
                public ulong WriteTransferCount;
                public ulong OtherTransferCount;
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
            {
                public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
                public IO_COUNTERS IoInfo;
                public UIntPtr ProcessMemoryLimit;
                public UIntPtr JobMemoryLimit;
                public UIntPtr PeakProcessMemoryUsed;
                public UIntPtr PeakJobMemoryUsed;
            }

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool SetForegroundWindow(IntPtr hWnd);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool FlashWindowEx(ref FLASHWINFO pwfi);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool IsWindowVisible(IntPtr hWnd);

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

            [DllImport("user32.dll")]
            private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool IsIconic(IntPtr hWnd);

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

            [DllImport("user32.dll")]
            private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

            [DllImport("user32.dll")]
            private static extern IntPtr GetForegroundWindow();

            [DllImport("user32.dll")]
            private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

            [DllImport("dwmapi.dll")]
            private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

            [DllImport("dwmapi.dll")]
            private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

            [DllImport("user32.dll", SetLastError = true)]
            private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

            [DllImport("user32.dll", SetLastError = true)]
            private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool IsWindow(IntPtr hWnd);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool EnumChildWindows(IntPtr hWndParent, EnumChildProc lpEnumFunc, IntPtr lParam);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool BringWindowToTop(IntPtr hWnd);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, [MarshalAs(UnmanagedType.Bool)] bool fAttach);

            [DllImport("user32.dll")]
            private static extern short GetKeyState(int nVirtKey);

            [DllImport("user32.dll")]
            private static extern short GetAsyncKeyState(int vKey);

            [DllImport("user32.dll")]
            private static extern IntPtr GetKeyboardLayout(uint idThread);

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            private static extern int ToUnicodeEx(uint wVirtKey, uint wScanCode, byte[] lpKeyState, [Out] StringBuilder pwszBuff, int cchBuff, uint wFlags, IntPtr dwhkl);

            [DllImport("user32.dll")]
            private static extern uint GetClipboardSequenceNumber();

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool IsClipboardFormatAvailable(uint format);

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            private static extern uint RegisterClipboardFormat(string lpszFormat);

            /// <summary>Installs this signed release, the same way as the tray menu. The broker asks on this computer first.</summary>
            public Func<string, bool> InstallUpdate { get; set; }

            public WinHostBridgeHandler(string secret, string appDataDir, Action<string> writeLine, Action<string> log)
            {
                this.secret = secret;
                this.appDataDir = appDataDir;
                this.writeLine = writeLine;
                this.log = log;
                this.hookProcDelegate = EscapeHookCallback;
                this.obsMouseHookDelegate = MouseHookCallback;
                this.obsKeyboardHookDelegate = ObsKeyboardHookCallback;
                this.overlayManager = new WindowsOverlayManager(delegate { SendEvent("live_indicator_lost", null); });
            }

            public void Dispose()
            {
                if (disposed) return;
                disposed = true;
                if (storageOnly)
                {
                    overlayManager.Dispose();
                    obsQueueSignal.Close();
                    return;
                }
                SetUnswitchWindowOpacity(1.0);
                StopObservationWatch();
                if (overlayManager != null) overlayManager.Dispose();
                StopHotkeyWatch();
                StopEscapeWatch();
                KillActiveDesktopProcs(null, null);
                TerminateDesktopProc(forwarder);
                try { obsQueueSignal.Close(); } catch { }
            }

            private static JavaScriptSerializer NewJson()
            {
                return new JavaScriptSerializer { MaxJsonLength = MaxJsonLength };
            }

            private string ScopeWorkDir(string scope)
            {
                string childWorkRoot = Path.Combine(appDataDir, "child-work");
                string folder = !string.IsNullOrEmpty(scope)
                    ? "ad-" + Sha256Hex(scope).Substring(0, 24)
                    : "agent-desktop";
                return Path.Combine(childWorkRoot, folder);
            }

            private static string ScrubSensitiveText(string text)
            {
                if (string.IsNullOrEmpty(text)) return "";
                string result = CardRunRe.Replace(text, "[number]");
                foreach (Regex re in SecretTokenRes)
                {
                    result = re.Replace(result, "[redacted]");
                }
                return result;
            }

            private void SendReply(string id, bool ok, Dictionary<string, object> payload)
            {
                if (disposed) return;
                try
                {
                    JavaScriptSerializer json = NewJson();
                    string body = json.Serialize(payload ?? new Dictionary<string, object>());
                    string mac = HmacSha256Hex(secret, "winhost:res:" + id + ":" + (ok ? "1" : "0") + ":" + body);
                    string line = json.Serialize(new Dictionary<string, object>
                    {
                        { "type", "reply" },
                        { "id", id },
                        { "ok", ok },
                        { "body", body },
                        { "mac", mac },
                    });
                    writeLine(line);
                }
                catch (Exception)
                {
                    log("reply failed");
                }
            }

            private void SendErrorReply(string id, string errorMessage)
            {
                SendReply(id, false, new Dictionary<string, object> { { "error", errorMessage ?? "Windows host error." } });
            }

            private void SendEvent(string evtName, Dictionary<string, object> payload)
            {
                if (disposed) return;
                try
                {
                    int seq = Interlocked.Increment(ref eventSeq);
                    JavaScriptSerializer json = NewJson();
                    string body = json.Serialize(payload ?? new Dictionary<string, object>());
                    string mac = HmacSha256Hex(secret, "winhost:evt:" + seq + ":" + evtName + ":" + body);
                    string line = json.Serialize(new Dictionary<string, object>
                    {
                        { "type", "event" },
                        { "event", evtName },
                        { "seq", seq },
                        { "body", body },
                        { "mac", mac },
                    });
                    writeLine(line);
                }
                catch (Exception ex)
                {
                    log("event failed: " + ex.Message);
                }
            }

            public void HandleLine(string jsonText)
            {
                if (disposed || string.IsNullOrEmpty(jsonText)) return;
                string id = "";
                try
                {
                    JavaScriptSerializer json = NewJson();
                    Dictionary<string, object> frame = json.DeserializeObject(jsonText) as Dictionary<string, object>;
                    if (frame == null) return;
                    id = frame.ContainsKey("id") ? frame["id"] as string : null;
                    string op = frame.ContainsKey("op") ? frame["op"] as string : null;
                    string body = frame.ContainsKey("body") ? frame["body"] as string : null;
                    string mac = frame.ContainsKey("mac") ? frame["mac"] as string : null;
                    if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(op) || body == null || string.IsNullOrEmpty(mac)) return;
                    string expected = HmacSha256Hex(secret, "winhost:req:" + id + ":" + op + ":" + body);
                    if (!ConstantTimeEquals(mac, expected))
                    {
                        log("rejected unauthenticated host frame");
                        return;
                    }
                    Dictionary<string, object> args = json.DeserializeObject(body) as Dictionary<string, object> ?? new Dictionary<string, object>();

                    if (storageOnly && op != "storage_slot" && op != "storage_recovery")
                    {
                        SendErrorReply(id, "Only storage operations are available.");
                        return;
                    }
                    if (op == "ping")
                    {
                        SendReply(id, true, new Dictionary<string, object> { { "ready", true } });
                    }
                    else if (op == "storage_slot")
                    {
                        try
                        {
                            string key = StorageSlot(args);
                            SendReply(id, true, new Dictionary<string, object> { { "key", key } });
                        }
                        catch (Exception) { SendErrorReply(id, "Could not access the Windows device key."); }
                    }
                    else if (op == "storage_recovery")
                    {
                        string code = StorageRecovery(args);
                        if (code == null) SendErrorReply(id, "Windows recovery was cancelled or timed out.");
                        else SendReply(id, true, new Dictionary<string, object> { { "code", code } });
                    }
                    else if (op == "confirm")
                    {
                        string msg = args.ContainsKey("message") ? args["message"] as string : "";
                        string title = args.ContainsKey("title") ? args["title"] as string : "Unswitch permissions";
                        int timeoutMs = ClampInt(args.ContainsKey("timeoutMs") ? args["timeoutMs"] : null, 90000, 5000, 120000);
                        log("confirm requested");
                        bool confirmed = ShowConfirmDialog(msg ?? "", string.IsNullOrEmpty(title) ? "Unswitch permissions" : title, timeoutMs);
                        log("confirm completed: " + (confirmed ? "allowed" : "declined"));
                        SendReply(id, true, new Dictionary<string, object> { { "confirmed", confirmed } });
                    }
                    else if (op == "list_folders")
                    {
                        SendReply(id, true, ListFolders(args));
                    }
                    else if (op == "open_folder")
                    {
                        SendReply(id, true, OpenHostFolder(args));
                    }
                    else if (op == "detach_folders")
                    {
                        DetachFolders(args);
                        SendReply(id, true, null);
                    }
                    else if (op == "see_handed_file")
                    {
                        SendReply(id, true, SeeHandedFile(args));
                    }
                    else if (op == "read_handed_file")
                    {
                        SendReply(id, true, ReadHandedFile(args));
                    }
                    else if (op == "read_handed_picture")
                    {
                        SendReply(id, true, ReadHandedPicture(args));
                    }
                    else if (op == "file_menu")
                    {
                        WriteFileMenu(args);
                        SendReply(id, true, null);
                    }
                    else if (op == "agent_desktop_locate")
                    {
                        string ov = args.ContainsKey("overridePath") ? args["overridePath"] as string : null;
                        cachedOverridePath = ov;
                        string found = FindAgentDesktopOnWindows(ov);
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["path"] = found;
                        SendReply(id, true, res);
                    }
                    else if (op == "agent_desktop_exec")
                    {
                        SendReply(id, true, ExecAgentDesktop(id, args));
                    }
                    else if (op == "agent_desktop_kill")
                    {
                        string reqId = args.ContainsKey("reqId") ? args["reqId"] as string : null;
                        string scope = args.ContainsKey("scope") ? args["scope"] as string : null;
                        KillActiveDesktopProcs(reqId, scope);
                        SendReply(id, true, new Dictionary<string, object> { { "ok", true } });
                    }
                    else if (op == "tailscale_locate")
                    {
                        SendReply(id, true, new Dictionary<string, object> { { "installed", FindTailscale() != null } });
                    }
                    else if (op == "tailscale_exec")
                    {
                        SendReply(id, true, ExecTailscale(args));
                    }
                    else if (op == "tailscale_forward")
                    {
                        SendReply(id, true, ForwardTailscale(args));
                    }
                    else if (op == "lookup_app")
                    {
                        string input = args.ContainsKey("input") ? args["input"] as string : "";
                        string appName;
                        string bundleId;
                        string exePath;
                        if (TryResolveStartMenuApp(input, out appName, out bundleId, out exePath))
                        {
                            SendReply(id, true, new Dictionary<string, object> { { "app", appName }, { "bundleId", bundleId } });
                        }
                        else
                        {
                            SendErrorReply(id, "Unknown or blocked Windows application.");
                        }
                    }
                    else if (op == "launch_app")
                    {
                        string bundleId = args.ContainsKey("bundleId") ? args["bundleId"] as string : "";
                        LaunchResolvedWindowsApp(bundleId);
                        SendReply(id, true, new Dictionary<string, object> { { "ok", true } });
                    }
                    else if (op == "escape_watch")
                    {
                        bool active = args.ContainsKey("active") && args["active"] is bool && (bool)args["active"];
                        bool ready = active ? StartEscapeWatch() : StopEscapeWatch();
                        SendReply(id, true, new Dictionary<string, object> { { "ready", ready } });
                    }
                    else if (op == "hotkey_watch")
                    {
                        bool active = args.ContainsKey("active") && args["active"] is bool && (bool)args["active"];
                        bool ready = active ? StartHotkeyWatch() : StopHotkeyWatch();
                        SendReply(id, true, new Dictionary<string, object> { { "ready", ready } });
                    }
                    else if (op == "focus_unswitch")
                    {
                        FocusUnswitchBrowserWindow();
                        SendReply(id, true, new Dictionary<string, object> { { "focused", true } });
                    }
                    else if (op == "overlay_state")
                    {
                        bool active = args.ContainsKey("active") && args["active"] is bool && (bool)args["active"];
                        string style = args.ContainsKey("style") ? args["style"] as string : "observation";
                        string label = args.ContainsKey("label") ? args["label"] as string : "";
                        string keyText = args.ContainsKey("keyText") ? args["keyText"] as string : "";
                        string hintText = args.ContainsKey("hintText") ? args["hintText"] as string : "";
                        bool rendered = overlayManager != null && overlayManager.UpdateState(active, style ?? "observation", label ?? "", keyText ?? "", hintText ?? "");
                        SendReply(id, true, new Dictionary<string, object> { { "rendered", rendered } });
                    }
                    else if (op == "capture_window")
                    {
                        if (!obsActive)
                        {
                            SendReply(id, true, new Dictionary<string, object> { { "ok", false }, { "reason", "observation-not-active" } });
                        }
                        else
                        {
                            SendReply(id, true, CaptureWindowJpeg(args));
                        }
                    }
                    else if (op == "capture_live_window")
                    {
                        SendReply(id, true, CaptureLiveWindow(args));
                    }
                    else if (op == "inspect_live_window")
                    {
                        SendReply(id, true, InspectLiveWindow(args));
                    }
                    else if (op == "type_live_text")
                    {
                        SendReply(id, true, TypeLiveText(args));
                    }
                    else if (op == "observation_watch")
                    {
                        bool active = args.ContainsKey("active") && args["active"] is bool && (bool)args["active"];
                        bool ready = active ? StartObservationWatch(args) : StopObservationWatch();
                        SendReply(id, true, new Dictionary<string, object> { { "ready", ready } });
                    }
                    else if (op == "autostart_status")
                    {
                        SendReply(id, true, new Dictionary<string, object> { { "enabled", IsStartupEnabled() } });
                    }
                    else if (op == "autostart_set")
                    {
                        if (!args.ContainsKey("enabled") || !(args["enabled"] is bool)) throw new ArgumentException("Invalid startup setting.");
                        SetStartup((bool)args["enabled"]);
                        SendReply(id, true, new Dictionary<string, object> { { "enabled", IsStartupEnabled() } });
                    }
                    else if (op == "install_update")
                    {
                        string version = args.ContainsKey("version") ? args["version"] as string : null;
                        if (InstallUpdate == null || string.IsNullOrEmpty(version) || !InstallUpdate(version))
                        {
                            SendErrorReply(id, "The update could not start. Another one may already be running.");
                            return;
                        }
                        SendReply(id, true, new Dictionary<string, object> { { "started", true } });
                    }
                    else if (op == "window_opacity")
                    {
                        double opacity = 1.0;
                        if (args.ContainsKey("opacity") && args["opacity"] != null)
                        {
                            try { opacity = Convert.ToDouble(args["opacity"]); } catch { opacity = 1.0; }
                        }
                        bool applied = SetUnswitchWindowOpacity(opacity);
                        SendReply(id, true, new Dictionary<string, object> { { "applied", applied } });
                    }
                    else
                    {
                        SendErrorReply(id, "Unsupported Windows host operation.");
                    }
                }
                catch (Exception ex)
                {
                    if (!string.IsNullOrEmpty(id)) SendErrorReply(id, ex.Message);
                    else log("bridge error");
                }
            }

            private static int ClampInt(object raw, int fallback, int min, int max)
            {
                if (raw is int) return Math.Max(min, Math.Min(max, (int)raw));
                if (raw is long) return (int)Math.Max(min, Math.Min(max, (long)raw));
                if (raw is double) return Math.Max(min, Math.Min(max, (int)(double)raw));
                return fallback;
            }
        }
    }
}
