// Compiled with the real launcher on Windows. Use a synthetic code and leave the OS clipboard untouched.
using System;
using System.Drawing;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using UnswitchLauncher;

internal static class WindowsRecoveryChecks
{
    private const string Code = "0123456789abcdef1111111122222222333333334444444455555555fedcba98";

    private static void Check(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    internal static void Run()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        CheckDialog(new Size(1920, 1080), 13, Code);
        CheckDialog(new Size(1280, 720), 26, Code);
        CheckDialog(new Size(360, 480), 13, Code);
        CheckDialog(new Size(1280, 720), 13, null);
    }

    private static void CheckDialog(Size area, float fontSize, string offer)
    {
        int attempts = 0;
        Action<DataObject> clipboard = delegate(DataObject data)
        {
            Check(data.GetText() == Code, "Copy must provide exactly the original 64 characters");
            Check(data.GetDataPresent("ExcludeClipboardContentFromMonitorProcessing"), "Missing clipboard privacy marker");
            if (++attempts == 1) throw new ExternalException("Busy clipboard");
        };
        using (Font font = new Font(FontFamily.GenericMonospace, fontSize))
        using (Program.RecoveryDialog form = new Program.RecoveryDialog(offer, long.MaxValue, font, area, clipboard))
        {
            form.Opacity = 0;
            form.ShowInTaskbar = form.TopMost = false;
            form.Show();
            Control body = form.Controls.OfType<FlowLayoutPanel>().Single();
            TextBox display = body.Controls.OfType<TextBox>().Single(box => box.ReadOnly);
            TextBox entry = body.Controls.OfType<TextBox>().Single(box => !box.ReadOnly);
            Button copy = body.Controls.OfType<FlowLayoutPanel>().Single().Controls.OfType<Button>()
                .Single(button => button.Text.StartsWith("Copy code", StringComparison.Ordinal));
            Check(attempts == 0, "No automatic copy on open");
            if (offer != null)
            {
                Check(display.Visible && copy.Visible && !entry.Visible, "New code and copy action must be visible");
                Check(string.Concat(display.Lines).Replace(" ", "") == Code, "Missing or reordered recovery characters");
                Check(display.GetLineFromCharIndex(display.TextLength - 1) + 1 == display.Lines.Length, "Unexpected wrapping");
                Check(display.Bottom <= form.ClientSize.Height && display.Right <= form.ClientSize.Width, "Code outside dialog");
                Check(copy.Parent.ClientRectangle.Contains(copy.Bounds), "Copy button clipped");
                for (int line = 0; line < display.Lines.Length; line++)
                {
                    int first = display.GetFirstCharIndexFromLine(line);
                    int last = first + display.Lines[line].Length - 1;
                    Point end = display.GetPositionFromCharIndex(last);
                    Check(display.GetPositionFromCharIndex(first).X >= 0 && end.X + font.Height / 2 <= display.ClientSize.Width
                        && end.Y + font.Height <= display.ClientSize.Height, "Clipped code row");
                }
                copy.PerformClick();
                Check(attempts == 1 && display.Visible && form.Confirmed == null, "Clipboard failure must allow retry");
                KeyEventArgs keys = new KeyEventArgs(Keys.Control | Keys.C);
                typeof(Form).GetMethod("OnKeyDown", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(form, new object[] { keys });
                Check(keys.SuppressKeyPress && attempts == 2 && display.Visible, "Ctrl+C must retry without advancing");
                form.AcceptButton.PerformClick();
            }
            Check(!copy.Visible && !display.Visible && display.Text == "" && entry.Visible && entry.UseSystemPasswordChar
                && entry.Text == "", "Confirmation and recovery must start blank and masked");
            entry.Text = Code.Substring(1);
            form.AcceptButton.PerformClick();
            Check(form.Confirmed == null, "Partial code accepted");
            entry.Text = Code;
            form.AcceptButton.PerformClick();
            Check(form.Confirmed == Code && form.DialogResult == DialogResult.OK, "Full code rejected");
        }
    }
}
