// The UI Automation adapter needs the interactive desktop. Run its CLI with privileges
// stripped, only the three pipe handles, an enforced firewall policy and a single-process job.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private static object FirewallProperty(object target, string name, params object[] args)
            {
                return target.GetType().InvokeMember(name, BindingFlags.GetProperty, null, target, args);
            }

            private static void CheckDesktopFirewall(string executable)
            {
                object policy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2", true));
                try
                {
                    foreach (int profile in new int[] { 1, 2, 4 })
                        if (!(bool)FirewallProperty(policy, "FirewallEnabled", profile))
                            throw new InvalidOperationException("Desktop automation requires Windows Firewall.");
                    if (Convert.ToInt32(FirewallProperty(policy, "LocalPolicyModifyState")) != 0)
                        throw new InvalidOperationException("Cannot verify local Windows Firewall policy.");
                    object rules = FirewallProperty(policy, "Rules");
                    foreach (int direction in new int[] { 1, 2 })
                    {
                        object rule = rules.GetType().InvokeMember("Item", BindingFlags.InvokeMethod,
                            null, rules, new object[] { "Unswitch Desktop Block " + direction });
                        if (!(bool)FirewallProperty(rule, "Enabled") || Convert.ToInt32(FirewallProperty(rule, "Action")) != 0 ||
                            Convert.ToInt32(FirewallProperty(rule, "Direction")) != direction ||
                            Convert.ToInt32(FirewallProperty(rule, "Protocol")) != 256 ||
                            (Convert.ToInt32(FirewallProperty(rule, "Profiles")) & 7) != 7 ||
                            !String.Equals(Convert.ToString(FirewallProperty(rule, "ApplicationName")), executable, StringComparison.OrdinalIgnoreCase) ||
                            Convert.ToString(FirewallProperty(rule, "RemoteAddresses")) != "*" ||
                            Convert.ToString(FirewallProperty(rule, "LocalAddresses")) != "*" ||
                            !String.Equals(Convert.ToString(FirewallProperty(rule, "InterfaceTypes")), "All", StringComparison.OrdinalIgnoreCase) ||
                            FirewallProperty(rule, "Interfaces") != null ||
                            !String.IsNullOrEmpty(Convert.ToString(FirewallProperty(rule, "ServiceName"))))
                            throw new InvalidOperationException("Incomplete desktop firewall policy.");
                    }
                }
                catch (COMException ex)
                {
                    throw new InvalidOperationException("Configure the Unswitch desktop firewall rules before enabling Computer Use.", ex);
                }
                finally { Marshal.FinalReleaseComObject(policy); }
            }

            [StructLayout(LayoutKind.Sequential)]
            private struct StartupInfoEx
            {
                public int Size;
                public IntPtr Reserved, Desktop, Title;
                public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
                public ushort Show, ReservedLength;
                public IntPtr ReservedData, Input, Output, Error, Attributes;
            }
            [StructLayout(LayoutKind.Sequential)]
            private struct CreatedProcess
            {
                public IntPtr Process, Thread;
                public int Id, ThreadId;
            }
            [DllImport("advapi32.dll", SetLastError = true)]
            private static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disableCount, IntPtr disable,
                uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr result);
            [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            private static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder command,
                IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags,
                IntPtr environment, string cwd, ref StartupInfoEx startup, out CreatedProcess child);
            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value,
                IntPtr size, IntPtr previous, IntPtr returned);
            [DllImport("kernel32.dll")]
            private static extern void DeleteProcThreadAttributeList(IntPtr list);
            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern uint ResumeThread(IntPtr thread);
            [DllImport("kernel32.dll")]
            private static extern bool TerminateProcess(IntPtr process, uint code);

            private static void RequireNative(bool result)
            {
                if (!result) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }

            private Process StartDesktopRestricted(ProcessStartInfo psi, ActiveDesktopProc tracked,
                AnonymousPipeServerStream input, AnonymousPipeServerStream output, AnonymousPipeServerStream errors)
            {
                CheckDesktopFirewall(psi.FileName);
                using (var identity = System.Security.Principal.WindowsIdentity.GetCurrent())
                    if (new System.Security.Principal.WindowsPrincipal(identity).IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator))
                        throw new InvalidOperationException("Run Unswitch as a standard user.");
                return StartConfined(psi, tracked, input, output, errors);
            }

            /// <summary>Starts a program without privileges, with only these three pipes, in a job that ends with the launcher.</summary>
            private Process StartConfined(ProcessStartInfo psi, ActiveDesktopProc tracked,
                AnonymousPipeServerStream input, AnonymousPipeServerStream output, AnonymousPipeServerStream errors)
            {
                IntPtr token = IntPtr.Zero, restricted = IntPtr.Zero, env = IntPtr.Zero, handles = IntPtr.Zero;
                StartupInfoEx si = new StartupInfoEx();
                CreatedProcess child = new CreatedProcess();
                bool initialized = false, running = false;
                try
                {
                    using (Process self = Process.GetCurrentProcess())
                        RequireNative(OpenProcessToken(self.Handle, 0x000B, out token));
                    RequireNative(CreateRestrictedToken(token, 1, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted));
                    si.Size = Marshal.SizeOf(typeof(StartupInfoEx));
                    si.Flags = 0x100; // STARTF_USESTDHANDLES
                    si.Input = input.ClientSafePipeHandle.DangerousGetHandle();
                    si.Output = output.ClientSafePipeHandle.DangerousGetHandle();
                    si.Error = errors.ClientSafePipeHandle.DangerousGetHandle();
                    IntPtr bytes = IntPtr.Zero;
                    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
                    if (bytes == IntPtr.Zero) throw new InvalidOperationException("Cannot restrict inherited handles.");
                    si.Attributes = Marshal.AllocHGlobal(bytes);
                    RequireNative(InitializeProcThreadAttributeList(si.Attributes, 1, 0, ref bytes));
                    initialized = true;
                    handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
                    Marshal.Copy(new IntPtr[] { si.Input, si.Output, si.Error }, 0, handles, 3);
                    RequireNative(UpdateProcThreadAttribute(si.Attributes, 0, new IntPtr(0x20002), handles,
                        new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
                    List<string> variables = new List<string>();
                    foreach (string key in psi.EnvironmentVariables.Keys) variables.Add(key + "=" + psi.EnvironmentVariables[key]);
                    variables.Sort(StringComparer.OrdinalIgnoreCase);
                    env = Marshal.StringToHGlobalUni(String.Join("\0", variables.ToArray()) + "\0");
                    StringBuilder command = new StringBuilder(QuoteWindowsArg(psi.FileName) + " " + psi.Arguments);
                    // CREATE_SUSPENDED, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT.
                    RequireNative(CreateProcessAsUserW(restricted, psi.FileName, command, IntPtr.Zero, IntPtr.Zero,
                        true, 0x08080404, env, psi.WorkingDirectory, ref si, out child));
                    input.DisposeLocalCopyOfClientHandle();
                    output.DisposeLocalCopyOfClientHandle();
                    errors.DisposeLocalCopyOfClientHandle();
                    lock (procLock)
                    {
                        if (tracked.Cancelled) throw new OperationCanceledException();
                        tracked.Process = Process.GetProcessById(child.Id);
                        tracked.JobHandle = CreateKillOnCloseJob(tracked.Process);
                        if (tracked.JobHandle == IntPtr.Zero) throw new InvalidOperationException("Process confinement failed.");
                        RequireNative(ResumeThread(child.Thread) == 1);
                        running = true;
                        return tracked.Process;
                    }
                }
                finally
                {
                    if (child.Process != IntPtr.Zero && !running) TerminateProcess(child.Process, 1);
                    if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
                    if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
                    if (initialized) DeleteProcThreadAttributeList(si.Attributes);
                    Marshal.FreeHGlobal(si.Attributes);
                    Marshal.FreeHGlobal(handles);
                    Marshal.FreeHGlobal(env);
                    if (restricted != IntPtr.Zero) CloseHandle(restricted);
                    if (token != IntPtr.Zero) CloseHandle(token);
                }
            }
        }
    }
}
