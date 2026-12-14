// Host-only encrypted storage. The broker names slots, never host paths.
// DPAPI is scoped to the current user and to the requested slot identity.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private static string ReadProtectedKey(string path, byte[] entropy)
        {
            // File.Exists also returns false for permission failures. Only an explicit
            // FileNotFoundException on the legacy file means "no legacy key".
            if (HasReparsePointInPath(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Unsafe Windows key path.");
            if (new FileInfo(path).Length > 65536) throw new IOException("Invalid Windows key file.");
            byte[] enc = Convert.FromBase64String(File.ReadAllText(path, Encoding.UTF8).Trim());
            byte[] raw = ProtectedData.Unprotect(enc, entropy, DataProtectionScope.CurrentUser);
            try
            {
                string hex = Encoding.UTF8.GetString(raw).Trim().ToLowerInvariant();
                if (!Regex.IsMatch(hex, @"\A[0-9a-f]{64}\z")) throw new IOException("Corrupted Windows key.");
                return hex;
            }
            finally { Array.Clear(raw, 0, raw.Length); }
        }

        private static string LoadLegacyMasterKeyHex()
        {
            try { return ReadProtectedKey(DpapiKeyFile, null); }
            catch (FileNotFoundException) { return ""; }
        }

        private sealed partial class WinHostBridgeHandler
        {
            private string StorageSlot(Dictionary<string, object> args)
            {
                string slot = args.ContainsKey("slot") ? args["slot"] as string : null;
                if (slot == null || !Regex.IsMatch(slot, @"\A[0-9a-f]{32}\z") ||
                    !args.ContainsKey("create") || !(args["create"] is bool))
                    throw new IOException("Invalid Windows device slot.");

                string dir = Path.Combine(appDataDir, "storage-keys");
                string path = Path.Combine(dir, slot + ".dpapi");
                byte[] entropy = Encoding.UTF8.GetBytes("Unswitch/storage/v2/" + slot);
                if (!(bool)args["create"]) return ReadProtectedKey(path, entropy);

                SecurityIdentifier owner = WindowsIdentity.GetCurrent().User;
                if (owner == null) throw new IOException("Missing Windows identity.");
                EnsureOwnerOnlyDir(dir);
                string key = RandomHex(32);
                byte[] raw = Encoding.UTF8.GetBytes(key);
                byte[] enc;
                try { enc = ProtectedData.Protect(raw, entropy, DataProtectionScope.CurrentUser); }
                finally { Array.Clear(raw, 0, raw.Length); }
                byte[] data = Encoding.UTF8.GetBytes(Convert.ToBase64String(enc));
                // The final name is exclusive, even under a race. An interrupted write
                // can only orphan this new ID. No header references it before readback.
                using (FileStream file = new FileStream(path, FileMode.CreateNew, FileSystemRights.Write,
                    FileShare.None, 4096, FileOptions.WriteThrough, BuildOwnerOnlyFileSecurity(owner)))
                {
                    file.Write(data, 0, data.Length);
                    file.Flush(true);
                }
                string saved = ReadProtectedKey(path, entropy);
                if (!ConstantTimeEquals(key, saved)) throw new IOException("Windows key verification failed.");
                return saved;
            }

            private string StorageRecovery(Dictionary<string, object> args)
            {
                if (!args.ContainsKey("offer") || !args.ContainsKey("bytes") ||
                    (!(args["bytes"] is int) && !(args["bytes"] is long))) return null;
                long bytes = Convert.ToInt64(args["bytes"]);
                string offer = args["offer"] as string;
                if (bytes < 0 || (args["offer"] != null &&
                    (offer == null || !Regex.IsMatch(offer, @"\A[0-9a-f]{64}\z")))) return null;
                // The modal form runs on a fresh STA while the inherited pipe keeps draining.
                const int timeoutMs = 900000;
                string result = null;
                SafeWaitSignal done = new SafeWaitSignal();
                Thread thread = new Thread(delegate()
                {
                    try { result = ShowStorageRecovery(offer, bytes, timeoutMs); }
                    catch (Exception) { result = null; }
                    finally { done.Signal(); }
                });
                thread.IsBackground = true;
                thread.SetApartmentState(ApartmentState.STA);
                thread.Start();
                return done.WaitAndRelease(timeoutMs + 5000) ? result : null;
            }

            private string ShowStorageRecovery(string offer, long bytes, int timeoutMs)
            {
                using (Form form = new Form())
                using (System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer())
                using (Font codeFont = new Font(FontFamily.GenericMonospace, 13))
                {
                    form.Text = "Unswitch recovery code";
                    form.TopMost = true;
                    form.ShowInTaskbar = true;
                    form.StartPosition = FormStartPosition.CenterScreen;
                    form.FormBorderStyle = FormBorderStyle.FixedDialog;
                    form.MaximizeBox = false;
                    form.MinimizeBox = false;
                    form.AutoScaleMode = AutoScaleMode.Font;
                    form.ClientSize = new Size(540, 270);
                    Label instructions = new Label { Left = 20, Top = 20, Width = 500, Height = 85 };
                    Label display = new Label {
                        Left = 20, Top = 110, Width = 500, Height = 70, Font = codeFont,
                        TextAlign = ContentAlignment.MiddleCenter
                    };
                    TextBox entry = new TextBox {
                        Left = 20, Top = 110, Width = 500, MaxLength = 128,
                        UseSystemPasswordChar = true, AccessibleName = "Recovery code"
                    };
                    CheckBox reveal = new CheckBox { Left = 20, Top = 142, Width = 200, Text = "Show code" };
                    reveal.CheckedChanged += delegate { entry.UseSystemPasswordChar = !reveal.Checked; };
                    Label hint = new Label { Left = 20, Top = 180, Width = 500, Height = 34 };
                    Button cancel = new Button {
                        Left = 270, Top = 220, Width = 100, Height = 30, Text = "Cancel", DialogResult = DialogResult.Cancel
                    };
                    Button submit = new Button { Left = 380, Top = 220, Width = 140, Height = 30 };
                    form.Controls.AddRange(new Control[] { instructions, display, entry, reveal, hint, cancel, submit });
                    form.CancelButton = cancel;
                    form.AcceptButton = submit;
                    Action showEntry = delegate
                    {
                        display.Text = "";
                        display.Visible = false;
                        instructions.Text = offer == null
                            ? "Automatic unlock failed. Enter the 64-character recovery code for your existing Unswitch data."
                            : "Enter the full recovery code from your saved copy to confirm it. Spaces and dashes are optional.";
                        entry.Visible = reveal.Visible = true;
                        submit.Text = offer == null ? "Recover" : "Confirm";
                        form.ActiveControl = entry;
                    };
                    if (offer == null) showEntry();
                    else
                    {
                        instructions.Text = (bytes > 0
                            ? "Unswitch will encrypt " + bytes.ToString("N0") + " bytes of existing local data. "
                            : "Unswitch will encrypt your local data. ") +
                            "Save this recovery code separately from Unswitch. Anyone with this code and a backup can read your data, including credentials. You will need to enter the code again.";
                        display.Text = Regex.Replace(offer, ".{8}", "$0 ").Trim().Insert(35, Environment.NewLine);
                        entry.Visible = reveal.Visible = false;
                        submit.Text = "I saved the code";
                        form.ActiveControl = cancel;
                    }
                    string confirmed = null;
                    submit.Click += delegate
                    {
                        if (display.Visible) { showEntry(); return; }
                        string code = Regex.Replace(entry.Text, @"[\s-]", "").ToLowerInvariant();
                        if (!Regex.IsMatch(code, @"\A[0-9a-f]{64}\z") || (offer != null && !ConstantTimeEquals(offer, code)))
                        {
                            hint.Text = "Check all 64 characters and try again.";
                            entry.SelectAll();
                            entry.Focus();
                            return;
                        }
                        confirmed = code;
                        form.DialogResult = DialogResult.OK;
                    };
                    DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
                    timer.Interval = 500;
                    timer.Tick += delegate
                    {
                        if (disposed || DateTime.UtcNow > deadline) form.DialogResult = DialogResult.Cancel;
                    };
                    timer.Start();
                    return form.ShowDialog() == DialogResult.OK ? confirmed : null;
                }
            }
        }
    }
}
