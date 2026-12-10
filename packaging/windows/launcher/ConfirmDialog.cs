// Host-side WinForms permission confirmation dialog (always topmost, taskbar-visible, Cancel default).
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private bool ShowConfirmDialog(string message, string title, int timeoutMs)
            {
                bool result = false;
                SafeWaitSignal done = new SafeWaitSignal();
                Thread ui = new Thread(delegate()
                {
                    try
                    {
                        using (Icon dialogIcon = LoadAppIcon(appDataDir))
                        using (Bitmap iconBmp = SystemIcons.Question.ToBitmap())
                        using (Form form = new Form())
                        using (System.Windows.Forms.Timer timeoutTimer = new System.Windows.Forms.Timer())
                        {
                            string bodyText = (message ?? "").Replace("\r\n", "\n").Replace("\n", Environment.NewLine);
                            form.Text = title;
                            form.FormBorderStyle = FormBorderStyle.FixedDialog;
                            form.MaximizeBox = false;
                            form.MinimizeBox = false;
                            form.ShowInTaskbar = true;
                            form.TopMost = true;
                            form.AutoScaleMode = AutoScaleMode.Font;
                            form.Font = SystemFonts.MessageBoxFont;
                            form.StartPosition = FormStartPosition.Manual;
                            form.BackColor = SystemColors.Window;
                            form.Icon = dialogIcon ?? SystemIcons.Shield;

                            PictureBox iconBox = new PictureBox
                            {
                                Location = new Point(18, 18),
                                Size = new Size(36, 36),
                                SizeMode = PictureBoxSizeMode.CenterImage,
                                Image = iconBmp,
                            };

                            int textW = 424;
                            Size measured = TextRenderer.MeasureText(
                                bodyText,
                                form.Font,
                                new Size(textW, 4000),
                                TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl
                            );
                            int fullTextH = measured.Height + 16;
                            bool needsScroll = fullTextH > 420;
                            int textH = Math.Max(48, Math.Min(420, fullTextH));

                            Label msgLabel = new Label
                            {
                                AutoSize = true,
                                Font = form.Font,
                                MaximumSize = new Size(needsScroll ? 404 : textW, 0),
                                Location = new Point(0, 0),
                                Text = bodyText,
                                ForeColor = SystemColors.WindowText,
                            };

                            Panel textPanel = new Panel
                            {
                                Location = new Point(66, 18),
                                Size = new Size(432, textH),
                                AutoScroll = needsScroll,
                            };
                            textPanel.Controls.Add(msgLabel);

                            int clientW = 516;
                            int footerH = 54;
                            int clientH = Math.Max(144, textH + 36 + footerH);
                            form.ClientSize = new Size(clientW, clientH);

                            Panel footer = new Panel
                            {
                                Dock = DockStyle.Bottom,
                                Height = footerH,
                                BackColor = SystemColors.Control,
                            };

                            FlowLayoutPanel buttonBar = new FlowLayoutPanel
                            {
                                Dock = DockStyle.Right,
                                FlowDirection = FlowDirection.RightToLeft,
                                WrapContents = false,
                                AutoSize = true,
                                Padding = new Padding(0, 12, 16, 12),
                            };

                            Button cancelButton = new Button
                            {
                                Text = "Cancel",
                                DialogResult = DialogResult.Cancel,
                                Size = new Size(96, 30),
                                Margin = new Padding(8, 0, 0, 0),
                                FlatStyle = FlatStyle.System,
                                TabIndex = 0,
                            };

                            Button allowButton = new Button
                            {
                                Text = "Allow",
                                DialogResult = DialogResult.OK,
                                Size = new Size(96, 30),
                                Margin = new Padding(0),
                                FlatStyle = FlatStyle.System,
                                TabIndex = 1,
                            };

                            buttonBar.Controls.Add(cancelButton);
                            buttonBar.Controls.Add(allowButton);
                            footer.Controls.Add(buttonBar);

                            form.Controls.Add(iconBox);
                            form.Controls.Add(textPanel);
                            form.Controls.Add(footer);
                            form.CancelButton = cancelButton;
                            form.AcceptButton = null;

                            form.Load += delegate
                            {
                                Rectangle wa = Screen.FromPoint(Cursor.Position).WorkingArea;
                                int x = wa.Left + Math.Max(0, (wa.Width - form.Width) / 2);
                                int y = wa.Top + Math.Max(0, (wa.Height - form.Height) / 2);
                                form.Location = new Point(x, y);
                            };

                            form.Shown += delegate
                            {
                                SetWindowPos(form.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                                form.BringToFront();
                                form.Activate();
                                SetForegroundWindow(form.Handle);
                                FLASHWINFO fw = new FLASHWINFO();
                                fw.cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO));
                                fw.hwnd = form.Handle;
                                fw.dwFlags = FLASHW_ALL | FLASHW_TIMERNOFG;
                                fw.uCount = 5;
                                fw.dwTimeout = 0;
                                FlashWindowEx(ref fw);
                                cancelButton.Focus();
                            };

                            timeoutTimer.Interval = timeoutMs;
                            timeoutTimer.Tick += delegate
                            {
                                timeoutTimer.Stop();
                                log("confirm timed out");
                                form.DialogResult = DialogResult.Cancel;
                                form.Close();
                            };
                            timeoutTimer.Start();

                            DialogResult r = form.ShowDialog();
                            result = (r == DialogResult.OK);
                        }
                    }
                    catch (Exception ex)
                    {
                        log("confirm dialog failed: " + ex.Message);
                        result = false;
                    }
                    finally
                    {
                        done.Signal();
                    }
                });
                ui.IsBackground = true;
                ui.SetApartmentState(ApartmentState.STA);
                ui.Start();
                done.WaitAndRelease(timeoutMs + 5000);
                return result;
            }
        }
    }
}
