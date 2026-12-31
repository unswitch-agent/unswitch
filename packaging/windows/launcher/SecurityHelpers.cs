// Shared cryptography, owner-only ACLs, safe binary path checks, and race-free wait signals
// for the Windows tray launcher and WinHostBridgeHandler.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private static readonly SecurityIdentifier LocalSystemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        private static readonly SecurityIdentifier BuiltinAdminsSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);

        /// <summary>
        /// Reference-counted wrapper around ManualResetEvent that prevents ObjectDisposedException
        /// when a waiter times out before a background worker calls Signal().
        /// </summary>
        private sealed class SafeWaitSignal
        {
            private readonly ManualResetEvent handle = new ManualResetEvent(false);
            private int remainingOwners = 2; // 1 = waiter, 1 = worker

            public void Signal()
            {
                try { handle.Set(); } catch { }
                Release();
            }

            public bool WaitAndRelease(int timeoutMs)
            {
                bool signaled = false;
                try { signaled = handle.WaitOne(timeoutMs); } catch { }
                Release();
                return signaled;
            }

            private void Release()
            {
                if (Interlocked.Decrement(ref remainingOwners) == 0)
                {
                    try { handle.Dispose(); } catch { }
                }
            }
        }

        private static string RandomHex(int bytesCount)
        {
            byte[] buf = new byte[bytesCount];
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(buf);
            }
            StringBuilder sb = new StringBuilder(bytesCount * 2);
            foreach (byte b in buf) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }

        private static string HmacSha256Hex(string secretKey, string message)
        {
            using (HMACSHA256 hmac = new HMACSHA256(Encoding.UTF8.GetBytes(secretKey)))
            {
                byte[] tag = hmac.ComputeHash(Encoding.UTF8.GetBytes(message));
                StringBuilder sb = new StringBuilder(tag.Length * 2);
                foreach (byte b in tag) sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }

        private static string Sha256Hex(string message)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes(message ?? ""));
                StringBuilder sb = new StringBuilder(digest.Length * 2);
                foreach (byte b in digest) sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }

        private static bool ConstantTimeEquals(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        private static Icon LoadAppIcon(string appDataDir)
        {
            try
            {
                string ico = Path.Combine(appDataDir, "bin", "unswitch.ico");
                if (File.Exists(ico)) return new Icon(ico);
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                return null;
            }
        }

        private static string ResolveSystemBinary(string relativePath)
        {
            string sysDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
            if (!string.IsNullOrEmpty(sysDir))
            {
                string candidate = Path.Combine(sysDir, relativePath);
                if (File.Exists(candidate)) return candidate;
            }
            string sysRoot = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";
            return Path.Combine(sysRoot, "System32", relativePath);
        }

        private static bool HasReparsePointInPath(string fullPath)
        {
            try
            {
                string current = Path.GetFullPath(fullPath);
                string root = Path.GetPathRoot(current);
                while (!string.IsNullOrEmpty(current) && !string.Equals(current, root, StringComparison.OrdinalIgnoreCase))
                {
                    if (File.Exists(current) || Directory.Exists(current))
                    {
                        if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                        {
                            return true;
                        }
                    }
                    string parent = Path.GetDirectoryName(current);
                    if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase)) break;
                    current = parent;
                }
                return false;
            }
            catch
            {
                return true;
            }
        }

        private static DirectorySecurity BuildOwnerOnlyDirSecurity(SecurityIdentifier owner)
        {
            DirectorySecurity ds = new DirectorySecurity();
            ds.SetAccessRuleProtection(true, false);
            ds.AddAccessRule(new FileSystemAccessRule(
                owner,
                FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None,
                AccessControlType.Allow
            ));
            return ds;
        }

        private static FileSecurity BuildOwnerOnlyFileSecurity(SecurityIdentifier owner)
        {
            FileSecurity fs = new FileSecurity();
            fs.SetAccessRuleProtection(true, false);
            fs.AddAccessRule(new FileSystemAccessRule(
                owner,
                FileSystemRights.FullControl,
                AccessControlType.Allow
            ));
            return fs;
        }

        private static void EnsureOwnerOnlyDir(string dirPath)
        {
            SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
            if (!Directory.Exists(dirPath))
            {
                if (currentUser != null) Directory.CreateDirectory(dirPath, BuildOwnerOnlyDirSecurity(currentUser));
                else Directory.CreateDirectory(dirPath);
            }
            if (HasReparsePointInPath(dirPath))
            {
                throw new IOException("Unsafe directory (reparse point detected): " + dirPath);
            }
            if (currentUser != null)
            {
                Directory.SetAccessControl(dirPath, BuildOwnerOnlyDirSecurity(currentUser));
            }
        }

        private static void WriteOwnerOnlyFileAtomic(string targetPath, byte[] data)
        {
            string dir = Path.GetDirectoryName(targetPath);
            if (!string.IsNullOrEmpty(dir)) EnsureOwnerOnlyDir(dir);
            if (File.Exists(targetPath) && HasReparsePointInPath(targetPath))
            {
                throw new IOException("Refusing to overwrite reparse point: " + targetPath);
            }

            SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
            string tmpPath = targetPath + ".tmp." + Process.GetCurrentProcess().Id + "." + RandomHex(6);
            try
            {
                if (currentUser != null)
                {
                    FileSecurity fsec = BuildOwnerOnlyFileSecurity(currentUser);
                    using (FileStream fs = File.Create(tmpPath, 4096, FileOptions.WriteThrough, fsec))
                    {
                        fs.Write(data, 0, data.Length);
                        fs.Flush(true);
                    }
                }
                else
                {
                    using (FileStream fs = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
                    {
                        fs.Write(data, 0, data.Length);
                        fs.Flush(true);
                    }
                }

                if (File.Exists(targetPath))
                {
                    File.Replace(tmpPath, targetPath, null, true);
                }
                else
                {
                    File.Move(tmpPath, targetPath);
                }
                if (currentUser != null)
                {
                    File.SetAccessControl(targetPath, BuildOwnerOnlyFileSecurity(currentUser));
                }
            }
            catch
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                throw;
            }
        }

        private static PipeSecurity BuildOwnerOnlyPipeSecurity()
        {
            SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
            if (currentUser == null) return null;
            PipeSecurity ps = new PipeSecurity();
            ps.SetAccessRuleProtection(true, false);
            ps.AddAccessRule(new PipeAccessRule(currentUser, PipeAccessRights.FullControl, AccessControlType.Allow));
            return ps;
        }

        /// <summary>
        /// Verifies that an NTFS file (and its containing directory) is not writable by other
        /// non-admin users, and has no symlink/junction reparse points along its path.
        /// </summary>
        private static bool HasTrustedExecutableAcl(string fullPath)
        {
            try
            {
                if (HasReparsePointInPath(fullPath)) return false;
                SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
                if (currentUser == null) return false;

                // Not Modify or FullControl. They include reading, which every account may do in Program Files.
                FileSystemRights writeMask =
                    FileSystemRights.WriteData |
                    FileSystemRights.AppendData |
                    FileSystemRights.WriteAttributes |
                    FileSystemRights.WriteExtendedAttributes |
                    FileSystemRights.ChangePermissions |
                    FileSystemRights.TakeOwnership |
                    FileSystemRights.Delete |
                    FileSystemRights.DeleteSubdirectoriesAndFiles;

                FileSecurity fileAcl = File.GetAccessControl(fullPath);
                if (!AreAccessRulesTrusted(fileAcl.GetAccessRules(true, true, typeof(SecurityIdentifier)), currentUser, writeMask))
                {
                    return false;
                }

                string parent = Path.GetDirectoryName(fullPath);
                if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent))
                {
                    DirectorySecurity dirAcl = Directory.GetAccessControl(parent);
                    if (!AreAccessRulesTrusted(dirAcl.GetAccessRules(true, true, typeof(SecurityIdentifier)), currentUser, writeMask))
                    {
                        return false;
                    }
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static bool AreAccessRulesTrusted(AuthorizationRuleCollection rules, SecurityIdentifier currentUser, FileSystemRights writeMask)
        {
            if (rules == null) return false;
            foreach (AuthorizationRule raw in rules)
            {
                FileSystemAccessRule rule = raw as FileSystemAccessRule;
                if (rule == null || rule.AccessControlType != AccessControlType.Allow) continue;
                if ((rule.FileSystemRights & writeMask) == 0) continue;
                SecurityIdentifier sid = rule.IdentityReference as SecurityIdentifier;
                if (sid == null) return false;
                if (sid.Equals(currentUser) || sid.Equals(LocalSystemSid) || sid.Equals(BuiltinAdminsSid)) continue;
                // TrustedInstaller is also an OS-owned trusted installer principal.
                if (string.Equals(sid.Value, "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", StringComparison.OrdinalIgnoreCase)) continue;
                return false;
            }
            return true;
        }
    }
}
