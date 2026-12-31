// Two keyboard shortcuts that work in every app, off until someone turns them on in the menu of the icon. One opens the
// skills with the selected text, the other captures a part of the screen.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
#if HAS_UIA
using System.Windows.Automation;
using System.Windows.Automation.Text;
#endif

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        /// <summary>Receives the presses. Windows sends them to the thread of this window.</summary>
        internal sealed class ShortcutWindow : NativeWindow, IDisposable
        {
            public const int Skills = 1, ScreenPart = 2;
            private const int Pressed = 0x0312;
            // Ctrl, Alt and Shift, once for each press.
            private const uint Keys = 0x0002 | 0x0001 | 0x0004 | 0x4000;
            private readonly Action<int> pressed;

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

            [DllImport("user32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

            private ShortcutWindow(Action<int> pressed)
            {
                this.pressed = pressed;
                CreateHandle(new CreateParams());
            }

            /// <summary>Null when another program already uses one of them.</summary>
            public static ShortcutWindow Open(Action<int> pressed)
            {
                ShortcutWindow window = new ShortcutWindow(pressed);
                if (RegisterHotKey(window.Handle, Skills, Keys, 'U') && RegisterHotKey(window.Handle, ScreenPart, Keys, 'S')) return window;
                window.Dispose();
                return null;
            }

            protected override void WndProc(ref Message m)
            {
                if (m.Msg == Pressed) pressed(m.WParam.ToInt32());
                else base.WndProc(ref m);
            }

            public void Dispose()
            {
                if (Handle == IntPtr.Zero) return;
                UnregisterHotKey(Handle, Skills);
                UnregisterHotKey(Handle, ScreenPart);
                DestroyHandle();
            }
        }

        /// <summary>Whether the person turned them on. No page can write this file.</summary>
        internal static class ShortcutChoice
        {
            private static readonly string Place = Path.Combine(AppDataDir, "keyboard-shortcuts");

            public static bool On
            {
                get { return File.Exists(Place); }
                set
                {
                    if (value) File.WriteAllText(Place, "on");
                    else File.Delete(Place);
                }
            }
        }

        private sealed partial class WinHostBridgeHandler
        {
            private const int MaxSelectedLetters = 48 * 1024 + 1;

            /// <summary>
            /// What is selected in the window in front, read once because someone pressed the shortcut. Empty when there is nothing,
            /// when the app does not say, and for password fields, password managers and terminals.
            /// </summary>
            public static string SelectedText()
            {
#if HAS_UIA
                IntPtr front = GetForegroundWindow();
                uint pid;
                GetWindowThreadProcessId(front, out pid);
                if (front == IntPtr.Zero || pid == 0 || pid == (uint)Process.GetCurrentProcess().Id) return "";
                StringBuilder title = new StringBuilder(1024);
                GetWindowText(front, title, title.Capacity);
                if (IsBlockedAppOrTitle(ResolveWindowExeStem(front, pid), title.ToString(), null)) return "";
                string found = "";
                // An app that hangs never answers.
                Thread reader = new Thread(delegate() { found = ReadSelection(front); }) { IsBackground = true };
                reader.Start();
                return reader.Join(1500) ? found : "";
#else
                return "";
#endif
            }

#if HAS_UIA
            private static string ReadSelection(IntPtr front)
            {
                try
                {
                    AutomationElement element = AutomationElement.FocusedElement;
                    if (element == null || element.Current.IsPassword) return "";
                    // In a web page the focus can be on a link, while the page around it knows the selection.
                    for (int up = 0; element != null && up < 24; up++, element = TreeWalker.RawViewWalker.GetParent(element))
                    {
                        object pattern;
                        if (!element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) continue;
                        StringBuilder text = new StringBuilder();
                        foreach (TextPatternRange range in ((TextPattern)pattern).GetSelection())
                        {
                            if (text.Length > 0) text.Append('\n');
                            text.Append(range.GetText(MaxSelectedLetters));
                            if (text.Length >= MaxSelectedLetters) break;
                        }
                        if (text.ToString().Trim().Length > 0) return GetForegroundWindow() == front ? text.ToString() : "";
                    }
                }
                catch (ElementNotAvailableException) { }
                catch (InvalidOperationException) { }
                catch (COMException) { }
                return "";
            }
#endif
        }
    }
}
