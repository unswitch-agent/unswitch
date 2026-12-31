// Starts Unswitch when this Windows user signs in, through the per-user Run key (no administrator rights).
// The command is fixed here. The broker can only turn it on or off, and asks on this computer before turning it on.
using System;
using System.Windows.Forms;
using Microsoft.Win32;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private const string StartupValueName = "Unswitch";
            private const string StartupRunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
            // Windows Settings and Task Manager keep their own off switch here. An odd first byte means off.
            private const string StartupApprovedKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

            private static string StartupCommand()
            {
                return "\"" + Application.ExecutablePath + "\" --background";
            }

            private static bool IsStartupEnabled()
            {
                using (RegistryKey run = Registry.CurrentUser.OpenSubKey(StartupRunKey))
                using (RegistryKey approved = Registry.CurrentUser.OpenSubKey(StartupApprovedKey))
                {
                    string command = run == null ? null : run.GetValue(StartupValueName) as string;
                    byte[] choice = approved == null ? null : approved.GetValue(StartupValueName) as byte[];
                    bool turnedOffInWindows = choice != null && choice.Length > 0 && (choice[0] & 1) == 1;
                    return string.Equals(command, StartupCommand(), StringComparison.OrdinalIgnoreCase) && !turnedOffInWindows;
                }
            }

            private static void SetStartup(bool enabled)
            {
                using (RegistryKey run = Registry.CurrentUser.CreateSubKey(StartupRunKey))
                {
                    if (enabled) run.SetValue(StartupValueName, StartupCommand());
                    else run.DeleteValue(StartupValueName, false);
                }
                // The person just chose again in Unswitch, so an earlier choice in Windows Settings no longer applies.
                using (RegistryKey approved = Registry.CurrentUser.OpenSubKey(StartupApprovedKey, true))
                {
                    if (approved != null) approved.DeleteValue(StartupValueName, false);
                }
            }
        }
    }
}
