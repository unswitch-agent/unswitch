// Host-only encrypted storage. The broker names slots, never host paths.
// DPAPI is scoped to the current user and to the requested slot identity.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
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
                using (Font codeFont = new Font(FontFamily.GenericMonospace, 13))
                using (RecoveryDialog form = new RecoveryDialog(offer, bytes, codeFont,
                    Screen.FromPoint(Cursor.Position).WorkingArea.Size, data => Clipboard.SetDataObject(data, true)))
                using (System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer())
                {
                    DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
                    timer.Interval = 500;
                    timer.Tick += delegate
                    {
                        if (disposed || DateTime.UtcNow > deadline) form.DialogResult = DialogResult.Cancel;
                    };
                    timer.Start();
                    return form.ShowDialog() == DialogResult.OK ? form.Confirmed : null;
                }
            }
        }

        internal sealed class RecoveryDialog : Form
        {
            internal string Confirmed { get; private set; }

            internal RecoveryDialog(string offer, long bytes, Font codeFont, Size workArea, Action<DataObject> setClipboard)
            {
                Text = "Unswitch recovery code";
                TopMost = true;
                ShowInTaskbar = true;
                StartPosition = FormStartPosition.CenterScreen;
                FormBorderStyle = FormBorderStyle.FixedDialog;
                MaximizeBox = false;
                MinimizeBox = offer != null;
                // Measure in the current display's pixels. Do not scale those sizes a second time.
                AutoScaleMode = AutoScaleMode.None;
                Font = SystemFonts.MessageBoxFont;
                int unit = Font.Height;
                int groupWidth = TextRenderer.MeasureText("00000000", codeFont).Width + unit;
                int width = Math.Max(groupWidth, Math.Min(32 * unit, workArea.Width - 5 * unit));
                MaximumSize = workArea;
                AutoSize = AutoScroll = true;
                AutoSizeMode = AutoSizeMode.GrowAndShrink;
                FlowLayoutPanel body = new FlowLayoutPanel {
                    FlowDirection = FlowDirection.TopDown, WrapContents = false, Padding = new Padding(unit),
                    AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink
                };
                Label instructions = new Label { AutoSize = true, MaximumSize = new Size(width, 0) };
                TextBox display = new TextBox {
                    AutoSize = false, Width = width, Font = codeFont, TextAlign = HorizontalAlignment.Center,
                    Multiline = true, WordWrap = false, ReadOnly = true, AccessibleName = "New recovery code"
                };
                TextBox entry = new TextBox {
                    Width = width, MaxLength = 128, UseSystemPasswordChar = true, AccessibleName = "Recovery code"
                };
                CheckBox reveal = new CheckBox { AutoSize = true, Text = "Show code" };
                reveal.CheckedChanged += delegate { entry.UseSystemPasswordChar = !reveal.Checked; };
                Label hint = new Label { AutoSize = true, MaximumSize = new Size(width, 0), MinimumSize = new Size(0, unit) };
                FlowLayoutPanel buttons = new FlowLayoutPanel {
                    FlowDirection = FlowDirection.RightToLeft, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                    MaximumSize = new Size(width, 0), Anchor = AnchorStyles.Right
                };
                Button copy = new Button { AutoSize = true, Text = "Copy code (Ctrl+C)" };
                Button cancel = new Button { AutoSize = true, Text = "Cancel", DialogResult = DialogResult.Cancel };
                Button submit = new Button { AutoSize = true };
                buttons.Controls.AddRange(new Control[] { submit, cancel, copy });
                body.Controls.AddRange(new Control[] { instructions, display, entry, reveal, hint, buttons });
                Controls.Add(body);
                CancelButton = cancel;
                AcceptButton = submit;
                Action showEntry = delegate
                {
                    display.Clear();
                    display.Visible = copy.Visible = false;
                    hint.Text = "";
                    instructions.Text = offer == null
                        ? "Automatic unlock failed. Enter the 64-character recovery code for your existing Unswitch data."
                        : "Enter the full recovery code from your saved copy to confirm it. Spaces and dashes are optional.";
                    entry.Visible = reveal.Visible = true;
                    submit.Text = offer == null ? "Recover" : "Confirm";
                    ActiveControl = entry;
                };
                if (offer == null) showEntry();
                else
                {
                    instructions.Text = (bytes > 0
                        ? "Unswitch will encrypt " + bytes.ToString("N0") + " bytes of existing local data. "
                        : "Unswitch will encrypt your local data. ") +
                        "Save this recovery code in a password manager or another safe place. Anyone with this code and a backup can read your data, including credentials. You will need to enter the code again.";
                    // Fit whole groups, even with large fonts or a narrow screen.
                    string[] groups = new string[8];
                    for (int i = 0; i < groups.Length; i++) groups[i] = offer.Substring(i * 8, 8);
                    int columns = 4;
                    while (columns > 1 && TextRenderer.MeasureText(string.Join(" ", groups, 0, columns), codeFont).Width + unit > width)
                        columns /= 2;
                    string[] rows = new string[groups.Length / columns];
                    for (int i = 0; i < rows.Length; i++)
                        rows[i] = string.Join(" ", groups, i * columns, columns);
                    display.Lines = rows;
                    display.Height = rows.Length * codeFont.Height + unit;
                    entry.Visible = reveal.Visible = false;
                    submit.Text = "I saved the code";
                    ActiveControl = cancel;
                    copy.Click += delegate
                    {
                        try
                        {
                            // Copy the unformatted code. Exclude it from Windows history and cloud sync.
                            DataObject data = new DataObject();
                            data.SetText(offer);
                            data.SetData("ExcludeClipboardContentFromMonitorProcessing", false, new MemoryStream(new byte[] { 1 }));
                            setClipboard(data);
                            hint.Text = "Copied. Paste the code into your password manager before continuing.";
                        }
                        catch (ExternalException)
                        {
                            hint.Text = "Couldn't copy the code. Try again or write down all 64 characters.";
                        }
                    };
                    // Route keyboard and context-menu copies through the same protected clipboard write.
                    KeyPreview = true;
                    KeyDown += delegate(object sender, KeyEventArgs e)
                    {
                        if (!copy.Visible || (e.KeyData != (Keys.Control | Keys.C) && e.KeyData != (Keys.Control | Keys.Insert))) return;
                        e.SuppressKeyPress = true;
                        copy.PerformClick();
                    };
                    ContextMenuStrip menu = new ContextMenuStrip();
                    menu.Items.Add("Copy code", null, delegate { copy.PerformClick(); });
                    display.ContextMenuStrip = menu;
                    display.Disposed += delegate { menu.Dispose(); };
                }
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
                    Confirmed = code;
                    DialogResult = DialogResult.OK;
                };
            }
        }
    }
}
