// Windows Fast-Forward observation hooks, global Alt+Shift+F hotkey watch, and hardware Escape monitor.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private const long MaxObservationDurationMs = 5 * 60 * 1000;

            private static string KeyNameForDisplay(int vkCode)
            {
                if (vkCode == 0x0D) return "Enter";
                if (vkCode == 0x09) return "Tab";
                if (vkCode == 0x2E) return "Delete";
                if (vkCode == 0x71) return "F2";
                if (vkCode == 0x21) return "PageUp";
                if (vkCode == 0x22) return "PageDown";
                if (vkCode >= 0x41 && vkCode <= 0x5A) return ((char)vkCode).ToString();
                if (vkCode >= 0x30 && vkCode <= 0x39) return ((char)vkCode).ToString();
                return "";
            }

            private void EnqueueObsItem(ObsInputItem item)
            {
                lock (obsQueueLock)
                {
                    if (obsQueue.Count > 256) obsQueue.Dequeue();
                    obsQueue.Enqueue(item);
                }
                try { obsQueueSignal.Set(); } catch { }
            }

            private bool StartObservationWatch(Dictionary<string, object> args)
            {
                lock (obsLock)
                {
                    if (disposed) return false;
                    obsShareTyped = args != null && args.ContainsKey("shareTypedContext") && args["shareTypedContext"] is bool && (bool)args["shareTypedContext"];
                    obsExtraBlocked.Clear();
                    foreach (string s in ParseStringSet(args, "extraBlocked")) obsExtraBlocked.Add(s);
                    obsOwnPorts = ParsePorts(args, "ownPorts");
                    obsStartedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

                    if (obsHookThread != null && obsHookThread.IsAlive) return true;
                    obsActive = true;

                    obsWorkerThread = new Thread(RunObservationWorker);
                    obsWorkerThread.IsBackground = true;
                    obsWorkerThread.Start();

                    SafeWaitSignal readySignal = new SafeWaitSignal();
                    bool startedOk = false;
                    obsHookThread = new Thread(delegate()
                    {
                        obsHookThreadId = GetCurrentThreadId();
                        bool signaled = false;
                        try
                        {
                            using (Process cur = Process.GetCurrentProcess())
                            using (ProcessModule mod = cur.MainModule)
                            {
                                IntPtr hMod = mod != null ? GetModuleHandle(mod.ModuleName) : IntPtr.Zero;
                                obsMouseHookHandle = SetWindowsHookEx(14, obsMouseHookDelegate, hMod, 0);
                                obsKeyHookHandle = SetWindowsHookEx(13, obsKeyboardHookDelegate, hMod, 0);
                            }
                            startedOk = (obsMouseHookHandle != IntPtr.Zero || obsKeyHookHandle != IntPtr.Zero);
                            if (!startedOk) obsActive = false;
                            signaled = true;
                            readySignal.Signal();
                            if (startedOk) Application.Run();
                        }
                        catch
                        {
                            obsActive = false;
                            if (!signaled) { signaled = true; readySignal.Signal(); }
                        }
                        finally
                        {
                            if (!signaled) readySignal.Signal();
                            if (obsMouseHookHandle != IntPtr.Zero)
                            {
                                UnhookWindowsHookEx(obsMouseHookHandle);
                                obsMouseHookHandle = IntPtr.Zero;
                            }
                            if (obsKeyHookHandle != IntPtr.Zero)
                            {
                                UnhookWindowsHookEx(obsKeyHookHandle);
                                obsKeyHookHandle = IntPtr.Zero;
                            }
                            obsHookThreadId = 0;
                        }
                    });
                    obsHookThread.IsBackground = true;
                    obsHookThread.SetApartmentState(ApartmentState.STA);
                    obsHookThread.Start();
                    readySignal.WaitAndRelease(3000);
                    return startedOk;
                }
            }

            private bool StopObservationWatch()
            {
                Thread hookT;
                uint hookTid;
                Thread workerT;
                lock (obsLock)
                {
                    obsActive = false;
                    hookT = obsHookThread;
                    hookTid = obsHookThreadId;
                    workerT = obsWorkerThread;
                    obsHookThread = null;
                    obsWorkerThread = null;
                }
                if (hookT != null && hookT.IsAlive && hookTid != 0)
                {
                    PostThreadMessage(hookTid, 0x0012, IntPtr.Zero, IntPtr.Zero);
                    hookT.Join(1500);
                }
                EnqueueObsItem(new ObsInputItem { Kind = 3 });
                if (workerT != null && workerT.IsAlive) workerT.Join(1500);
                lock (obsQueueLock) obsQueue.Clear();
                return false;
            }

            private IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
            {
                if (nCode >= 0 && obsActive)
                {
                    int msg = wParam.ToInt32();
                    if (msg == 0x0201 || msg == 0x0204)
                    {
                        MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                        if ((info.flags & 0x0001) == 0)
                        {
                            EnqueueObsItem(new ObsInputItem
                            {
                                Kind = 1,
                                IsRight = (msg == 0x0204),
                                X = info.pt.X,
                                Y = info.pt.Y,
                                Tick = Environment.TickCount,
                            });
                        }
                    }
                }
                return CallNextHookEx(obsMouseHookHandle, nCode, wParam, lParam);
            }

            private IntPtr ObsKeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
            {
                if (nCode >= 0 && obsActive && (wParam == (IntPtr)0x0100 || wParam == (IntPtr)0x0104))
                {
                    KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                    int vk = (int)info.vkCode;
                    bool injected = (info.flags & 0x10) != 0;
                    if (!injected && vk != 0x1B)
                    {
                        bool shift = (GetAsyncKeyState(0x10) & 0x8000) != 0;
                        bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
                        bool alt = (GetAsyncKeyState(0x12) & 0x8000) != 0;
                        bool isModifierOnly = (vk == 0x10 || vk == 0xA0 || vk == 0xA1 || vk == 0x11 || vk == 0xA2 || vk == 0xA3 || vk == 0x12 || vk == 0xA4 || vk == 0xA5 || vk == 0x5B || vk == 0x5C);
                        bool isHotkey = (alt && shift && !ctrl && vk == 0x46);
                        if (!isModifierOnly && !isHotkey)
                        {
                            EnqueueObsItem(new ObsInputItem
                            {
                                Kind = 2,
                                VkCode = vk,
                                ScanCode = (int)info.scanCode,
                                Shift = shift,
                                Ctrl = ctrl,
                                Alt = alt,
                                Tick = Environment.TickCount,
                            });
                        }
                    }
                }
                return CallNextHookEx(obsKeyHookHandle, nCode, wParam, lParam);
            }

            private void RunObservationWorker()
            {
                StringBuilder typedBuf = new StringBuilder();
                IntPtr typedHwnd = IntPtr.Zero;
                string typedApp = "";
                string typedWindow = "";
                long lastTypedAtMs = 0;
                long lastGenericTypedAtMs = 0;
                long lastClickShotAtMs = 0;

                Action flushTyped = delegate()
                {
                    if (typedBuf.Length == 0)
                    {
                        typedHwnd = IntPtr.Zero;
                        return;
                    }
                    string raw = typedBuf.ToString().Trim();
                    typedBuf.Length = 0;
                    if (obsShareTyped && !string.IsNullOrEmpty(raw) && !string.IsNullOrEmpty(typedApp))
                    {
                        string scrubbed = ScrubSensitiveText(raw);
                        if (scrubbed.Length > 120) scrubbed = scrubbed.Substring(0, 120);
                        SendEvent("observation_activity", new Dictionary<string, object>
                        {
                            { "kind", "typed" },
                            { "time", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                            { "app", typedApp },
                            { "window", ScrubSensitiveText(typedWindow) },
                            { "detail", "\"" + scrubbed + "\"" },
                        });
                    }
                    typedHwnd = IntPtr.Zero;
                };

                while (obsActive && !disposed)
                {
                    long loopNowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    if (obsStartedAtMs > 0 && loopNowMs - obsStartedAtMs > MaxObservationDurationMs)
                    {
                        obsActive = false;
                        ThreadPool.QueueUserWorkItem(delegate { StopObservationWatch(); });
                        break;
                    }

                    ObsInputItem item = null;
                    lock (obsQueueLock)
                    {
                        if (obsQueue.Count > 0) item = obsQueue.Dequeue();
                    }
                    if (item == null)
                    {
                        if (typedBuf.Length > 0 && loopNowMs - lastTypedAtMs >= 1200) flushTyped();
                        obsQueueSignal.WaitOne(250);
                        continue;
                    }
                    if (item.Kind == 3 || !obsActive) break;

                    HashSet<string> blockedSnapshot;
                    int[] portsSnapshot;
                    lock (obsLock)
                    {
                        blockedSnapshot = new HashSet<string>(obsExtraBlocked, StringComparer.OrdinalIgnoreCase);
                        portsSnapshot = (int[])obsOwnPorts.Clone();
                    }

                    IntPtr hwnd;
                    string appExe;
                    string windowTitle;
                    Rectangle winRect;
                    List<Rectangle> pwRects;
                    bool pwFocused;
                    // Run UI Automation IsPasswordProperty check on this background worker thread
                    // (never inside the low-level keyboard hook) and fail closed when uncertain.
                    if (!TryGetSafeForegroundWindow(blockedSnapshot, portsSnapshot, true, out hwnd, out appExe, out windowTitle, out winRect, out pwRects, out pwFocused))
                    {
                        typedBuf.Length = 0;
                        typedHwnd = IntPtr.Zero;
                        continue;
                    }

                    long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    if (item.Kind == 1)
                    {
                        flushTyped();
                        if (!winRect.Contains(item.X, item.Y)) continue;
                        double clickX = (double)(item.X - winRect.Left) / (double)Math.Max(1, winRect.Width);
                        double clickY = (double)(item.Y - winRect.Top) / (double)Math.Max(1, winRect.Height);
                        string jpegB64 = null;
                        if (!pwFocused && nowMs - lastClickShotAtMs >= 700)
                        {
                            Dictionary<string, object> shot = CaptureRedactedWindowInternal(null, 1280, clickX, clickY, null, blockedSnapshot, portsSnapshot);
                            if (shot.ContainsKey("ok") && shot["ok"] is bool && (bool)shot["ok"] && shot.ContainsKey("jpegBase64"))
                            {
                                jpegB64 = shot["jpegBase64"] as string;
                                lastClickShotAtMs = nowMs;
                            }
                        }
                        Dictionary<string, object> payload = new Dictionary<string, object>
                        {
                            { "kind", "clicked" },
                            { "time", nowMs },
                            { "app", appExe },
                            { "window", ScrubSensitiveText(windowTitle) },
                            { "detail", item.IsRight ? "right click" : "left click" },
                            { "x", item.X },
                            { "y", item.Y },
                            { "clickX", clickX },
                            { "clickY", clickY },
                        };
                        if (!string.IsNullOrEmpty(jpegB64)) payload["jpegBase64"] = jpegB64;
                        SendEvent("observation_activity", payload);
                        continue;
                    }

                    if (pwFocused)
                    {
                        typedBuf.Length = 0;
                        typedHwnd = IntPtr.Zero;
                        continue;
                    }

                    if (typedHwnd != hwnd || typedWindow != windowTitle)
                    {
                        flushTyped();
                    }

                    if (item.Ctrl && !item.Alt && (item.VkCode == 0x43 || item.VkCode == 0x58))
                    {
                        if (!obsShareTyped)
                        {
                            SendEvent("observation_activity", new Dictionary<string, object>
                            {
                                { "kind", "typed" },
                                { "time", nowMs },
                                { "app", appExe },
                                { "window", ScrubSensitiveText(windowTitle) },
                                { "detail", "typed text" },
                            });
                        }
                        else
                        {
                            uint beforeSeq = GetClipboardSequenceNumber();
                            IntPtr origHwnd = hwnd;
                            string origApp = appExe;
                            string origWin = windowTitle;
                            HashSet<string> clipBlocked = blockedSnapshot;
                            int[] clipPorts = portsSnapshot;
                            Thread clipThread = new Thread(delegate()
                            {
                                try
                                {
                                    Thread.Sleep(220);
                                    if (!obsActive || !obsShareTyped || disposed) return;
                                    if (GetClipboardSequenceNumber() == beforeSeq) return;
                                    IntPtr curHwnd; string curApp; string curWin; Rectangle curRect; List<Rectangle> curPw; bool curPwFocus;
                                    if (!TryGetSafeForegroundWindow(clipBlocked, clipPorts, true, out curHwnd, out curApp, out curWin, out curRect, out curPw, out curPwFocus)) return;
                                    if (curHwnd != origHwnd || curPwFocus) return;
                                    uint cfExclude = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
                                    if (cfExclude != 0 && IsClipboardFormatAvailable(cfExclude)) return;
                                    if (!Clipboard.ContainsText()) return;
                                    string clipText = Clipboard.GetText();
                                    if (string.IsNullOrEmpty(clipText)) return;
                                    string flat = Regex.Replace(clipText.Trim(), @"\s+", " ");
                                    string scrubbed = ScrubSensitiveText(flat).Trim();
                                    if (string.IsNullOrEmpty(scrubbed)) return;
                                    if (scrubbed.Length > 120) scrubbed = scrubbed.Substring(0, 120);
                                    SendEvent("observation_activity", new Dictionary<string, object>
                                    {
                                        { "kind", "copied" },
                                        { "time", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                                        { "app", origApp },
                                        { "window", ScrubSensitiveText(origWin) },
                                        { "detail", scrubbed },
                                    });
                                }
                                catch { }
                            });
                            clipThread.IsBackground = true;
                            clipThread.SetApartmentState(ApartmentState.STA);
                            clipThread.Start();
                        }
                        continue;
                    }

                    if (item.VkCode == 0x0D || item.VkCode == 0x09 || item.VkCode == 0x2E || item.VkCode == 0x71 || item.VkCode == 0x21 || item.VkCode == 0x22)
                    {
                        flushTyped();
                        string kName = KeyNameForDisplay(item.VkCode);
                        if (!string.IsNullOrEmpty(kName) && obsShareTyped)
                        {
                            SendEvent("observation_activity", new Dictionary<string, object>
                            {
                                { "kind", "typed" },
                                { "time", nowMs },
                                { "app", appExe },
                                { "window", ScrubSensitiveText(windowTitle) },
                                { "detail", "pressed " + kName },
                            });
                        }
                        continue;
                    }

                    if (item.Ctrl || item.Alt)
                    {
                        flushTyped();
                        string modKey = KeyNameForDisplay(item.VkCode);
                        if (obsShareTyped && item.Ctrl && !item.Alt && !string.IsNullOrEmpty(modKey))
                        {
                            SendEvent("observation_activity", new Dictionary<string, object>
                            {
                                { "kind", "typed" },
                                { "time", nowMs },
                                { "app", appExe },
                                { "window", ScrubSensitiveText(windowTitle) },
                                { "detail", "pressed Ctrl+" + (item.Shift ? "Shift+" : "") + modKey },
                            });
                        }
                        continue;
                    }

                    if (!obsShareTyped)
                    {
                        if (nowMs - lastGenericTypedAtMs >= 3000)
                        {
                            lastGenericTypedAtMs = nowMs;
                            SendEvent("observation_activity", new Dictionary<string, object>
                            {
                                { "kind", "typed" },
                                { "time", nowMs },
                                { "app", appExe },
                                { "window", ScrubSensitiveText(windowTitle) },
                                { "detail", "typed text" },
                            });
                        }
                        continue;
                    }

                    if (item.VkCode == 0x08)
                    {
                        if (typedBuf.Length > 0) typedBuf.Length -= 1;
                        lastTypedAtMs = nowMs;
                        continue;
                    }

                    byte[] keyState = new byte[256];
                    if (item.Shift) keyState[0x10] = 0x80;
                    if ((GetKeyState(0x14) & 0x0001) != 0) keyState[0x14] = 0x01;
                    uint dummyPid;
                    uint fgTid = GetWindowThreadProcessId(hwnd, out dummyPid);
                    IntPtr hkl = GetKeyboardLayout(fgTid);
                    StringBuilder uni = new StringBuilder(8);
                    int conv = ToUnicodeEx((uint)item.VkCode, (uint)item.ScanCode, keyState, uni, uni.Capacity, 0, hkl);
                    if (conv > 0)
                    {
                        for (int i = 0; i < conv; i++)
                        {
                            char c = uni[i];
                            if (!char.IsControl(c) && typedBuf.Length < 120) typedBuf.Append(c);
                        }
                        typedHwnd = hwnd;
                        typedApp = appExe;
                        typedWindow = windowTitle;
                        lastTypedAtMs = nowMs;
                    }
                }
                flushTyped();
            }

            private bool StartHotkeyWatch()
            {
                lock (hotkeyLock)
                {
                    if (disposed) return false;
                    if (hotkeyThread != null && hotkeyThread.IsAlive) return true;
                    SafeWaitSignal readySignal = new SafeWaitSignal();
                    bool startedOk = false;
                    hotkeyThread = new Thread(delegate()
                    {
                        hotkeyThreadId = GetCurrentThreadId();
                        bool registered = false;
                        bool signaled = false;
                        try
                        {
                            // MOD_ALT (0x1) | MOD_SHIFT (0x4) | MOD_NOREPEAT (0x4000), VK_F (0x46)
                            registered = RegisterHotKey(IntPtr.Zero, 1, 0x0001 | 0x0004 | 0x4000, 0x46);
                            startedOk = registered;
                            if (!registered)
                            {
                                log("global hotkey registration failed (Alt+Shift+F may already be in use)");
                            }
                            signaled = true;
                            readySignal.Signal();
                            if (registered)
                            {
                                MSG msg;
                                while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                                {
                                    if (msg.message == 0x0312 && msg.wParam == (IntPtr)1)
                                    {
                                        SendEvent("fastforward_hotkey", new Dictionary<string, object> { { "hotkey", "alt-shift-f" } });
                                    }
                                }
                            }
                        }
                        catch (Exception ex)
                        {
                            log("hotkey watch failed: " + ex.Message);
                            if (!signaled) { signaled = true; readySignal.Signal(); }
                        }
                        finally
                        {
                            if (!signaled) readySignal.Signal();
                            if (registered) UnregisterHotKey(IntPtr.Zero, 1);
                            hotkeyThreadId = 0;
                        }
                    });
                    hotkeyThread.IsBackground = true;
                    hotkeyThread.SetApartmentState(ApartmentState.STA);
                    hotkeyThread.Start();
                    readySignal.WaitAndRelease(3000);
                    return startedOk;
                }
            }

            private bool StopHotkeyWatch()
            {
                Thread t;
                uint tid;
                lock (hotkeyLock)
                {
                    t = hotkeyThread;
                    tid = hotkeyThreadId;
                    hotkeyThread = null;
                }
                if (t != null && t.IsAlive && tid != 0)
                {
                    PostThreadMessage(tid, 0x0012, IntPtr.Zero, IntPtr.Zero);
                    t.Join(1500);
                }
                return false;
            }

            private bool StartEscapeWatch()
            {
                lock (escapeLock)
                {
                    if (disposed) return false;
                    if (escapeThread != null && escapeThread.IsAlive) return true;
                    SafeWaitSignal readySignal = new SafeWaitSignal();
                    bool startedOk = false;
                    escapeThread = new Thread(delegate()
                    {
                        escapeThreadId = GetCurrentThreadId();
                        bool signaled = false;
                        try
                        {
                            using (Process cur = Process.GetCurrentProcess())
                            using (ProcessModule mod = cur.MainModule)
                            {
                                IntPtr hMod = mod != null ? GetModuleHandle(mod.ModuleName) : IntPtr.Zero;
                                hookHandle = SetWindowsHookEx(13, hookProcDelegate, hMod, 0);
                            }
                            startedOk = (hookHandle != IntPtr.Zero);
                            // Emit hardware_escape_state BEFORE releasing readySignal so the broker
                            // observes ready=true strictly before the escape_watch RPC reply arrives.
                            SendEvent("hardware_escape_state", new Dictionary<string, object> { { "ready", startedOk } });
                            signaled = true;
                            readySignal.Signal();
                            if (startedOk) Application.Run();
                        }
                        catch
                        {
                            SendEvent("hardware_escape_state", new Dictionary<string, object> { { "ready", false } });
                            if (!signaled) { signaled = true; readySignal.Signal(); }
                        }
                        finally
                        {
                            if (!signaled) readySignal.Signal();
                            if (hookHandle != IntPtr.Zero)
                            {
                                UnhookWindowsHookEx(hookHandle);
                                hookHandle = IntPtr.Zero;
                            }
                            escapeThreadId = 0;
                            SendEvent("hardware_escape_state", new Dictionary<string, object> { { "ready", false } });
                        }
                    });
                    escapeThread.IsBackground = true;
                    escapeThread.SetApartmentState(ApartmentState.STA);
                    escapeThread.Start();
                    readySignal.WaitAndRelease(3000);
                    return startedOk;
                }
            }

            private bool StopEscapeWatch()
            {
                Thread t;
                uint tid;
                lock (escapeLock)
                {
                    t = escapeThread;
                    tid = escapeThreadId;
                    escapeThread = null;
                }
                if (t != null && t.IsAlive && tid != 0)
                {
                    PostThreadMessage(tid, 0x0012, IntPtr.Zero, IntPtr.Zero);
                    t.Join(1500);
                }
                return false;
            }

            private IntPtr EscapeHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
            {
                if (nCode >= 0 && (wParam == (IntPtr)0x0100 || wParam == (IntPtr)0x0104))
                {
                    int vkCode = Marshal.ReadInt32(lParam);
                    if (vkCode == 0x1B)
                    {
                        ThreadPool.QueueUserWorkItem(delegate
                        {
                            SetUnswitchWindowOpacity(1.0);
                            StopObservationWatch();
                            KillActiveDesktopProcs(null, null);
                            // Sharing stops first, then its warning goes away.
                            SendEvent("hardware_escape", new Dictionary<string, object> { { "pressed", true } });
                            if (overlayManager != null) overlayManager.HideAll();
                        });
                    }
                }
                return CallNextHookEx(hookHandle, nCode, wParam, lParam);
            }
        }
    }
}
