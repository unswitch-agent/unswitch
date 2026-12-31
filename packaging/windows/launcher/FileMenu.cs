// The Unswitch menu in File Explorer: its entries in the registry of the person's own account, what an entry or the
// `unswitch send` command hands to the launcher that is running, and the few files the vault process may look at because
// someone just picked them there.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private static readonly Regex SkillIdRe = new Regex("^(?:skl|lp)_[a-f0-9]{16}$");

        /// <summary>What was picked, and what for. File Explorer starts an entry once for each selected file.</summary>
        internal sealed class HandedRequest
        {
            /// <summary>What a message to the runtime can hold with room to spare. Files beyond that are only counted.</summary>
            private const int MaxSentBytes = 48 * 1024;
            /// <summary>The message is JSON inside JSON, and this writer turns some letters into six characters.</summary>
            private const int MaxEscapedBytes = 200 * 1024;
            public const int MaxLineBytes = 400 * 1024;
            public readonly List<string> Paths = new List<string>();
            public string Text = "";
            /// <summary>A part of the screen that `PickedPicture` holds.</summary>
            public string Picture = "";
            public string Skill = "";
            public bool Choose;

            private bool IsEmpty { get { return Paths.Count == 0 && Text.Length == 0 && Picture.Length == 0 && Skill.Length == 0 && !Choose; } }

            /// <summary>
            /// Reads `--send [--skill ID] [--choose] [--text] -- PATHS`. Null for anything else. With `--text`, the text is on the
            /// standard input, because every program can read the arguments of another one.
            /// </summary>
            public static HandedRequest FromArguments(string[] args, Func<string> readText = null)
            {
                if (args.Length == 0 || args[0] != "--send") return null;
                HandedRequest request = new HandedRequest();
                int at = 1;
                for (; at < args.Length && args[at] != "--"; at++)
                {
                    if (args[at] == "--choose") request.Choose = true;
                    else if (args[at] == "--text" && readText != null) request.Text = readText() ?? "";
                    else if (args[at] == "--skill" && at + 1 < args.Length && SkillIdRe.IsMatch(args[at + 1])) request.Skill = args[++at];
                    else return null;
                }
                for (at++; at < args.Length; at++) if (args[at].Length > 0) request.Paths.Add(args[at]);
                return request.IsEmpty ? null : request;
            }

            /// <summary>
            /// Reads `--command send [--skill ID] [--choose] [--text] [--] PATHS`, as `unswitch.cmd` passes it on. PowerShell drops
            /// the `--`, and a location can be relative to the folder the command runs in.
            /// </summary>
            public static HandedRequest FromCommand(string[] args, Func<string> readText)
            {
                if (args.Length < 3 || args[0] != "--command" || !string.Equals(args[1], "send", StringComparison.OrdinalIgnoreCase)) return null;
                List<string> sent = new List<string> { "--send" };
                int at = 2;
                for (; at < args.Length && args[at].StartsWith("--", StringComparison.Ordinal) && args[at] != "--"; at++)
                {
                    sent.Add(args[at]);
                    if (args[at] == "--skill" && at + 1 < args.Length) sent.Add(args[++at]);
                }
                sent.Add("--");
                if (at < args.Length && args[at] == "--") at++;
                try { for (; at < args.Length; at++) if (args[at].Length > 0) sent.Add(Path.GetFullPath(args[at])); }
                catch (ArgumentException) { return null; }
                catch (NotSupportedException) { return null; }
                catch (PathTooLongException) { return null; }
                return FromArguments(sent.ToArray(), readText);
            }

            public string ToLine()
            {
                return new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "paths", Paths }, { "text", Text }, { "skill", Skill }, { "choose", Choose } });
            }

            public static HandedRequest FromLine(string line)
            {
                Dictionary<string, object> sent;
                try { sent = new JavaScriptSerializer().DeserializeObject(line) as Dictionary<string, object>; }
                catch (ArgumentException) { return null; }
                catch (InvalidOperationException) { return null; }
                object[] paths = sent != null && sent.ContainsKey("paths") ? sent["paths"] as object[] : null;
                if (paths == null) return null;
                HandedRequest request = new HandedRequest();
                foreach (object path in paths) if (path is string && ((string)path).Length > 0) request.Paths.Add((string)path);
                string skill = sent.ContainsKey("skill") ? sent["skill"] as string : null;
                if (!string.IsNullOrEmpty(skill))
                {
                    if (!SkillIdRe.IsMatch(skill)) return null;
                    request.Skill = skill;
                }
                request.Text = (sent.ContainsKey("text") ? sent["text"] as string : null) ?? "";
                request.Choose = sent.ContainsKey("choose") && sent["choose"] is bool && (bool)sent["choose"];
                return request.IsEmpty ? null : request;
            }

            /// <summary>Adds the files to those that arrived for the same entry, or starts a new group.</summary>
            public void AddTo(List<HandedRequest> waiting)
            {
                HandedRequest same = waiting.Find(delegate(HandedRequest other) { return other.Skill == Skill && other.Choose == Choose; });
                if (same == null || Text.Length > 0 || Picture.Length > 0) waiting.Add(this);
                else same.Paths.AddRange(Paths);
            }

            /// <summary>The message for the runtime. It has to match `offer` in `server/broker/handed-files.ts`.</summary>
            public string ToBody()
            {
                List<string> sent = new List<string>();
                int room = MaxSentBytes, end = 0;
                for (int escaped = 0; end < Text.Length;)
                {
                    int letter = char.IsSurrogatePair(Text, end) ? 2 : 1, size = Encoding.UTF8.GetByteCount(Text.Substring(end, letter));
                    escaped += Text[end] < ' ' || "<>&'\"\\\u0085\u2028\u2029".IndexOf(Text[end]) >= 0 ? 7 : size;
                    if (size > room || escaped > MaxEscapedBytes) break;
                    room -= size;
                    end += letter;
                }
                foreach (string path in Paths)
                {
                    room -= Encoding.UTF8.GetByteCount(path);
                    if (room < 0) break;
                    sent.Add(path);
                }
                Dictionary<string, object> body = new Dictionary<string, object>();
                if (sent.Count > 0) body["paths"] = sent;
                if (end > 0) body["text"] = Text.Substring(0, end);
                if (end < Text.Length) body["cut"] = true;
                if (Picture.Length > 0) body["picture"] = Picture;
                if (sent.Count < Paths.Count) body["more"] = Paths.Count - sent.Count;
                if (Skill.Length > 0) body["skill"] = Skill;
                if (Choose) body["choose"] = true;
                return new JavaScriptSerializer().Serialize(body);
            }
        }

        /// <summary>
        /// The menu in the registry. It needs no administrator, and Windows 11 shows it under "Show more options".
        /// The names of the skills are stored there as plain text, which the setting "Skills in File Explorer" turns off.
        /// </summary>
        internal static class FileMenu
        {
            public const string ClassesKey = @"Software\Classes";
            private const string MenuKey = "Unswitch.Menu";
            private static readonly string[] Kinds = new string[] { "*", "Directory" };
            /// <summary>The same skills, for the menu of the icon next to the clock.</summary>
            public static volatile List<KeyValuePair<string, string>> Skills = new List<KeyValuePair<string, string>>();

            /// <summary>A single `&amp;` underlines the next letter, and a name that starts with `@` would be read from a file.</summary>
            public static string MenuText(string name)
            {
                string text = Regex.Replace(name, @"[\p{Cc}\p{Cf}\s]+", " ").Trim().Replace("&", "&&");
                return text.StartsWith("@", StringComparison.Ordinal) ? "\u200E" + text : text;
            }

            public static string Command(string exe, string options)
            {
                return "\"" + exe + "\" --send " + options + "-- \"%1\"";
            }

            public static void Write(RegistryKey classes, string exe, string send, string all, IEnumerable<KeyValuePair<string, string>> skills)
            {
                classes.DeleteSubKeyTree(MenuKey, false);
                using (RegistryKey shell = classes.CreateSubKey(MenuKey + @"\shell"))
                {
                    // Windows sorts the entries by the names of their keys.
                    int at = 0;
                    AddEntry(shell, at++, send, Command(exe, ""));
                    foreach (KeyValuePair<string, string> skill in skills)
                    {
                        if (SkillIdRe.IsMatch(skill.Key)) AddEntry(shell, at++, skill.Value, Command(exe, "--skill " + skill.Key + " "));
                    }
                    if (all.Length > 0) AddEntry(shell, at++, all, Command(exe, "--choose "));
                }
                foreach (string kind in Kinds)
                {
                    using (RegistryKey top = classes.CreateSubKey(kind + @"\shell\Unswitch"))
                    {
                        top.SetValue("MUIVerb", "Unswitch");
                        top.SetValue("Icon", "\"" + exe + "\",0");
                        top.SetValue("ExtendedSubCommandsKey", MenuKey);
                        // Without this, Windows hides the menu for more than 15 files.
                        top.SetValue("MultiSelectModel", "Player");
                    }
                }
            }

            private static void AddEntry(RegistryKey shell, int at, string name, string command)
            {
                using (RegistryKey entry = shell.CreateSubKey(at.ToString("00", CultureInfo.InvariantCulture)))
                {
                    entry.SetValue("MUIVerb", MenuText(name));
                    entry.SetValue("MultiSelectModel", "Player");
                    using (RegistryKey run = entry.CreateSubKey("command")) run.SetValue("", command);
                }
            }
        }

        /// <summary>
        /// What someone picked in File Explorer in the last minutes. The vault process asks the launcher about files by
        /// their location, and gets an answer about these and no others.
        /// </summary>
        internal static class PickedFiles
        {
            private static readonly TimeSpan Kept = TimeSpan.FromMinutes(12);
            private static readonly Dictionary<string, DateTime> until = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);

            public static void Add(IEnumerable<string> paths)
            {
                lock (until)
                {
                    DateTime now = DateTime.UtcNow;
                    foreach (string old in new List<string>(until.Keys)) if (until[old] <= now) until.Remove(old);
                    foreach (string path in paths) until[path] = now + Kept;
                }
            }

            public static bool Has(string path)
            {
                DateTime end;
                lock (until) return path != null && until.TryGetValue(path, out end) && end > DateTime.UtcNow;
            }
        }

        private sealed partial class WinHostBridgeHandler
        {
            private const int MaxPartBytes = 4 * 1024 * 1024;

            private static SafeFileHandle OpenPicked(string asked, uint access, out FILE_IDENTITY identity, out string path)
            {
                if (!PickedFiles.Has(asked) || asked.Length > 4096 || !DrivePathRe.IsMatch(asked))
                    throw new InvalidOperationException("This was not picked in File Explorer.");
                SafeFileHandle handle = CreateFile(asked, access, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
                if (handle.IsInvalid || !GetFileInformationByHandle(handle, out identity))
                {
                    handle.Dispose();
                    throw new InvalidOperationException("This file could not be found.");
                }
                path = FinalPath(handle);
                if (DrivePathRe.IsMatch(path) && IsLocalDrive(new DriveInfo(path.Substring(0, 1)))) return handle;
                handle.Dispose();
                throw new InvalidOperationException("Only files on a drive of this computer can be sent.");
            }

            private static string IdentityOf(FILE_IDENTITY identity)
            {
                return string.Join(":", new string[]
                {
                    identity.VolumeSerial.ToString("x8"), (((ulong)identity.IndexHigh << 32) | identity.IndexLow).ToString(),
                    SizeOf(identity).ToString(), identity.Written.dwHighDateTime.ToString("x8"), identity.Written.dwLowDateTime.ToString("x8"),
                });
            }

            private static long SizeOf(FILE_IDENTITY identity)
            {
                return ((long)identity.SizeHigh << 32) | identity.SizeLow;
            }

            /// <summary>Where a picked file or folder really is, and whether that is a place of Windows or of Unswitch itself.</summary>
            private Dictionary<string, object> SeeHandedFile(Dictionary<string, object> args)
            {
                FILE_IDENTITY identity;
                string path;
                // Attributes only. A file that is kept online is not downloaded for this.
                using (OpenPicked(args.ContainsKey("path") ? args["path"] as string : null, 0x80, out identity, out path))
                {
                    PickedFiles.Add(new string[] { path });
                    bool folder = (identity.Attributes & (uint)FileAttributes.Directory) != 0;
                    return new Dictionary<string, object>
                    {
                        { "path", path }, { "folder", folder }, { "bytes", folder ? 0L : SizeOf(identity) },
                        { "id", IdentityOf(identity) }, { "protected", IsProtectedFolder(path) },
                    };
                }
            }

            /// <summary>One part of a file, as long as the same file is still in that place.</summary>
            private static Dictionary<string, object> ReadHandedFile(Dictionary<string, object> args)
            {
                string asked = args.ContainsKey("path") ? args["path"] as string : null;
                long offset = Convert.ToInt64(args["offset"], CultureInfo.InvariantCulture);
                int length = ClampInt(args["length"], 0, 0, MaxPartBytes);
                FILE_IDENTITY identity;
                string path;
                using (SafeFileHandle handle = OpenPicked(asked, 0x80000000, out identity, out path))
                {
                    if ((identity.Attributes & (uint)FileAttributes.Directory) != 0 || !string.Equals(path, asked, StringComparison.OrdinalIgnoreCase)
                        || IdentityOf(identity) != args["id"] as string || offset < 0)
                        throw new InvalidOperationException("This file changed while it was being read.");
                    using (FileStream file = new FileStream(handle, FileAccess.Read))
                    {
                        byte[] part = new byte[(int)Math.Max(0, Math.Min(length, SizeOf(identity) - offset))];
                        file.Seek(offset, SeekOrigin.Begin);
                        int total = 0, read;
                        while (total < part.Length && (read = file.Read(part, total, part.Length - total)) > 0) total += read;
                        return new Dictionary<string, object> { { "b64", Convert.ToBase64String(part, 0, total) } };
                    }
                }
            }

            /// <summary>One part of the picture that was just taken. It is forgotten with its last part.</summary>
            private static Dictionary<string, object> ReadHandedPicture(Dictionary<string, object> args)
            {
                int offset = ClampInt(args["offset"], 0, 0, int.MaxValue), length = ClampInt(args["length"], 0, 0, MaxPartBytes), bytes;
                byte[] part = PickedPicture.Read(args.ContainsKey("id") ? args["id"] as string : null, offset, length, out bytes);
                if (part == null) throw new InvalidOperationException("This picture is not here anymore.");
                return new Dictionary<string, object> { { "b64", Convert.ToBase64String(part) }, { "bytes", bytes } };
            }

            private static void WriteFileMenu(Dictionary<string, object> args)
            {
                List<KeyValuePair<string, string>> skills = new List<KeyValuePair<string, string>>();
                object[] sent = args.ContainsKey("skills") ? args["skills"] as object[] : null;
                foreach (object item in sent ?? new object[0])
                {
                    Dictionary<string, object> skill = item as Dictionary<string, object>;
                    string id = skill != null && skill.ContainsKey("id") ? skill["id"] as string : null;
                    string name = skill != null && skill.ContainsKey("name") ? skill["name"] as string : null;
                    if (!string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(name)) skills.Add(new KeyValuePair<string, string>(id, name));
                }
                FileMenu.Skills = skills;
                string send = args.ContainsKey("send") ? args["send"] as string : null;
                string all = args.ContainsKey("all") ? args["all"] as string : null;
                using (RegistryKey classes = Registry.CurrentUser.CreateSubKey(FileMenu.ClassesKey))
                {
                    FileMenu.Write(classes, System.Windows.Forms.Application.ExecutablePath, string.IsNullOrEmpty(send) ? "Send to Unswitch" : send, all ?? "", skills);
                }
            }
        }
    }
}
