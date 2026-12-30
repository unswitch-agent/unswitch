// Windows folders for sharing. Lists folder names for the folder picker, and attaches a chosen folder to the
// Unswitch WSL 2 distribution, which sees nothing else of the Windows drives.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private const int MaxListedFolders = 300;
            private static readonly Regex DrivePathRe = new Regex(@"^[A-Za-z]:\\[^:]*$");
            private readonly object attachLock = new object();

            [StructLayout(LayoutKind.Sequential)]
            private struct FILE_IDENTITY
            {
                public uint Attributes;
                public System.Runtime.InteropServices.ComTypes.FILETIME Created;
                public System.Runtime.InteropServices.ComTypes.FILETIME Accessed;
                public System.Runtime.InteropServices.ComTypes.FILETIME Written;
                public uint VolumeSerial;
                public uint SizeHigh;
                public uint SizeLow;
                public uint Links;
                public uint IndexHigh;
                public uint IndexLow;
            }

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FILE_IDENTITY identity);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            private static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint length, uint flags);

            private struct HostFolder
            {
                public string Path;
                public string Volume;
                public string Id;
            }

            /// <summary>The folder's real location, after links, short names and letter case, with its identity on the disk.</summary>
            private static HostFolder ResolveFolder(string asked)
            {
                if (string.IsNullOrEmpty(asked) || asked.Length > 4096 || !DrivePathRe.IsMatch(asked))
                    throw new InvalidOperationException("Choose a folder on a drive of this computer.");
                // Attributes only, sharing everything, so this never gets in the way of another program.
                using (SafeFileHandle handle = CreateFile(asked, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero))
                {
                    FILE_IDENTITY identity;
                    if (handle.IsInvalid || !GetFileInformationByHandle(handle, out identity))
                        throw new InvalidOperationException("That folder could not be found.");
                    if ((identity.Attributes & (uint)FileAttributes.Directory) == 0)
                        throw new InvalidOperationException("Choose a folder, not a file.");
                    string path = FinalPath(handle);
                    if (!DrivePathRe.IsMatch(path) || !IsLocalDrive(new DriveInfo(path.Substring(0, 1))))
                        throw new InvalidOperationException("Only folders on a drive of this computer can be shared, not network folders.");
                    return new HostFolder
                    {
                        Path = path.Length > 3 ? path.TrimEnd('\\') : path,
                        Volume = identity.VolumeSerial.ToString("x8"),
                        Id = (((ulong)identity.IndexHigh << 32) | identity.IndexLow).ToString(),
                    };
                }
            }

            /// <summary>The location after links, short names and letter case, or nothing when Windows has none.</summary>
            private static string FinalPath(SafeFileHandle handle)
            {
                StringBuilder name = new StringBuilder(4200);
                uint length = GetFinalPathNameByHandle(handle, name, (uint)name.Capacity, 0);
                return length > 4 && length < name.Capacity ? name.ToString().Substring(4) : "";
            }

            private static bool IsLocalDrive(DriveInfo drive)
            {
                return drive.DriveType == DriveType.Fixed || drive.DriveType == DriveType.Removable;
            }

            private static bool IsWithin(string root, string path)
            {
                return string.Equals(root, path, StringComparison.OrdinalIgnoreCase) ||
                    path.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
            }

            /// <summary>
            /// True for Windows, installed programs, app data and Unswitch's own files, for anything that holds them,
            /// and for the whole home folder. The runtime has rules by name. This one knows where Windows really keeps them.
            /// </summary>
            private bool IsProtectedFolder(string path)
            {
                string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                List<string> closed = new List<string> { appDataDir };
                foreach (Environment.SpecialFolder place in new Environment.SpecialFolder[]
                {
                    Environment.SpecialFolder.Windows, Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86,
                    Environment.SpecialFolder.CommonApplicationData, Environment.SpecialFolder.ApplicationData, Environment.SpecialFolder.LocalApplicationData,
                })
                {
                    closed.Add(Environment.GetFolderPath(place));
                }
                if (home.Length == 0 || IsWithin(path, RealPath(home))) return true;
                foreach (string place in closed)
                {
                    if (string.IsNullOrEmpty(place)) continue;
                    string real = RealPath(place);
                    if (IsWithin(real, path) || IsWithin(path, real)) return true;
                }
                return false;
            }

            private static string RealPath(string path)
            {
                try { return ResolveFolder(path).Path; }
                catch (InvalidOperationException) { return path; }
            }

            private Dictionary<string, object> ListFolders(Dictionary<string, object> args)
            {
                string asked = args.ContainsKey("path") ? args["path"] as string : null;
                string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                string path = ResolveFolder(string.IsNullOrEmpty(asked) ? home : asked).Path;
                List<string> names = new List<string>();
                bool unreadable = false;
                try
                {
                    foreach (DirectoryInfo folder in new DirectoryInfo(path).EnumerateDirectories())
                    {
                        // As in File Explorer. Windows hides its own folders and the links it keeps for old programs.
                        if ((folder.Attributes & (FileAttributes.Hidden | FileAttributes.System)) == 0 && !folder.Name.StartsWith(".", StringComparison.Ordinal))
                            names.Add(folder.Name);
                    }
                }
                catch (UnauthorizedAccessException) { unreadable = true; }
                catch (IOException) { unreadable = true; }
                names.Sort(StringComparer.CurrentCultureIgnoreCase);
                if (names.Count > MaxListedFolders) names.RemoveRange(MaxListedFolders, names.Count - MaxListedFolders);

                List<object> places = new List<object>();
                AddPlace(places, "Home", home);
                AddPlace(places, "Documents", Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments));
                AddPlace(places, "Desktop", Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
                AddPlace(places, "Downloads", Path.Combine(home, "Downloads"));
                AddPlace(places, "OneDrive", Environment.GetEnvironmentVariable("OneDrive"));
                foreach (DriveInfo drive in DriveInfo.GetDrives())
                {
                    if (IsLocalDrive(drive) && drive.IsReady) AddPlace(places, drive.Name.TrimEnd('\\'), drive.Name);
                }
                return new Dictionary<string, object>
                {
                    { "path", path }, { "home", RealPath(home) }, { "folders", names }, { "places", places },
                    { "unreadable", unreadable }, { "protected", IsProtectedFolder(path) },
                };
            }

            private static void AddPlace(List<object> places, string name, string path)
            {
                if (string.IsNullOrEmpty(path)) return;
                try { places.Add(new Dictionary<string, object> { { "name", name }, { "path", ResolveFolder(path).Path } }); }
                catch (InvalidOperationException) { /* Not on this computer, so there is nothing to offer. */ }
            }

            /// <summary>Checks one folder and, when asked, attaches it for the runtime's own user.</summary>
            private Dictionary<string, object> OpenHostFolder(Dictionary<string, object> args)
            {
                HostFolder folder = ResolveFolder(args.ContainsKey("path") ? args["path"] as string : null);
                if (IsProtectedFolder(folder.Path))
                    throw new InvalidOperationException("System folders, app data and your whole home folder cannot be shared. Choose a folder such as Documents.");
                // WSL puts the path in a list separated by these characters, where the rest would name another folder.
                if (folder.Path.IndexOfAny(new char[] { ',', ';' }) >= 0)
                    throw new InvalidOperationException("Windows cannot share a folder with a comma or semicolon in its path. Rename it first.");
                if (args.ContainsKey("attach") && args["attach"] is bool && (bool)args["attach"])
                {
                    RunAsDistributionOwner(
                        "umask 022\n" +
                        "target=" + ShellQuote(AttachedPath(folder.Path)) + "\n" +
                        "mkdir -p -- \"$target\"\n" +
                        "owner=$(id -u unswitch)\n" +
                        "group=$(id -g unswitch)\n" +
                        "mount -t drvfs -o \"metadata,case=off,uid=$owner,gid=$group,dmask=022,fmask=133,nosuid,nodev,noexec\" " +
                        ShellQuote(folder.Path) + " \"$target\"\n");
                }
                return new Dictionary<string, object> { { "path", folder.Path }, { "volume", folder.Volume }, { "id", folder.Id } };
            }

            private void DetachFolders(Dictionary<string, object> args)
            {
                object[] paths = args.ContainsKey("paths") ? args["paths"] as object[] : null;
                if (paths == null || paths.Length == 0) return;
                StringBuilder script = new StringBuilder("failed=0\n");
                foreach (object item in paths)
                {
                    string path = item as string;
                    if (path == null || path.Length <= 3 || !DrivePathRe.IsMatch(path)) throw new InvalidOperationException("Invalid folder.");
                    // Never remove the empty folder left behind: with a parent still attached, it is a real Windows folder.
                    script.Append("umount -l -- " + ShellQuote(AttachedPath(path)) + " || failed=1\n");
                }
                RunAsDistributionOwner(script + "exit \"$failed\"\n");
            }

            /// <summary>Must match `fromWindowsPath` in `shared/windows-paths.ts`.</summary>
            private static string AttachedPath(string windowsPath)
            {
                return "/windows/" + char.ToLowerInvariant(windowsPath[0]) + "/" + windowsPath.Substring(3).Replace('\\', '/');
            }

            private static string ShellQuote(string value)
            {
                return "'" + value.Replace("'", "'\\''") + "'";
            }

            /// <summary>Only the distribution's root can attach a folder. The runtime has no way to become root.</summary>
            private void RunAsDistributionOwner(string script)
            {
                ProcessStartInfo info = new ProcessStartInfo
                {
                    FileName = ResolveSystemBinary("wsl.exe"),
                    Arguments = "-d Unswitch -u root --exec /bin/sh -s",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                info.EnvironmentVariables.Remove("WSLENV");
                lock (attachLock)
                using (Process proc = new Process { StartInfo = info })
                {
                    proc.Start();
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    byte[] input = new UTF8Encoding(false).GetBytes("set -eu\nexport PATH=/usr/sbin:/usr/bin:/sbin:/bin\n" + script);
                    // Closing the writer instead could add a byte order mark, which the shell would try to run.
                    using (Stream stdin = proc.StandardInput.BaseStream) stdin.Write(input, 0, input.Length);
                    if (!proc.WaitForExit(20000))
                    {
                        try { proc.Kill(); } catch (InvalidOperationException) { /* It has just exited. */ }
                        throw new InvalidOperationException("Windows took too long to open this folder for Unswitch. Try again.");
                    }
                    if (proc.ExitCode != 0)
                    {
                        log("folder change failed: exit " + proc.ExitCode);
                        throw new InvalidOperationException("Windows could not open this folder for Unswitch. Restart Unswitch and try again.");
                    }
                }
            }
        }
    }
}
