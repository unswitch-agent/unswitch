// Drives the real launcher bridge over stdin/stdout. Compiled with the launcher sources in Windows tests.
using System;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using Microsoft.Win32;

public static class BridgeHarness
{
    [DllImport("advapi32.dll")]
    private static extern int RegOverridePredefKey(IntPtr hKey, IntPtr hNewKey);

    // The launcher then sees this throwaway key as HKEY_CURRENT_USER, so a test never changes what really starts at sign-in.
    private static void RedirectCurrentUser(string subKey)
    {
        RegistryKey target = Registry.CurrentUser.CreateSubKey(subKey);
        if (RegOverridePredefKey(new IntPtr(unchecked((int)0x80000001)), target.Handle.DangerousGetHandle()) != 0)
        {
            throw new InvalidOperationException("Could not redirect the registry.");
        }
        GC.KeepAlive(target);
    }

    [STAThread]
    public static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--check-recovery")
        {
            WindowsRecoveryChecks.Run();
            return 0;
        }
        if (args.Length == 1 && args[0] == "--check-file-menu")
        {
            WindowsFileMenuChecks.Run();
            return 0;
        }
        if (args.Length == 4 && args[0] == "--answer")
        {
            return WindowsConfirmChecks.Run(new IntPtr(long.Parse(args[1])), args[2], args[3]);
        }
        if (args.Length < 2) return 2;
        string registry = Environment.GetEnvironmentVariable("HARNESS_REGISTRY");
        if (registry != null) RedirectCurrentUser(registry);
        // Without a byte order mark: .NET would also send it to every program the launcher starts, ahead of the text to type.
        Console.InputEncoding = new System.Text.UTF8Encoding(false);
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        string secret = args[0];
        string appData = args[1];
        // As if these had been picked in File Explorer.
        UnswitchLauncher.Program.PickedFiles.Add(args.Skip(2));
        Type handlerType = typeof(UnswitchLauncher.Program).GetNestedType("WinHostBridgeHandler", BindingFlags.NonPublic);
        if (handlerType == null) return 3;
        // In place of the folder where Tailscale's Windows app is installed.
        string tailscale = Environment.GetEnvironmentVariable("HARNESS_TAILSCALE");
        if (tailscale != null) handlerType.GetField("tailscaleFolder", BindingFlags.NonPublic | BindingFlags.Static).SetValue(null, tailscale);
        object outLock = new object();
        Action<string> writeLine = delegate(string line)
        {
            lock (outLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        };
        Action<string> log = delegate(string msg)
        {
            Console.Error.WriteLine(msg);
        };
        using (IDisposable handler = (IDisposable)Activator.CreateInstance(handlerType, new object[] { secret, appData, writeLine, log }))
        {
            MethodInfo handleLine = handlerType.GetMethod("HandleLine", BindingFlags.Public | BindingFlags.Instance);
            FieldInfo prefixField = handlerType.GetField("FramePrefix", BindingFlags.Public | BindingFlags.Static);
            string prefix = (string)prefixField.GetValue(null);
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (!line.StartsWith(prefix, StringComparison.Ordinal)) continue;
                handleLine.Invoke(handler, new object[] { line.Substring(prefix.Length) });
            }
        }
        return 0;
    }
}
