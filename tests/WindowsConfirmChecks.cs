// Finds the launcher's question from outside, as a person would, and answers it. Compiled with the launcher in Windows tests.
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class WindowsConfirmChecks
{
    private const uint WM_CLOSE = 0x0010, BM_CLICK = 0x00F5, GW_HWNDNEXT = 2, GW_OWNER = 4;

    private delegate bool WindowCallback(IntPtr window, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string className, string title);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr window, uint relation);

    [DllImport("user32.dll")]
    private static extern IntPtr GetTopWindow(IntPtr parent);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder text, int length);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr window, uint message, IntPtr first, IntPtr second);

    /// <summary>Prints whether the question belongs to the window, is above it and has the keyboard, then answers.</summary>
    internal static int Run(IntPtr browser, string title, string answer)
    {
        IntPtr question = IntPtr.Zero;
        for (int attempt = 0; attempt < 100 && (question == IntPtr.Zero || !IsWindowVisible(question)); attempt++)
        {
            Thread.Sleep(100);
            question = FindWindow(null, title);
        }
        if (question == IntPtr.Zero) return 4;
        Thread.Sleep(500);
        bool above = false;
        for (IntPtr window = GetTopWindow(IntPtr.Zero); window != IntPtr.Zero && window != browser; window = GetWindow(window, GW_HWNDNEXT))
        {
            if (window == question) above = true;
        }
        Console.Out.WriteLine("owned=" + (GetWindow(question, GW_OWNER) == browser) + " above=" + above + " foreground=" + (GetForegroundWindow() == question));
        if (answer == "close") PostMessage(question, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        else if (answer == "allow")
        {
            EnumChildWindows(question, delegate(IntPtr child, IntPtr data)
            {
                StringBuilder text = new StringBuilder(32);
                GetWindowText(child, text, text.Capacity);
                if (text.ToString() != "Allow") return true;
                PostMessage(child, BM_CLICK, IntPtr.Zero, IntPtr.Zero);
                return false;
            }, IntPtr.Zero);
        }
        return 0;
    }
}
