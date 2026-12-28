// Foreground window inspection (UWP ApplicationFrameHost resolution + UIA IsPasswordProperty),
// browser-only focus/opacity controls, and higher-Z-masked redacted window capture.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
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
            private static string GetProcessExeStem(uint pid)
            {
                if (pid == 0) return "";
                try
                {
                    using (Process proc = Process.GetProcessById((int)pid))
                    {
                        return (proc.ProcessName ?? "").Trim();
                    }
                }
                catch
                {
                    return "";
                }
            }

            /// <summary>
            /// Resolves the true hosting executable stem for a window, unwrapping UWP
            /// Windows.UI.Core.CoreWindow child processes hosted inside ApplicationFrameHost.exe.
            /// </summary>
            private static string ResolveWindowExeStem(IntPtr hwnd, uint pid)
            {
                string stem = GetProcessExeStem(pid);
                if (!string.Equals(stem, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase))
                {
                    return stem;
                }
                string resolvedChildStem = "";
                try
                {
                    EnumChildWindows(hwnd, delegate(IntPtr child, IntPtr lParam)
                    {
                        uint childPid;
                        GetWindowThreadProcessId(child, out childPid);
                        if (childPid == 0 || childPid == pid) return true;
                        StringBuilder cls = new StringBuilder(128);
                        GetClassName(child, cls, cls.Capacity);
                        string className = cls.ToString();
                        string childStem = GetProcessExeStem(childPid);
                        if (!string.IsNullOrEmpty(childStem) &&
                            (string.Equals(className, "Windows.UI.Core.CoreWindow", StringComparison.Ordinal) || string.IsNullOrEmpty(resolvedChildStem)))
                        {
                            resolvedChildStem = childStem;
                            if (string.Equals(className, "Windows.UI.Core.CoreWindow", StringComparison.Ordinal)) return false;
                        }
                        return true;
                    }, IntPtr.Zero);
                }
                catch { }
                // Fail closed if UWP child process cannot be identified.
                return resolvedChildStem;
            }

            private static bool IsVerifiedUnswitchBrowserWindow(IntPtr hWnd, uint currentPid, int[] ownPorts)
            {
                if (!IsWindowVisible(hWnd)) return false;
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == 0 || pid == currentPid) return false;
                string stem = ResolveWindowExeStem(hWnd, pid);
                if (string.IsNullOrEmpty(stem) || !VerifiedBrowserExeStems.Contains(stem)) return false;
                StringBuilder sb = new StringBuilder(256);
                if (GetWindowText(hWnd, sb, sb.Capacity) <= 0) return false;
                return IsUnswitchTitle(sb.ToString(), ownPorts);
            }

            /// <summary>The frontmost window that shows Unswitch, or zero.</summary>
            private IntPtr FindUnswitchBrowserWindow()
            {
                uint currentPid = (uint)Process.GetCurrentProcess().Id;
                int[] portsSnapshot;
                lock (obsLock)
                {
                    portsSnapshot = (int[])obsOwnPorts.Clone();
                }
                IntPtr found = IntPtr.Zero;
                EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
                {
                    uint pid;
                    GetWindowThreadProcessId(hWnd, out pid);
                    if (pid == currentPid) return true;
                    if (!IsVerifiedUnswitchBrowserWindow(hWnd, currentPid, portsSnapshot)) return true;
                    found = hWnd;
                    return false;
                }, IntPtr.Zero);
                return found;
            }

            private void FocusUnswitchBrowserWindow()
            {
                try
                {
                    IntPtr found = FindUnswitchBrowserWindow();
                    if (found != IntPtr.Zero)
                    {
                        if (IsIconic(found)) ShowWindow(found, 9);
                        SetWindowPos(found, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
                        SetWindowPos(found, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
                        BringWindowToTop(found);
                        SetForegroundWindow(found);
                    }
                }
                catch
                {
                }
            }

            private bool SetUnswitchWindowOpacity(double opacity)
            {
                if (double.IsNaN(opacity) || double.IsInfinity(opacity)) opacity = 1.0;
                double clamped = Math.Max(0.2, Math.Min(1.0, opacity));
                uint currentPid = (uint)Process.GetCurrentProcess().Id;
                int[] portsSnapshot;
                lock (obsLock)
                {
                    portsSnapshot = (int[])obsOwnPorts.Clone();
                }

                lock (opacityLock)
                {
                    try
                    {
                        if (clamped >= 0.99)
                        {
                            foreach (KeyValuePair<IntPtr, int> kv in dimmedWindows)
                            {
                                IntPtr h = kv.Key;
                                if (!IsWindow(h)) continue;
                                try
                                {
                                    SetLayeredWindowAttributes(h, 0, 255, LWA_ALPHA);
                                    if ((kv.Value & WS_EX_LAYERED) == 0)
                                    {
                                        int curEx = GetWindowLong(h, GWL_EXSTYLE);
                                        SetWindowLong(h, GWL_EXSTYLE, curEx & ~WS_EX_LAYERED);
                                    }
                                }
                                catch { }
                            }
                            dimmedWindows.Clear();

                            // Safety sweep for any visible Unswitch browser window still carrying WS_EX_LAYERED.
                            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
                            {
                                if (!IsVerifiedUnswitchBrowserWindow(hWnd, currentPid, portsSnapshot)) return true;
                                try
                                {
                                    int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
                                    if ((exStyle & WS_EX_LAYERED) != 0)
                                    {
                                        SetLayeredWindowAttributes(hWnd, 0, 255, LWA_ALPHA);
                                    }
                                }
                                catch { }
                                return true;
                            }, IntPtr.Zero);
                            return true;
                        }

                        byte alpha = (byte)Math.Max(51, Math.Min(255, (int)Math.Round(clamped * 255.0)));
                        List<IntPtr> stale = new List<IntPtr>();
                        foreach (IntPtr tracked in dimmedWindows.Keys)
                        {
                            if (!IsWindow(tracked)) stale.Add(tracked);
                        }
                        foreach (IntPtr gone in stale) dimmedWindows.Remove(gone);

                        List<IntPtr> targets = new List<IntPtr>();
                        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
                        {
                            if (!IsVerifiedUnswitchBrowserWindow(hWnd, currentPid, portsSnapshot)) return true;
                            targets.Add(hWnd);
                            return true;
                        }, IntPtr.Zero);

                        int updated = 0;
                        foreach (IntPtr hWnd in targets)
                        {
                            try
                            {
                                int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
                                if (!dimmedWindows.ContainsKey(hWnd))
                                {
                                    dimmedWindows[hWnd] = exStyle;
                                }
                                if ((exStyle & WS_EX_LAYERED) == 0)
                                {
                                    SetWindowLong(hWnd, GWL_EXSTYLE, exStyle | WS_EX_LAYERED);
                                }
                                if (SetLayeredWindowAttributes(hWnd, 0, alpha, LWA_ALPHA))
                                {
                                    updated++;
                                }
                            }
                            catch { }
                        }
                        return updated > 0;
                    }
                    catch
                    {
                        return false;
                    }
                }
            }

            private static bool IsUnswitchTitle(string title, int[] ownPorts)
            {
                if (string.IsNullOrEmpty(title)) return false;
                if (Regex.IsMatch(title, @"\bunswitch\b", RegexOptions.IgnoreCase)) return true;
                if (ownPorts != null)
                {
                    foreach (int p in ownPorts)
                    {
                        if (p <= 0) continue;
                        if (title.IndexOf("localhost:" + p, StringComparison.OrdinalIgnoreCase) >= 0) return true;
                        if (title.IndexOf("127.0.0.1:" + p, StringComparison.OrdinalIgnoreCase) >= 0) return true;
                        if (title.IndexOf("[::1]:" + p, StringComparison.OrdinalIgnoreCase) >= 0) return true;
                    }
                }
                return false;
            }

            private static HashSet<string> ParseStringSet(Dictionary<string, object> args, string key)
            {
                HashSet<string> outSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (args == null || !args.ContainsKey(key) || args[key] == null) return outSet;
                IEnumerable items = args[key] as IEnumerable;
                if (items == null) return outSet;
                foreach (object item in items)
                {
                    string s = item as string;
                    if (string.IsNullOrEmpty(s)) continue;
                    string trimmed = s.Trim();
                    if (trimmed.Length == 0) continue;
                    outSet.Add(trimmed);
                    if (trimmed.StartsWith("win:", StringComparison.OrdinalIgnoreCase))
                    {
                        outSet.Add(trimmed.Substring(4));
                    }
                    if (trimmed.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                    {
                        outSet.Add(trimmed.Substring(0, trimmed.Length - 4));
                    }
                }
                return outSet;
            }

            private static int[] ParsePorts(Dictionary<string, object> args, string key)
            {
                if (args == null || !args.ContainsKey(key) || args[key] == null) return new int[] { 8787, 5173 };
                IEnumerable items = args[key] as IEnumerable;
                if (items == null) return new int[] { 8787, 5173 };
                List<int> list = new List<int>();
                foreach (object item in items)
                {
                    int v = ClampInt(item, 0, 1, 65535);
                    if (v > 0) list.Add(v);
                }
                return list.Count > 0 ? list.ToArray() : new int[] { 8787, 5173 };
            }

            private static bool IsBlockedAppOrTitle(string stem, string title, HashSet<string> extraBlocked)
            {
                if (string.IsNullOrEmpty(stem)) return true;
                if (BlockedExeStems.Contains(stem)) return true;
                if (extraBlocked != null && (extraBlocked.Contains(stem) || extraBlocked.Contains(stem + ".exe") || extraBlocked.Contains("win:" + stem)))
                {
                    return true;
                }
                if (!string.IsNullOrEmpty(title))
                {
                    string lowerTitle = title.ToLowerInvariant();
                    string[] blockedKeywords = new string[] {
                        "1password", "bitwarden", "keepass", "dashlane", "proton pass", "nordpass", "lastpass", "keeper",
                        "windows powershell", "command prompt", "task manager", "registry editor", "git bash", "windows terminal"
                    };
                    foreach (string kw in blockedKeywords)
                    {
                        if (lowerTitle.IndexOf(kw, StringComparison.Ordinal) >= 0) return true;
                    }
                }
                return false;
            }

            /// <summary>
            /// Probes Windows UI Automation IsPasswordProperty on the currently focused element
            /// (covering Chromium, Electron, Firefox, WPF, UWP, Qt, and Win32). Fails closed on error.
            /// Must be called on a background worker thread, never inside a low-level keyboard hook.
            /// </summary>
            private static bool IsUiaFocusedElementPassword()
            {
#if HAS_UIA
                try
                {
                    AutomationElement focused = AutomationElement.FocusedElement;
                    if (focused == null) return true;
                    if (focused.Current.IsPassword) return true;
                    string name = focused.Current.Name ?? "";
                    string autoId = focused.Current.AutomationId ?? "";
                    string combined = (name + " " + autoId).ToLowerInvariant();
                    if (Regex.IsMatch(combined, @"\b(password|passcode|pin|cvv|cvc|otp|secret|2fa|passphrase|senha)\b"))
                    {
                        return true;
                    }
                    return false;
                }
                catch
                {
                    // Fail closed if UI Automation cannot inspect the focused control.
                    return true;
                }
#else
                // Fail closed when UI Automation assemblies are unavailable.
                return true;
#endif
            }

            private static Rectangle GetAccurateWindowRect(IntPtr hWnd)
            {
                RECT rect;
                try
                {
                    if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) == 0)
                    {
                        if (rect.Right > rect.Left && rect.Bottom > rect.Top)
                        {
                            return Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
                        }
                    }
                }
                catch { }
                if (GetWindowRect(hWnd, out rect))
                {
                    return Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
                }
                return Rectangle.Empty;
            }

            private static bool IsWindowCloaked(IntPtr hWnd)
            {
                try
                {
                    int cloaked;
                    if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int))) == 0)
                    {
                        return cloaked != 0;
                    }
                }
                catch { }
                return false;
            }

            /// <summary>
            /// Walks higher-Z windows above `targetHwnd` and collects intersecting rectangles so
            /// overlapping always-on-top blocked windows (e.g. 1Password, terminals, dialogs) are masked out.
            /// </summary>
            private static List<Rectangle> CollectOverlappingHigherZRects(IntPtr targetHwnd, Rectangle capRect)
            {
                List<Rectangle> masks = new List<Rectangle>();
                uint currentPid = (uint)Process.GetCurrentProcess().Id;
                IntPtr cur = GetWindow(targetHwnd, GW_HWNDPREV);
                int guard = 0;
                while (cur != IntPtr.Zero && guard++ < 256)
                {
                    if (IsWindowVisible(cur) && !IsIconic(cur) && !IsWindowCloaked(cur))
                    {
                        uint pid;
                        GetWindowThreadProcessId(cur, out pid);
                        if (pid != currentPid)
                        {
                            Rectangle r = GetAccurateWindowRect(cur);
                            Rectangle inter = Rectangle.Intersect(r, capRect);
                            if (inter.Width >= 4 && inter.Height >= 4)
                            {
                                masks.Add(inter);
                            }
                        }
                    }
                    cur = GetWindow(cur, GW_HWNDPREV);
                }
                return masks;
            }

            private static bool TryGetSafeForegroundWindow(
                HashSet<string> extraBlocked,
                int[] ownPorts,
                bool checkUiaPassword,
                out IntPtr hwnd,
                out string appExe,
                out string windowTitle,
                out Rectangle bounds,
                out List<Rectangle> passwordRects,
                out bool passwordFocused)
            {
                hwnd = GetForegroundWindow();
                appExe = "";
                windowTitle = "";
                bounds = Rectangle.Empty;
                passwordRects = new List<Rectangle>();
                passwordFocused = false;
                if (hwnd == IntPtr.Zero || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;

                uint pid;
                uint threadId = GetWindowThreadProcessId(hwnd, out pid);
                if (pid == 0 || pid == (uint)Process.GetCurrentProcess().Id) return false;

                string stem = ResolveWindowExeStem(hwnd, pid);
                if (string.IsNullOrEmpty(stem)) return false;

                StringBuilder sb = new StringBuilder(512);
                GetWindowText(hwnd, sb, sb.Capacity);
                string title = sb.ToString();
                if (IsUnswitchTitle(title, ownPorts) || IsBlockedAppOrTitle(stem, title, extraBlocked)) return false;

                Rectangle winRect = GetAccurateWindowRect(hwnd);
                if (winRect.Width < 16 || winRect.Height < 16) return false;

                try
                {
                    GUITHREADINFO gti = new GUITHREADINFO();
                    gti.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
                    if (GetGUIThreadInfo(threadId, ref gti) && gti.hwndFocus != IntPtr.Zero)
                    {
                        int focusStyle = GetWindowLong(gti.hwndFocus, GWL_STYLE);
                        if ((focusStyle & ES_PASSWORD) != 0) passwordFocused = true;
                    }
                }
                catch { }

                if (!passwordFocused && checkUiaPassword)
                {
                    if (IsUiaFocusedElementPassword()) passwordFocused = true;
                }

                List<Rectangle> collected = new List<Rectangle>();
                try
                {
                    EnumChildWindows(hwnd, delegate(IntPtr child, IntPtr lParam)
                    {
                        if (!IsWindowVisible(child)) return true;
                        int style = GetWindowLong(child, GWL_STYLE);
                        if ((style & ES_PASSWORD) != 0)
                        {
                            RECT cr;
                            if (GetWindowRect(child, out cr) && cr.Right > cr.Left && cr.Bottom > cr.Top)
                            {
                                collected.Add(Rectangle.FromLTRB(cr.Left, cr.Top, cr.Right, cr.Bottom));
                            }
                        }
                        return true;
                    }, IntPtr.Zero);
                }
                catch { }

                appExe = stem + ".exe";
                windowTitle = title;
                bounds = winRect;
                passwordRects = collected;
                return true;
            }

            private static List<Rectangle> ParseRedactRects(Dictionary<string, object> args)
            {
                List<Rectangle> rects = new List<Rectangle>();
                if (args == null || !args.ContainsKey("redactRects") || args["redactRects"] == null) return rects;
                IEnumerable items = args["redactRects"] as IEnumerable;
                if (items == null) return rects;
                foreach (object item in items)
                {
                    Dictionary<string, object> rec = item as Dictionary<string, object>;
                    if (rec == null) continue;
                    int x = ClampInt(rec.ContainsKey("x") ? rec["x"] : null, -1, -32000, 32000);
                    int y = ClampInt(rec.ContainsKey("y") ? rec["y"] : null, -1, -32000, 32000);
                    int w = ClampInt(rec.ContainsKey("width") ? rec["width"] : null, 0, 0, 16000);
                    int h = ClampInt(rec.ContainsKey("height") ? rec["height"] : null, 0, 0, 16000);
                    if (w > 0 && h > 0) rects.Add(new Rectangle(x, y, w, h));
                }
                return rects;
            }

            private static ImageCodecInfo GetJpegEncoder()
            {
                ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
                foreach (ImageCodecInfo codec in codecs)
                {
                    if (codec.FormatID == ImageFormat.Jpeg.Guid) return codec;
                }
                return null;
            }

            private static string EncodeJpegBase64(Bitmap bmp, int quality)
            {
                ImageCodecInfo encoder = GetJpegEncoder();
                if (encoder == null)
                {
                    using (MemoryStream ms = new MemoryStream())
                    {
                        bmp.Save(ms, ImageFormat.Jpeg);
                        return Convert.ToBase64String(ms.ToArray());
                    }
                }
                using (EncoderParameters eps = new EncoderParameters(1))
                using (EncoderParameter ep = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality))
                using (MemoryStream ms = new MemoryStream())
                {
                    eps.Param[0] = ep;
                    bmp.Save(ms, encoder, eps);
                    byte[] raw = ms.ToArray();
                    if (raw.Length > 500 * 1024 && quality > 55)
                    {
                        return EncodeJpegBase64(bmp, 55);
                    }
                    if (raw.Length > 600 * 1024) return null;
                    return Convert.ToBase64String(raw);
                }
            }

            private static Dictionary<string, object> CaptureRedactedWindowInternal(
                string expectedApp,
                int maxSide,
                double? clickNormX,
                double? clickNormY,
                List<Rectangle> extraRedactRects,
                HashSet<string> extraBlocked,
                int[] ownPorts)
            {
                IntPtr hwnd;
                string appExe;
                string windowTitle;
                Rectangle winRect;
                List<Rectangle> pwRects;
                bool passwordFocused;
                if (!TryGetSafeForegroundWindow(extraBlocked, ownPorts, true, out hwnd, out appExe, out windowTitle, out winRect, out pwRects, out passwordFocused))
                {
                    return new Dictionary<string, object> { { "ok", false }, { "reason", "blocked-or-unavailable" } };
                }

                // Fail closed if a password field is focused and we do not have explicit redaction rectangles.
                if (passwordFocused && pwRects.Count == 0 && (extraRedactRects == null || extraRedactRects.Count == 0))
                {
                    return new Dictionary<string, object> { { "ok", false }, { "reason", "password-field-focused" } };
                }

                if (!string.IsNullOrEmpty(expectedApp))
                {
                    string expectedStem = expectedApp.Trim();
                    if (expectedStem.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) expectedStem = expectedStem.Substring(0, expectedStem.Length - 4);
                    string actualStem = appExe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? appExe.Substring(0, appExe.Length - 4) : appExe;
                    if (!string.Equals(expectedStem, actualStem, StringComparison.OrdinalIgnoreCase))
                    {
                        return new Dictionary<string, object> { { "ok", false }, { "reason", "app-mismatch" } };
                    }
                }

                Rectangle vs = SystemInformation.VirtualScreen;
                Rectangle capRect = Rectangle.Intersect(winRect, vs);
                if (capRect.Width < 16 || capRect.Height < 16)
                {
                    return new Dictionary<string, object> { { "ok", false }, { "reason", "bounds-empty" } };
                }

                int longest = Math.Max(capRect.Width, capRect.Height);
                double scale = longest > maxSide ? (double)maxSide / (double)longest : 1.0;
                int outW = Math.Max(16, (int)Math.Round(capRect.Width * scale));
                int outH = Math.Max(16, (int)Math.Round(capRect.Height * scale));

                List<Rectangle> overlapRects = CollectOverlappingHigherZRects(hwnd, capRect);
                List<Rectangle> allMasks = new List<Rectangle>(pwRects.Count + overlapRects.Count + (extraRedactRects != null ? extraRedactRects.Count : 0));
                foreach (Rectangle r in pwRects) allMasks.Add(r);
                foreach (Rectangle r in overlapRects) allMasks.Add(r);
                if (extraRedactRects != null)
                {
                    foreach (Rectangle r in extraRedactRects) allMasks.Add(r);
                }

                using (Bitmap rawBmp = new Bitmap(capRect.Width, capRect.Height, PixelFormat.Format24bppRgb))
                using (Graphics rawG = Graphics.FromImage(rawBmp))
                {
                    rawG.CopyFromScreen(capRect.Left, capRect.Top, 0, 0, capRect.Size, CopyPixelOperation.SourceCopy);

                    using (Bitmap outBmp = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
                    using (Graphics g = Graphics.FromImage(outBmp))
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        g.DrawImage(rawBmp, 0, 0, outW, outH);

                        if (clickNormX.HasValue && clickNormY.HasValue && !passwordFocused)
                        {
                            double absX = winRect.Left + clickNormX.Value * winRect.Width;
                            double absY = winRect.Top + clickNormY.Value * winRect.Height;
                            bool nearMask = false;
                            foreach (Rectangle mask in allMasks)
                            {
                                Rectangle expanded = Rectangle.Inflate(mask, 24, 24);
                                if (absX >= expanded.Left && absX <= expanded.Right && absY >= expanded.Top && absY <= expanded.Bottom)
                                {
                                    nearMask = true;
                                    break;
                                }
                            }
                            if (!nearMask)
                            {
                                float cx = (float)((absX - capRect.Left) * scale);
                                float cy = (float)((absY - capRect.Top) * scale);
                                float rad = 14f;
                                if (cx >= 0 && cy >= 0 && cx <= outW && cy <= outH)
                                {
                                    using (SolidBrush halo = new SolidBrush(Color.FromArgb(44, 242, 66, 40)))
                                    using (Pen outerWhite = new Pen(Color.FromArgb(235, 255, 255, 255), 3.5f))
                                    using (Pen innerRed = new Pen(Color.FromArgb(242, 242, 66, 40), 2.5f))
                                    {
                                        g.FillEllipse(halo, cx - rad, cy - rad, rad * 2f, rad * 2f);
                                        g.DrawEllipse(outerWhite, cx - rad, cy - rad, rad * 2f, rad * 2f);
                                        g.DrawEllipse(innerRed, cx - rad, cy - rad, rad * 2f, rad * 2f);
                                    }
                                }
                            }
                        }

                        // Always paint opaque black redaction masks LAST so neither password fields nor
                        // overlapping always-on-top windows can ever be exposed.
                        foreach (Rectangle mask in allMasks)
                        {
                            Rectangle clipped = Rectangle.Intersect(Rectangle.Inflate(mask, 2, 2), capRect);
                            if (clipped.Width <= 0 || clipped.Height <= 0) continue;
                            float mx = (float)((clipped.Left - capRect.Left) * scale);
                            float my = (float)((clipped.Top - capRect.Top) * scale);
                            float mw = Math.Max(4f, (float)(clipped.Width * scale));
                            float mh = Math.Max(4f, (float)(clipped.Height * scale));
                            g.FillRectangle(Brushes.Black, mx, my, mw, mh);
                        }

                        string b64 = EncodeJpegBase64(outBmp, 72);
                        if (string.IsNullOrEmpty(b64))
                        {
                            return new Dictionary<string, object> { { "ok", false }, { "reason", "too-large" } };
                        }
                        return new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "jpegBase64", b64 },
                            { "app", appExe },
                            { "window", ScrubSensitiveText(windowTitle) },
                            { "width", outW },
                            { "height", outH },
                        };
                    }
                }
            }

            private static Dictionary<string, object> CaptureWindowJpeg(Dictionary<string, object> args)
            {
                string expectedApp = args != null && args.ContainsKey("app") ? args["app"] as string : null;
                int maxSide = ClampInt(args != null && args.ContainsKey("maxSide") ? args["maxSide"] : null, 1280, 64, 1600);
                double? clickX = null;
                double? clickY = null;
                if (args != null && args.ContainsKey("clickX") && args.ContainsKey("clickY"))
                {
                    try
                    {
                        clickX = Convert.ToDouble(args["clickX"]);
                        clickY = Convert.ToDouble(args["clickY"]);
                    }
                    catch { clickX = null; clickY = null; }
                }
                List<Rectangle> extraRedact = ParseRedactRects(args);
                HashSet<string> extraBlocked = ParseStringSet(args, "extraBlocked");
                int[] ownPorts = ParsePorts(args, "ownPorts");
                return CaptureRedactedWindowInternal(expectedApp, maxSide, clickX, clickY, extraRedact, extraBlocked, ownPorts);
            }
        }
    }
}
