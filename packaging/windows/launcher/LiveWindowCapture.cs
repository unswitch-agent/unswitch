// Live Desktop on Windows: password-masked capture of one selected window, and read-only
// inspection of the control under a click. Both refuse unless the sharing pill is on screen
// and the global Escape key is being watched.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
#if HAS_UIA
using System.Windows.Automation;
#endif

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private const int LiveCaptureTimeoutMs = 10000;
            private const int LiveInspectTimeoutMs = 5000;
            private const int LiveScanBudgetMs = 2000;
            // Browsers build their accessibility tree only once something asks for it. Until then a
            // scan finds no password fields, so the first scan of each browser window never counts.
            private const int LiveWebWarmupMs = 500;
            private const int LivePostCaptureSettleMs = 80;
            private const int MinLiveVisibleArea = 1024;
            private const int MaxLivePasswordFields = 256;
            private const int MaxLiveWindowSide = 16384;

            private static readonly IntPtr DpiPerMonitorAwareV2 = new IntPtr(-4);
            private static readonly Regex LiveWindowIdRe = new Regex("^(?:w-)?([1-9][0-9]{0,9})$");

            private readonly LiveWorkSlot liveCaptureSlot = new LiveWorkSlot();
            private readonly LiveWorkSlot liveInspectSlot = new LiveWorkSlot();
            private readonly Dictionary<string, bool> liveWarmWindows = new Dictionary<string, bool>();

            [DllImport("user32.dll")]
            private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool IsHungAppWindow(IntPtr hwnd);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool IsWindowEnabled(IntPtr hwnd);

            [DllImport("user32.dll")]
            private static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint colorKey, out byte alpha, out uint flags);

            [DllImport("user32.dll")]
            private static extern IntPtr OpenInputDesktop(uint flags, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint access);

            [DllImport("user32.dll")]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool CloseDesktop(IntPtr desktop);

            [DllImport("user32.dll")]
            private static extern IntPtr WindowFromPoint(POINT point);

            [DllImport("user32.dll")]
            private static extern IntPtr GetDlgItem(IntPtr hDlg, int nIDDlgItem);

            [DllImport("user32.dll", CharSet = CharSet.Auto)]
            private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

            [DllImport("kernel32.dll")]
            private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

            [DllImport("advapi32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

            [DllImport("advapi32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool GetTokenInformation(IntPtr tokenHandle, int tokenInformationClass, IntPtr tokenInformation, int tokenInformationLength, out int returnLength);

            [DllImport("advapi32.dll")]
            private static extern IntPtr GetSidSubAuthorityCount(IntPtr pSid);

            [DllImport("advapi32.dll")]
            private static extern IntPtr GetSidSubAuthority(IntPtr pSid, uint nSubAuthority);

            private sealed class LiveWindowState
            {
                public IntPtr Hwnd;
                public uint Pid;
                public string Stem;
                public string Title;
                public Rectangle Bounds;
            }

            private sealed class LivePasswordScan
            {
                public string Error;
                public bool WebHost;
                public readonly List<Rectangle> Rects = new List<Rectangle>();
            }

            /// <summary>
            /// Runs one job at a time on its own thread, so an app that stops answering can only fail
            /// its own request. A job that outlives its timeout keeps the slot busy until it ends.
            /// </summary>
            private sealed class LiveWorkSlot
            {
                private int busy;

                public Dictionary<string, object> Run(int timeoutMs, Func<Dictionary<string, object>> work)
                {
                    if (Interlocked.CompareExchange(ref busy, 1, 0) != 0) return LiveError("CAPTURE_BUSY");
                    Dictionary<string, object> result = null;
                    SafeWaitSignal done = new SafeWaitSignal();
                    Thread worker = new Thread(delegate()
                    {
                        Dictionary<string, object> outcome;
                        try
                        {
                            // Password rectangles, window bounds and pixels must share one coordinate space
                            // even when monitors use different scaling. Without it the masks could miss.
                            outcome = SetThreadDpiAwarenessContext(DpiPerMonitorAwareV2) == IntPtr.Zero
                                ? LiveError("REDACTION_INCOMPLETE")
                                : work();
                        }
                        catch (Exception)
                        {
                            outcome = LiveError("CAPTURE_FAILED");
                        }
                        result = outcome;
                        Interlocked.Exchange(ref busy, 0);
                        done.Signal();
                    });
                    worker.IsBackground = true;
                    worker.SetApartmentState(ApartmentState.MTA);
                    worker.Start();
                    return done.WaitAndRelease(timeoutMs) && result != null ? result : LiveError("CAPTURE_TIMEOUT");
                }
            }

            private static Dictionary<string, object> LiveError(string code)
            {
                return new Dictionary<string, object> { { "ok", false }, { "errorCode", code } };
            }

            /// <summary>Nothing is captured or inspected for Live unless the user can see it and can stop it.</summary>
            private string LiveSharingProblem()
            {
                // The lock screen and administrator prompts replace the whole desktop, pill included.
                IntPtr desktop = OpenInputDesktop(0, false, 0x0001);
                if (desktop == IntPtr.Zero) return "SCREEN_LOCKED";
                CloseDesktop(desktop);
                if (disposed || overlayManager == null || !overlayManager.LiveVisible()) return "INDICATOR_NOT_VISIBLE";
                lock (escapeLock)
                {
                    return hookHandle != IntPtr.Zero && escapeThread != null && escapeThread.IsAlive ? null : "INDICATOR_NOT_VISIBLE";
                }
            }

            private Dictionary<string, object> CaptureLiveWindow(Dictionary<string, object> args)
            {
                string problem = LiveSharingProblem();
                return problem != null ? LiveError(problem)
                    : liveCaptureSlot.Run(LiveCaptureTimeoutMs, delegate { return CaptureLiveWindowOnWorker(args); });
            }

            private Dictionary<string, object> InspectLiveWindow(Dictionary<string, object> args)
            {
                string problem = LiveSharingProblem();
                return problem != null ? LiveError(problem)
                    : liveInspectSlot.Run(LiveInspectTimeoutMs, delegate { return InspectLiveWindowOnWorker(args); });
            }

            private static IntPtr ParseLiveWindowId(Dictionary<string, object> args)
            {
                Match match = LiveWindowIdRe.Match(args.ContainsKey("windowId") ? args["windowId"] as string ?? "" : "");
                long value;
                return match.Success &&
                    long.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out value) &&
                    value <= uint.MaxValue
                    ? new IntPtr(value)
                    : IntPtr.Zero;
            }

            /// <summary>Returns an error code, or null when the window is one Live may read right now.</summary>
            private static string ReadLiveWindow(Dictionary<string, object> args, out LiveWindowState state)
            {
                state = null;
                IntPtr hwnd = ParseLiveWindowId(args);
                if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || GetAncestor(hwnd, 2) != hwnd) return "WINDOW_NOT_FOUND";
                if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || IsWindowCloaked(hwnd)) return "WINDOW_OFF_SPACE";

                uint pid;
                GetWindowThreadProcessId(hwnd, out pid);
                if (pid == 0 || pid == (uint)Process.GetCurrentProcess().Id) return "BLOCKED";
                string stem = ResolveWindowExeStem(hwnd, pid);
                if (string.IsNullOrEmpty(stem) || !ParseStringSet(args, "apps").Contains(stem)) return "WINDOW_MISMATCH";

                StringBuilder text = new StringBuilder(1024);
                GetWindowText(hwnd, text, text.Capacity);
                string title = text.ToString();
                if (IsUnswitchTitle(title, ParsePorts(args, "ownPorts"))) return "UNSWITCH_WINDOW";
                if (IsBlockedAppOrTitle(stem, title, ParseStringSet(args, "extraBlocked"))) return "BLOCKED";
                if (IsHungAppWindow(hwnd)) return "WINDOW_NOT_RESPONDING";
                // An app running as administrator hides its controls from us, so its password fields would look absent.
                if (!CanInspectProcess(pid)) return "REDACTION_INCOMPLETE";

                RECT rect;
                if (!GetWindowRect(hwnd, out rect)) return "WINDOW_NOT_FOUND";
                // Not the visible frame: clicks are normalized against this same rectangle.
                Rectangle bounds = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
                if (bounds.Width < 40 || bounds.Height < 40) return "WINDOW_TOO_SMALL";
                if (bounds.Width > MaxLiveWindowSide || bounds.Height > MaxLiveWindowSide) return "CAPTURE_FAILED";

                state = new LiveWindowState { Hwnd = hwnd, Pid = pid, Stem = stem, Title = title, Bounds = bounds };
                return null;
            }

            /// <summary>
            /// Browsers stop drawing a fully covered window. Its picture is then old while its controls are current,
            /// so masks could land in the wrong place.
            /// </summary>
            private static bool IsFullyCovered(IntPtr hwnd)
            {
                Rectangle frame = GetAccurateWindowRect(hwnd);
                using (Region visible = new Region(Rectangle.Empty))
                using (Matrix identity = new Matrix())
                {
                    foreach (Screen screen in Screen.AllScreens) visible.Union(Rectangle.Intersect(frame, screen.Bounds));
                    IntPtr above = GetWindow(hwnd, GW_HWNDPREV);
                    for (int i = 0; above != IntPtr.Zero && i < 2000; i++, above = GetWindow(above, GW_HWNDPREV))
                    {
                        if (!IsWindowVisible(above) || IsIconic(above) || IsWindowCloaked(above) || IsSeeThrough(above)) continue;
                        visible.Exclude(GetAccurateWindowRect(above));
                    }
                    float area = 0;
                    foreach (RectangleF part in visible.GetRegionScans(identity)) area += part.Width * part.Height;
                    return area < MinLiveVisibleArea;
                }
            }

            private static bool IsSeeThrough(IntPtr hwnd)
            {
                int style = GetWindowLong(hwnd, GWL_EXSTYLE);
                if ((style & 0x20) != 0) return true;
                if ((style & WS_EX_LAYERED) == 0) return false;
                uint colorKey, flags;
                byte alpha;
                return !GetLayeredWindowAttributes(hwnd, out colorKey, out alpha, out flags) || (flags & 1) != 0 || ((flags & 2) != 0 && alpha < 255);
            }

            private static bool CanInspectProcess(uint pid)
            {
                int target = ProcessIntegrityLevel(pid);
                int own = ProcessIntegrityLevel((uint)Process.GetCurrentProcess().Id);
                return target >= 0 && own >= 0 && target <= own;
            }

            private static int ProcessIntegrityLevel(uint pid)
            {
                IntPtr process = OpenProcess(0x1000, false, pid);
                if (process == IntPtr.Zero) return -1;
                IntPtr token = IntPtr.Zero;
                IntPtr buffer = IntPtr.Zero;
                try
                {
                    if (!OpenProcessToken(process, 0x0008, out token)) return -1;
                    int needed;
                    GetTokenInformation(token, 25, IntPtr.Zero, 0, out needed);
                    if (needed <= 0) return -1;
                    buffer = Marshal.AllocHGlobal(needed);
                    if (!GetTokenInformation(token, 25, buffer, needed, out needed)) return -1;
                    IntPtr sid = Marshal.ReadIntPtr(buffer);
                    byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                    return count == 0 ? -1 : Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
                }
                finally
                {
                    if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                    if (token != IntPtr.Zero) CloseHandle(token);
                    CloseHandle(process);
                }
            }

            private static bool IsWebHostClass(string className)
            {
                return className.StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal) ||
                    className.StartsWith("Chrome_RenderWidgetHost", StringComparison.Ordinal) ||
                    className.StartsWith("Mozilla", StringComparison.Ordinal);
            }

            private static string WindowClass(IntPtr hwnd)
            {
                StringBuilder name = new StringBuilder(256);
                GetClassName(hwnd, name, name.Capacity);
                return name.ToString();
            }

            /// <summary>
            /// Finds every password field in the window, focused or not. Error is set whenever the search
            /// could have missed one, and then nothing from this window may be shared.
            /// </summary>
            private static LivePasswordScan ScanLivePasswordFields(LiveWindowState window)
            {
                LivePasswordScan scan = new LivePasswordScan();
                scan.WebHost = IsWebHostClass(WindowClass(window.Hwnd));
                List<Rectangle> renderers = new List<Rectangle>();
                EnumChildWindows(window.Hwnd, delegate(IntPtr child, IntPtr lParam)
                {
                    string cls = WindowClass(child);
                    if (IsWebHostClass(cls)) scan.WebHost = true;
                    if (!IsWindowVisible(child)) return true;
                    RECT r;
                    if (!GetWindowRect(child, out r)) return true;
                    Rectangle rect = Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
                    Rectangle shown = Rectangle.Intersect(rect, window.Bounds);
                    if (shown.Width < 4 || shown.Height < 4) return true;
                    if (string.Equals(cls, "Chrome_RenderWidgetHostHWND", StringComparison.Ordinal)) renderers.Add(shown);
                    if (cls.IndexOf("edit", StringComparison.OrdinalIgnoreCase) >= 0 && (GetWindowLong(child, GWL_STYLE) & ES_PASSWORD) != 0)
                    {
                        scan.Rects.Add(rect);
                    }
                    return true;
                }, IntPtr.Zero);
#if HAS_UIA
                try
                {
                    Stopwatch elapsed = Stopwatch.StartNew();
                    AutomationElement root = AutomationElement.FromHandle(window.Hwnd);
                    CacheRequest cache = new CacheRequest();
                    cache.TreeFilter = Automation.RawViewCondition;
                    cache.Add(AutomationElement.BoundingRectangleProperty);
                    cache.Add(AutomationElement.IsOffscreenProperty);
                    cache.Add(AutomationElement.ControlTypeProperty);

                    // Page readiness first: a page that appears after this check has its fields in the search below.
                    if (scan.WebHost ? !HasReadablePages(root, cache, renderers) : !HasReadableContent(root))
                    {
                        scan.Error = "REDACTION_INCOMPLETE";
                        return scan;
                    }
                    AutomationElementCollection fields;
                    using (cache.Activate())
                    {
                        fields = root.FindAll(TreeScope.Subtree, new PropertyCondition(AutomationElement.IsPasswordProperty, true));
                    }
                    if (fields.Count > MaxLivePasswordFields || elapsed.ElapsedMilliseconds > LiveScanBudgetMs)
                    {
                        scan.Error = "REDACTION_INCOMPLETE";
                        return scan;
                    }
                    foreach (AutomationElement field in fields)
                    {
                        Rectangle rect;
                        if (TryGetLiveRect(field.Cached.BoundingRectangle, out rect)) scan.Rects.Add(rect);
                        else if (!field.Cached.IsOffscreen)
                        {
                            scan.Error = "SECURE_FIELD";
                            return scan;
                        }
                    }
                }
                catch (Exception)
                {
                    // A control that vanished or a provider that failed means the search is not complete.
                    scan.Error = "REDACTION_INCOMPLETE";
                }
#else
                scan.Error = "REDACTION_INCOMPLETE";
#endif
                return scan;
            }

#if HAS_UIA
            private static bool TryGetLiveRect(System.Windows.Rect raw, out Rectangle rect)
            {
                rect = Rectangle.Empty;
                if (raw.IsEmpty || double.IsInfinity(raw.Width) || double.IsInfinity(raw.Height) || raw.Width < 1 || raw.Height < 1 ||
                    Math.Abs(raw.X) > 1e7 || Math.Abs(raw.Y) > 1e7 || raw.Width > 1e7 || raw.Height > 1e7)
                {
                    return false;
                }
                rect = Rectangle.FromLTRB(
                    (int)Math.Floor(raw.Left), (int)Math.Floor(raw.Top), (int)Math.Ceiling(raw.Right), (int)Math.Ceiling(raw.Bottom));
                return true;
            }

            /// <summary>True when each page area on screen exposes a page with content in it.</summary>
            private static bool HasReadablePages(AutomationElement root, CacheRequest cache, List<Rectangle> renderers)
            {
                AutomationElementCollection pages;
                using (cache.Activate())
                {
                    pages = root.FindAll(TreeScope.Subtree, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
                }
                List<Rectangle> readable = new List<Rectangle>();
                foreach (AutomationElement page in pages)
                {
                    Rectangle rect;
                    if (!page.Cached.IsOffscreen && TryGetLiveRect(page.Cached.BoundingRectangle, out rect) &&
                        TreeWalker.RawViewWalker.GetFirstChild(page) != null)
                    {
                        readable.Add(rect);
                    }
                }
                if (readable.Count == 0) return false;
                foreach (Rectangle renderer in renderers)
                {
                    if (!readable.Exists(delegate(Rectangle page) { return page.IntersectsWith(renderer); })) return false;
                }
                return true;
            }

            /// <summary>False for an app that tells assistive technology nothing beyond its title bar.</summary>
            private static bool HasReadableContent(AutomationElement root)
            {
                AutomationElement child = TreeWalker.RawViewWalker.GetFirstChild(root);
                for (int i = 0; child != null && i < 16; i++)
                {
                    if (child.Current.ControlType != ControlType.TitleBar) return true;
                    child = TreeWalker.RawViewWalker.GetNextSibling(child);
                }
                return false;
            }
#endif

            private static bool SamePasswordRects(List<Rectangle> before, List<Rectangle> after)
            {
                if (before.Count != after.Count) return false;
                List<Rectangle> left = new List<Rectangle>(before);
                foreach (Rectangle rect in after)
                {
                    int index = left.FindIndex(delegate(Rectangle other)
                    {
                        return Math.Abs(other.Left - rect.Left) <= 4 && Math.Abs(other.Top - rect.Top) <= 4 &&
                            Math.Abs(other.Right - rect.Right) <= 4 && Math.Abs(other.Bottom - rect.Bottom) <= 4;
                    });
                    if (index < 0) return false;
                    left.RemoveAt(index);
                }
                return true;
            }

            private Dictionary<string, object> CaptureLiveWindowOnWorker(Dictionary<string, object> args)
            {
                int maxSide = ClampInt(args.ContainsKey("maxSide") ? args["maxSide"] : null, 1280, 64, 2048);
                Stopwatch clock = Stopwatch.StartNew();
                LiveWindowState window;
                string error = ReadLiveWindow(args, out window);
                if (error != null) return LiveError(error);

                string warmKey = window.Hwnd.ToInt64() + ":" + window.Pid;
                if (IsFullyCovered(window.Hwnd))
                {
                    // Once uncovered it needs a moment to draw again, like a window seen for the first time.
                    liveWarmWindows.Remove(warmKey);
                    return LiveError("WINDOW_COVERED");
                }
                LivePasswordScan before = ScanLivePasswordFields(window);
                if (before.WebHost && !liveWarmWindows.ContainsKey(warmKey))
                {
                    Thread.Sleep(LiveWebWarmupMs);
                    before = ScanLivePasswordFields(window);
                    if (before.Error == null)
                    {
                        if (liveWarmWindows.Count >= 128) liveWarmWindows.Clear();
                        liveWarmWindows[warmKey] = true;
                    }
                }
                if (before.Error != null) return LiveError(before.Error);
                long preScanMs = clock.ElapsedMilliseconds;

                using (Bitmap raw = new Bitmap(window.Bounds.Width, window.Bounds.Height, PixelFormat.Format24bppRgb))
                {
                    using (Graphics g = Graphics.FromImage(raw))
                    {
                        // This window only: whatever covers it on screen is never part of the picture.
                        IntPtr dc = g.GetHdc();
                        bool printed;
                        try { printed = PrintWindow(window.Hwnd, dc, 2); }
                        finally { g.ReleaseHdc(dc); }
                        if (!printed) return LiveError("CAPTURE_FAILED");
                    }
                    long captureMs = clock.ElapsedMilliseconds - preScanMs;

                    // The picture is kept only if the window and its password fields are the same afterwards.
                    if (before.WebHost) Thread.Sleep(LivePostCaptureSettleMs);
                    LiveWindowState after;
                    error = ReadLiveWindow(args, out after);
                    if (error != null) return LiveError(error);
                    if (after.Pid != window.Pid || after.Bounds != window.Bounds || !string.Equals(after.Title, window.Title, StringComparison.Ordinal))
                    {
                        return LiveError("WINDOW_CHANGED");
                    }
                    if (IsFullyCovered(window.Hwnd))
                    {
                        liveWarmWindows.Remove(warmKey);
                        return LiveError("WINDOW_COVERED");
                    }
                    LivePasswordScan check = ScanLivePasswordFields(after);
                    if (check.Error != null) return LiveError(check.Error);
                    if (!SamePasswordRects(before.Rects, check.Rects)) return LiveError("SECURE_FIELD_CHANGED");
                    long postScanMs = clock.ElapsedMilliseconds - preScanMs - captureMs;

                    double scale = Math.Min(1.0, (double)maxSide / Math.Max(raw.Width, raw.Height));
                    int width = Math.Max(1, (int)(raw.Width * scale));
                    int height = Math.Max(1, (int)(raw.Height * scale));
                    string jpeg;
                    // Masks go on before scaling, so resampling cannot smear covered pixels past their edges.
                    using (Graphics g = Graphics.FromImage(raw))
                    {
                        foreach (List<Rectangle> rects in new[] { before.Rects, check.Rects })
                        {
                            foreach (Rectangle rect in rects)
                            {
                                Rectangle mask = Rectangle.Inflate(rect, 3, 3);
                                mask.Offset(-window.Bounds.Left, -window.Bounds.Top);
                                g.FillRectangle(Brushes.Black, mask);
                            }
                        }
                    }
                    using (Bitmap scaled = new Bitmap(width, height, PixelFormat.Format24bppRgb))
                    {
                        using (Graphics g = Graphics.FromImage(scaled))
                        {
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            g.DrawImage(raw, new Rectangle(0, 0, width, height));
                        }
                        jpeg = EncodeJpegBase64(scaled, 82);
                    }
                    if (string.IsNullOrEmpty(jpeg)) return LiveError("CAPTURE_FAILED");
                    error = LiveSharingProblem();
                    if (error != null) return LiveError(error);

                    return new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "jpegBase64", jpeg },
                        { "app", window.Stem + ".exe" },
                        { "windowId", "w-" + window.Hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) },
                        { "pid", (long)window.Pid },
                        { "window", ScrubSensitiveText(window.Title) },
                        { "x", window.Bounds.X },
                        { "y", window.Bounds.Y },
                        { "width", window.Bounds.Width },
                        { "height", window.Bounds.Height },
                        { "imageWidth", width },
                        { "imageHeight", height },
                        { "passwordFields", check.Rects.Count },
                        { "preScanMs", preScanMs },
                        { "captureMs", captureMs },
                        { "postScanMs", postScanMs },
                        { "encodeMs", clock.ElapsedMilliseconds - preScanMs - captureMs - postScanMs },
                    };
                }
            }

            private Dictionary<string, object> InspectLiveWindowOnWorker(Dictionary<string, object> args)
            {
                LiveWindowState window;
                string error = ReadLiveWindow(args, out window);
                if (error != null) return LiveError(error);
#if HAS_UIA
                bool inFront = IsLiveWindowInFront(window.Hwnd);
                Dictionary<string, object> result = new Dictionary<string, object>
                {
                    { "ok", true },
                    { "app", window.Stem + ".exe" },
                    { "pid", (long)window.Pid },
                    { "windowTitle", window.Title },
                    // An open modal dialog disables the window that owns it.
                    { "dialogOpen", !IsWindowEnabled(window.Hwnd) },
                    { "focused", inFront },
                    { "webWindow", IsLiveWebWindow(window.Hwnd) },
                    { "defaultButtonLabel", DefaultButtonLabel(window.Hwnd) },
                };
                AutomationElement focused = null;
                bool atPoint = args.ContainsKey("x") && args.ContainsKey("y");
                try { focused = AutomationElement.FocusedElement; }
                catch (Exception)
                {
                    // A click depends on what is under the pointer, not on the focus.
                    if (!atPoint) return LiveError("INSPECTION_FAILED");
                }
                // UIA may return a renderer from another process. Bind it to this exact window.
                if (!atPoint && focused != null && inFront && LiveControlBelongsTo(focused, window.Hwnd))
                {
                    LiveControl control = DescribeLiveControl(focused);
                    result["focusedRole"] = control.Role;
                    result["focusedLabel"] = control.Label;
                    result["focusedIsSecure"] = control.IsSecure;
                    if (!control.IsSecure && LiveWritableField(focused))
                    {
                        result["focusedText"] = LiveTextState(focused);
                        result["focusedId"] = LiveFocusId(focused, window);
                    }
                }

                if (atPoint)
                {
                    POINT point = new POINT
                    {
                        X = ClampInt(args["x"], int.MinValue, -100000, 100000),
                        Y = ClampInt(args["y"], int.MinValue, -100000, 100000),
                    };
                    // A click lands on whatever is on top there. Only this window and its own menus and dialogs count.
                    IntPtr top = GetAncestor(WindowFromPoint(point), 2);
                    uint topPid;
                    GetWindowThreadProcessId(top, out topPid);
                    if (top == IntPtr.Zero || topPid != window.Pid || GetAncestor(top, 3) != GetAncestor(window.Hwnd, 3))
                    {
                        return LiveError("WINDOW_MISMATCH");
                    }
                    // A verified canvas may have no label. A missing hit or an inaccessible UIA tree is not a canvas.
                    LiveControl control;
                    try
                    {
                        AutomationElement hit = AutomationElement.FromPoint(new System.Windows.Point(point.X, point.Y));
                        if (hit == null || !LiveControlBelongsTo(hit, top)) return LiveError("INSPECTION_FAILED");
                        control = DescribeLiveControl(hit);
                        if (control.Role == "AXUnknown") return LiveError("INSPECTION_FAILED");
                    }
                    catch (Exception)
                    {
                        return LiveError("INSPECTION_FAILED");
                    }
                    result["role"] = control.Role;
                    result["label"] = control.Label;
                    result["isSecure"] = control.IsSecure;
                    result["isButtonLike"] = control.IsButtonLike;
                    result["isCanvasLike"] = control.IsCanvasLike;
                }
                return result;
#else
                return LiveError("INSPECTION_FAILED");
#endif
            }

            /// <summary>In a classic dialog, Return presses this button even when the focus is elsewhere.</summary>
            private static string DefaultButtonLabel(IntPtr hwnd)
            {
                if (!string.Equals(WindowClass(hwnd), "#32770", StringComparison.Ordinal)) return "";
                IntPtr reply;
                if (SendMessageTimeout(hwnd, 0x0400, IntPtr.Zero, IntPtr.Zero, 0x0002, 200, out reply) == IntPtr.Zero) return "";
                if (((reply.ToInt64() >> 16) & 0xffff) != 0x534B) return "";
                IntPtr button = GetDlgItem(hwnd, (int)(reply.ToInt64() & 0xffff));
                if (button == IntPtr.Zero) return "";
                StringBuilder text = new StringBuilder(256);
                GetWindowText(button, text, text.Capacity);
                return text.ToString().Replace("&", "").Trim();
            }

#if HAS_UIA
            // Walk only as far as the first native host. A stale provider can point at a different window.
            private static bool LiveControlBelongsTo(AutomationElement element, IntPtr hwnd)
            {
                for (int depth = 0; element != null && depth < 96; depth++)
                {
                    int handle = element.Current.NativeWindowHandle;
                    if (handle != 0) return GetAncestor(new IntPtr(handle), 2) == hwnd;
                    element = TreeWalker.RawViewWalker.GetParent(element);
                }
                return false;
            }

            private sealed class LiveControl
            {
                public string Role;
                public string Label;
                public bool IsSecure;
                public bool IsButtonLike;
                public bool IsCanvasLike;
            }

            // The same role names the Mac inspector reports, so the broker applies one set of rules.
            private static string LiveRole(AutomationElement element)
            {
                ControlType type = element.Current.ControlType;
                if (type == ControlType.Button) return "AXButton";
                if (type == ControlType.SplitButton) return "AXMenuButton";
                if (type == ControlType.MenuItem) return "AXMenuItem";
                if (type == ControlType.Hyperlink) return "AXLink";
                if (type == ControlType.CheckBox) return "AXCheckBox";
                if (type == ControlType.RadioButton) return "AXRadioButton";
                if (type == ControlType.TabItem) return "AXTab";
                if (type == ControlType.Edit) return "AXTextField";
                if (type == ControlType.ComboBox) return "AXComboBox";
                if (type == ControlType.DataItem) return "AXCell";
                if (type == ControlType.ListItem || type == ControlType.TreeItem) return "AXRow";
                if (type == ControlType.Text) return "AXStaticText";
                if (type == ControlType.Image) return "AXImage";
                if (type == ControlType.Document) return "AXWebArea";
                if (type == ControlType.Table || type == ControlType.DataGrid) return "AXTable";
                if (type == ControlType.List) return "AXList";
                if (type == ControlType.Tree) return "AXOutline";
                if (type == ControlType.Window) return "AXWindow";
                if (type == ControlType.Group || type == ControlType.Pane || type == ControlType.Custom) return "AXGroup";
                return "AXUnknown";
            }

            private static bool IsLiveButtonRole(string role)
            {
                return role == "AXButton" || role == "AXMenuButton" || role == "AXMenuItem" || role == "AXLink" ||
                    role == "AXCheckBox" || role == "AXRadioButton" || role == "AXTab";
            }

            private static bool IsLivePresentationRole(string role)
            {
                return role == "AXImage" || role == "AXStaticText" || role == "AXGroup" || role == "AXUnknown";
            }

            private static string LiveLabel(AutomationElement element)
            {
                string label = (element.Current.Name ?? "").Trim();
                if (label.Length == 0) label = (element.Current.HelpText ?? "").Trim();
                // The broker needs the full label to classify hidden suffixes before a click.
                if (label.Length > 16384) throw new InvalidOperationException("Control label is too long to verify.");
                return label;
            }

            /// <summary>Text and icons inside a button are reported as that button, with its label.</summary>
            private static LiveControl DescribeLiveControl(AutomationElement element)
            {
                LiveControl control = new LiveControl { Role = LiveRole(element), Label = LiveLabel(element), IsSecure = element.Current.IsPassword };
                control.IsButtonLike = IsLiveButtonRole(control.Role);
                AutomationElement current = element;
                for (int i = 0; i < 6 && !control.IsSecure && (!control.IsButtonLike || control.Label.Length == 0); i++)
                {
                    current = TreeWalker.RawViewWalker.GetParent(current);
                    if (current == null) break;
                    if (current.Current.IsPassword)
                    {
                        control.IsSecure = true;
                        break;
                    }
                    string role = LiveRole(current);
                    if (role == "AXWindow" || role == "AXWebArea") break;
                    string label = LiveLabel(current);
                    if (IsLiveButtonRole(role))
                    {
                        control.Role = role;
                        if (label.Length > 0) control.Label = label;
                        control.IsButtonLike = true;
                        break;
                    }
                    if (control.Label.Length == 0 && label.Length > 0 && IsLivePresentationRole(control.Role)) control.Label = label;
                }
                if (control.IsSecure)
                {
                    control.Role = "AXTextField";
                    control.Label = "Password";
                    control.IsButtonLike = false;
                }
                control.IsCanvasLike = !control.IsButtonLike && !control.IsSecure &&
                    (control.Role == "AXWebArea" || control.Role == "AXGroup" || control.Role == "AXTable" || control.Role == "AXOutline" ||
                     control.Role == "AXList" || control.Role == "AXWindow" || control.Role == "AXImage");
                return control;
            }
#endif
        }
    }
}
