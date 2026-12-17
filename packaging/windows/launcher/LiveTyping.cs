// Live Desktop on Windows: real keystrokes for whatever holds the keyboard focus in one selected window.
// Used when a box has no usable control, or when a page ignores text that was not typed.
// Nothing is typed unless the sharing pill is on screen and the global Escape key is being watched.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
#if HAS_UIA
using System.Windows.Automation;
#endif

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private const int LiveTypeTimeoutMs = 6000;
            private const int LiveHeldKeyWaitMs = 1000;
            // The broker sends long text in parts, so a stop takes effect between two of them.
            private const int MaxLiveTypeChars = 200;

            private const ushort VkShift = 0x10;
            private const ushort VkControl = 0x11;
            private const ushort VkReturn = 0x0D;
            private const ushort VkEnd = 0x23;

            private readonly LiveWorkSlot liveTypeSlot = new LiveWorkSlot();

            [StructLayout(LayoutKind.Sequential)]
            private struct LiveKeyInput
            {
                public ushort VirtualKey;
                public ushort Scan;
                public uint Flags;
                public uint Time;
                public IntPtr ExtraInfo;
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct LiveMouseInput
            {
                public int X;
                public int Y;
                public uint Data;
                public uint Flags;
                public uint Time;
                public IntPtr ExtraInfo;
            }

            // The mouse member is never used. It gives the union the size Windows expects.
            [StructLayout(LayoutKind.Explicit)]
            private struct LiveInputUnion
            {
                [FieldOffset(0)] public LiveMouseInput Mouse;
                [FieldOffset(0)] public LiveKeyInput Key;
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct LiveInput
            {
                public uint Type;
                public LiveInputUnion Data;
            }

            [DllImport("user32.dll", SetLastError = true)]
            private static extern uint SendInput(uint count, [In] LiveInput[] inputs, int size);

            private Dictionary<string, object> TypeLiveText(Dictionary<string, object> args)
            {
                string problem = LiveSharingProblem();
                Stopwatch clock = Stopwatch.StartNew();
                return problem != null ? LiveError(problem)
                    : liveTypeSlot.Run(LiveTypeTimeoutMs, delegate { return TypeLiveTextOnWorker(args, clock); });
            }

            private Dictionary<string, object> TypeLiveTextOnWorker(Dictionary<string, object> args, Stopwatch clock)
            {
                string text = args.ContainsKey("text") ? args["text"] as string ?? "" : "";
                if (text.Length == 0 || text.Length > MaxLiveTypeChars) return LiveError("INVALID_TEXT");
                foreach (char c in text)
                {
                    if (char.IsControl(c) && c != '\n' && c != '\t') return LiveError("INVALID_TEXT");
                }
                LiveWindowState window;
                string error = ReadLiveWindow(args, out window);
                if (error != null) return LiveError(error);
#if HAS_UIA
                // A key the user is holding would turn typed letters into shortcuts.
                for (int waited = 0; AnyModifierHeld(); waited += 50)
                {
                    if (waited >= LiveHeldKeyWaitMs) return LiveError("KEYS_HELD");
                    Thread.Sleep(50);
                }
                // Keys go to the focused control of the window in front, so check both last.
                if (GetForegroundWindow() != window.Hwnd || !IsWindowEnabled(window.Hwnd)) return LiveError("WINDOW_MISMATCH");
                AutomationElement focused;
                try
                {
                    focused = AutomationElement.FocusedElement;
                    if (focused == null || !LiveControlBelongsTo(focused, window.Hwnd)) return LiveError("INSPECTION_FAILED");
                    if (DescribeLiveControl(focused).IsSecure) return LiveError("SECURE_FIELD");
                    if (!LiveWritableField(focused)) return LiveError("INSPECTION_FAILED");
                    string expected = args.ContainsKey("focusedId") ? args["focusedId"] as string : null;
                    if (string.IsNullOrEmpty(expected) || expected != LiveFocusId(focused, window)) return LiveError("WINDOW_MISMATCH");
                }
                catch (Exception)
                {
                    return LiveError("INSPECTION_FAILED");
                }
                List<LiveInput> keys = new List<LiveInput>();
                if (args.ContainsKey("toEnd") && args["toEnd"] is bool && (bool)args["toEnd"]) AddLiveChord(keys, VkControl, VkEnd);
                foreach (char c in text)
                {
                    // Return alone sends the message in most chat boxes. With Shift it only starts a new line.
                    if (c == '\n') AddLiveChord(keys, VkShift, VkReturn);
                    else
                    {
                        keys.Add(LiveKey(0, c, false));
                        keys.Add(LiveKey(0, c, true));
                    }
                }
                LiveInput[] inputs = keys.ToArray();
                // Inspection can stall or let focus move. Never send a late part to a new control.
                error = LiveSharingProblem();
                if (error != null) return LiveError(error);
                LiveWindowState current;
                error = ReadLiveWindow(args, out current);
                if (error != null) return LiveError(error);
                if (current.Pid != window.Pid || current.Title != window.Title || !focused.Current.HasKeyboardFocus ||
                    GetForegroundWindow() != window.Hwnd || !IsWindowEnabled(window.Hwnd)) return LiveError("WINDOW_MISMATCH");
                if (AnyModifierHeld()) return LiveError("KEYS_HELD");
                if (clock.ElapsedMilliseconds >= LiveTypeTimeoutMs) return LiveError("CAPTURE_TIMEOUT");
                uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(LiveInput)));
                if (sent != inputs.Length)
                {
                    LiveInput[] release = new[] { LiveKey(VkShift, '\0', true), LiveKey(VkControl, '\0', true) };
                    SendInput((uint)release.Length, release, Marshal.SizeOf(typeof(LiveInput)));
                    Dictionary<string, object> blocked = LiveError("INPUT_BLOCKED");
                    blocked["partial"] = sent > 0;
                    return blocked;
                }
                return new Dictionary<string, object> { { "ok", true }, { "app", window.Stem + ".exe" } };
#else
                return LiveError("INSPECTION_FAILED");
#endif
            }

            /// <summary>True for this window and for its own menus and dialogs.</summary>
            private static bool IsLiveWindowInFront(IntPtr hwnd)
            {
                IntPtr front = GetForegroundWindow();
                return front != IntPtr.Zero && GetAncestor(front, 3) == GetAncestor(hwnd, 3);
            }

            private static bool IsLiveWebWindow(IntPtr hwnd)
            {
                bool web = IsWebHostClass(WindowClass(hwnd));
                if (!web) EnumChildWindows(hwnd, delegate(IntPtr child, IntPtr lParam) { web = IsWebHostClass(WindowClass(child)); return !web; }, IntPtr.Zero);
                return web;
            }

            private static bool AnyModifierHeld()
            {
                foreach (int key in new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C })
                {
                    if ((GetAsyncKeyState(key) & 0x8000) != 0) return true;
                }
                return false;
            }

            private static void AddLiveChord(List<LiveInput> keys, ushort modifier, ushort key)
            {
                keys.Add(LiveKey(modifier, '\0', false));
                keys.Add(LiveKey(key, '\0', false));
                keys.Add(LiveKey(key, '\0', true));
                keys.Add(LiveKey(modifier, '\0', true));
            }

            /// <summary>One key event. Without a virtual key, it types the character itself, whatever the keyboard layout.</summary>
            private static LiveInput LiveKey(ushort virtualKey, char character, bool up)
            {
                uint flags = (virtualKey == 0 ? 4u : virtualKey == VkEnd ? 1u : 0u) | (up ? 2u : 0u);
                return new LiveInput
                {
                    Type = 1,
                    Data = new LiveInputUnion { Key = new LiveKeyInput { VirtualKey = virtualKey, Scan = virtualKey == 0 ? character : (ushort)0, Flags = flags } },
                };
            }

#if HAS_UIA
            private static string LiveFocusId(AutomationElement element, LiveWindowState window)
            {
                int[] id = element.GetRuntimeId();
                if (id == null || id.Length == 0 || id.Length > 96) return "";
                // A host can reuse an editor when changing documents. Stop if either identity changes.
                string identity = window.Pid.ToString(CultureInfo.InvariantCulture) + "." + string.Join(".", id) + ":" + window.Title;
                using (SHA256 hash = SHA256.Create()) return Convert.ToBase64String(hash.ComputeHash(Encoding.Unicode.GetBytes(identity)));
            }

            private static bool LiveWritableField(AutomationElement element)
            {
                if (!element.Current.IsEnabled || !element.Current.HasKeyboardFocus) return false;
                object pattern;
                if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return !((ValuePattern)pattern).Current.IsReadOnly;
                if (!element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return false;
                object readOnly = ((TextPattern)pattern).DocumentRange.GetAttributeValue(TextPattern.IsReadOnlyAttribute);
                return readOnly is bool && !(bool)readOnly;
            }

            /// <summary>
            /// How to fill the focused box. "plain" can simply be given a new value: every box outside a web page, and an ordinary
            /// page field with text in it. A page box that is empty ("none") or holds formatted text ("rich") needs real keystrokes,
            /// because a page editor ignores text that was not typed. Only this word is reported, never the text.
            /// </summary>
            private static string LiveTextState(AutomationElement element)
            {
                if (!IsInsideLivePage(element)) return "plain";
                object pattern;
                bool hasParts = TreeWalker.RawViewWalker.GetFirstChild(element) != null;
                if (!element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return hasParts ? "rich" : "none";
                string text = ((ValuePattern)pattern).Current.Value ?? "";
                // Editors keep invisible characters in an empty box.
                if (text.Trim(' ', '\r', '\n', '\t', '\u00A0', '\u200B', '\uFEFF').Length == 0) return "none";
                return hasParts ? "rich" : "plain";
            }

            private static bool IsInsideLivePage(AutomationElement element)
            {
                AutomationElement current = TreeWalker.RawViewWalker.GetParent(element);
                for (int i = 0; current != null && i < 96; i++)
                {
                    if (current.Current.ControlType == ControlType.Document) return true;
                    current = TreeWalker.RawViewWalker.GetParent(current);
                }
                return false;
            }
#endif
        }
    }
}
