// Non-activating, click-through, capture-excluded floating status pill rendered across monitors.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Threading;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        private sealed partial class WinHostBridgeHandler
        {
            private sealed class OverlayPillForm : Form
            {
                private string styleMode = "observation";
                private string statusText = "Observing screen";
                private string keyText = "Alt+Shift+F";
                private string hintText = "to review · Esc cancels";
                private double pulsePhase;
                private readonly System.Windows.Forms.Timer animTimer;
                private int reassertCounter;

                public OverlayPillForm(Screen targetScreen)
                {
                    this.FormBorderStyle = FormBorderStyle.None;
                    this.ShowInTaskbar = false;
                    this.TopMost = true;
                    this.StartPosition = FormStartPosition.Manual;
                    this.DoubleBuffered = true;
                    this.BackColor = Color.FromArgb(18, 20, 26);
                    this.ForeColor = Color.White;
                    this.Opacity = 0.94;
                    this.animTimer = new System.Windows.Forms.Timer { Interval = 70 };
                    this.animTimer.Tick += delegate
                    {
                        if (this.IsDisposed || !this.Visible) return;
                        pulsePhase += 0.25;
                        Point cursor = Cursor.Position;
                        Rectangle padded = Rectangle.Inflate(this.Bounds, 20, 16);
                        double targetAlpha = padded.Contains(cursor) ? 0.18 : 0.94;
                        if (Math.Abs(this.Opacity - targetAlpha) > 0.02)
                        {
                            this.Opacity = targetAlpha;
                        }
                        if (++reassertCounter >= 10)
                        {
                            reassertCounter = 0;
                            SetWindowPos(this.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                        }
                        this.Invalidate();
                    };
                    LayoutOnScreen(targetScreen);
                }

                protected override CreateParams CreateParams
                {
                    get
                    {
                        CreateParams cp = base.CreateParams;
                        // WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED
                        cp.ExStyle |= (int)(0x00000008 | 0x00000080 | 0x08000000 | 0x00000020 | 0x00080000);
                        return cp;
                    }
                }

                protected override bool ShowWithoutActivation { get { return true; } }

                protected override void OnHandleCreated(EventArgs e)
                {
                    base.OnHandleCreated(e);
                    try { SetWindowDisplayAffinity(this.Handle, WDA_EXCLUDEFROMCAPTURE); } catch { }
                }

                public void SetContent(Screen targetScreen, string style, string label, string key, string hint, bool visibleNow)
                {
                    this.styleMode = string.IsNullOrEmpty(style) ? "observation" : style;
                    this.statusText = string.IsNullOrEmpty(label) ? (this.styleMode == "observation" ? "Observing screen" : "Operating") : label;
                    this.keyText = string.IsNullOrEmpty(key) ? (this.styleMode == "observation" ? "Alt+Shift+F" : "Esc") : key;
                    this.hintText = hint ?? "";
                    LayoutOnScreen(targetScreen);
                    if (visibleNow)
                    {
                        if (!this.Visible) this.Show();
                        SetWindowPos(this.Handle, HWND_TOPMOST, this.Left, this.Top, this.Width, this.Height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
                        if (!this.animTimer.Enabled) this.animTimer.Start();
                        this.Invalidate();
                    }
                    else
                    {
                        this.animTimer.Stop();
                        if (this.Visible) this.Hide();
                    }
                }

                private void LayoutOnScreen(Screen targetScreen)
                {
                    using (Font statusFont = new Font("Segoe UI", 9.0f, FontStyle.Bold))
                    using (Font keyFont = new Font("Segoe UI", 8.0f, FontStyle.Bold))
                    using (Font hintFont = new Font("Segoe UI", 8.5f, FontStyle.Regular))
                    {
                        int statusW = Math.Min(320, Math.Max(80, TextRenderer.MeasureText(statusText, statusFont).Width));
                        int keyW = Math.Min(130, TextRenderer.MeasureText(keyText, keyFont).Width + 14);
                        int hintW = string.IsNullOrEmpty(hintText) ? 0 : Math.Min(180, TextRenderer.MeasureText(hintText, hintFont).Width + 4);
                        int totalW = 14 + 14 + 8 + statusW + 10 + 1 + 10 + keyW + (hintW > 0 ? 6 + hintW : 0) + 14;
                        int pillH = 30;
                        Rectangle wa = targetScreen != null ? targetScreen.WorkingArea : Screen.PrimaryScreen.WorkingArea;
                        totalW = Math.Min(totalW, Math.Max(180, wa.Width - 32));
                        int x = wa.Left + (wa.Width - totalW) / 2;
                        int y = wa.Top + 10;
                        if (this.Width != totalW || this.Height != pillH)
                        {
                            this.Size = new Size(totalW, pillH);
                            using (GraphicsPath rgnPath = CreateRoundedRect(new Rectangle(0, 0, totalW, pillH), pillH / 2))
                            {
                                Region old = this.Region;
                                this.Region = new Region(rgnPath);
                                if (old != null) old.Dispose();
                            }
                        }
                        this.Location = new Point(x, y);
                    }
                }

                private static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
                {
                    int d = Math.Max(2, radius * 2);
                    GraphicsPath path = new GraphicsPath();
                    path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
                    path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
                    path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
                    path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
                    path.CloseFigure();
                    return path;
                }

                protected override void OnPaint(PaintEventArgs e)
                {
                    e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                    Rectangle rect = new Rectangle(0, 0, this.Width - 1, this.Height - 1);
                    using (GraphicsPath pill = CreateRoundedRect(rect, (this.Height - 1) / 2))
                    using (SolidBrush bg = new SolidBrush(Color.FromArgb(18, 20, 26)))
                    using (Pen rim = new Pen(Color.FromArgb(65, 255, 255, 255), 1f))
                    {
                        e.Graphics.FillPath(bg, pill);
                        e.Graphics.DrawPath(rim, pill);
                    }

                    Color accent = styleMode == "observation" ? Color.FromArgb(56, 199, 143) : Color.FromArgb(66, 153, 255);
                    double pulse = 0.5 + 0.5 * Math.Sin(pulsePhase);
                    int cy = this.Height / 2;
                    int dotCx = 18;
                    float haloR = (float)(4.5 + pulse * 2.5);
                    using (SolidBrush haloBrush = new SolidBrush(Color.FromArgb((int)(55 + pulse * 60), accent)))
                    using (SolidBrush coreBrush = new SolidBrush(accent))
                    {
                        e.Graphics.FillEllipse(haloBrush, dotCx - haloR, cy - haloR, haloR * 2f, haloR * 2f);
                        e.Graphics.FillEllipse(coreBrush, dotCx - 3.5f, cy - 3.5f, 7f, 7f);
                    }

                    using (Font statusFont = new Font("Segoe UI", 9.0f, FontStyle.Bold))
                    using (Font keyFont = new Font("Segoe UI", 8.0f, FontStyle.Bold))
                    using (Font hintFont = new Font("Segoe UI", 8.5f, FontStyle.Regular))
                    {
                        Size keySz = TextRenderer.MeasureText(keyText, keyFont);
                        int keyCapW = Math.Min(130, keySz.Width + 12);
                        int hintW = string.IsNullOrEmpty(hintText) ? 0 : Math.Min(180, TextRenderer.MeasureText(hintText, hintFont).Width + 2);
                        int rightEdge = this.Width - 12;
                        int hintX = rightEdge - hintW;
                        int keyX = rightEdge - (hintW > 0 ? hintW + 6 : 0) - keyCapW;
                        int divX = keyX - 10;

                        int statusX = 32;
                        int statusMaxW = Math.Max(40, divX - 10 - statusX);
                        TextRenderer.DrawText(
                            e.Graphics,
                            statusText,
                            statusFont,
                            new Rectangle(statusX, 0, statusMaxW, this.Height),
                            Color.FromArgb(245, 247, 250),
                            TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.EndEllipsis
                        );

                        using (SolidBrush divBrush = new SolidBrush(Color.FromArgb(55, 255, 255, 255)))
                        {
                            e.Graphics.FillRectangle(divBrush, divX, cy - 7, 1, 14);
                        }

                        Rectangle capRect = new Rectangle(keyX, cy - 9, keyCapW, 18);
                        using (GraphicsPath capPath = CreateRoundedRect(capRect, 4))
                        using (SolidBrush capBg = new SolidBrush(Color.FromArgb(40, 255, 255, 255)))
                        using (Pen capBorder = new Pen(Color.FromArgb(80, 255, 255, 255), 1f))
                        {
                            e.Graphics.FillPath(capBg, capPath);
                            e.Graphics.DrawPath(capBorder, capPath);
                        }
                        TextRenderer.DrawText(
                            e.Graphics,
                            keyText,
                            keyFont,
                            capRect,
                            Color.White,
                            TextFormatFlags.VerticalCenter | TextFormatFlags.HorizontalCenter | TextFormatFlags.EndEllipsis
                        );

                        if (hintW > 0)
                        {
                            TextRenderer.DrawText(
                                e.Graphics,
                                hintText,
                                hintFont,
                                new Rectangle(hintX, 0, hintW, this.Height),
                                Color.FromArgb(190, 198, 210),
                                TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.EndEllipsis
                            );
                        }
                    }
                }

                protected override void Dispose(bool disposing)
                {
                    if (disposing) animTimer.Dispose();
                    base.Dispose(disposing);
                }
            }

            private sealed class WindowsOverlayManager : IDisposable
            {
                private readonly object sync = new object();
                private Thread uiThread;
                private Control invoker;
                private readonly List<OverlayPillForm> forms = new List<OverlayPillForm>();
                private bool disposed;

                private void EnsureStarted()
                {
                    if (disposed || (uiThread != null && uiThread.IsAlive && invoker != null)) return;
                    SafeWaitSignal ready = new SafeWaitSignal();
                    uiThread = new Thread(delegate()
                    {
                        bool signaled = false;
                        try
                        {
                            Control host = new Control();
                            host.CreateControl();
                            IntPtr forceHandle = host.Handle;
                            invoker = host;
                            signaled = true;
                            ready.Signal();
                            Application.Run();
                        }
                        catch
                        {
                            if (!signaled) ready.Signal();
                        }
                        finally
                        {
                            if (!signaled) ready.Signal();
                            foreach (OverlayPillForm f in forms)
                            {
                                try { f.Dispose(); } catch { }
                            }
                            forms.Clear();
                            if (invoker != null)
                            {
                                try { invoker.Dispose(); } catch { }
                                invoker = null;
                            }
                        }
                    });
                    uiThread.IsBackground = true;
                    uiThread.SetApartmentState(ApartmentState.STA);
                    uiThread.Start();
                    ready.WaitAndRelease(3000);
                }

                public bool UpdateState(bool active, string style, string label, string keyText, string hintText)
                {
                    lock (sync)
                    {
                        if (disposed) return false;
                        if (active) EnsureStarted();
                        if (invoker == null || invoker.IsDisposed || !invoker.IsHandleCreated) return false;
                        try
                        {
                            invoker.BeginInvoke((MethodInvoker)delegate
                            {
                                if (disposed) return;
                                Screen[] screens = Screen.AllScreens;
                                if (!active)
                                {
                                    foreach (OverlayPillForm f in forms)
                                    {
                                        if (!f.IsDisposed) f.SetContent(null, style, label, keyText, hintText, false);
                                    }
                                    return;
                                }
                                while (forms.Count < screens.Length)
                                {
                                    forms.Add(new OverlayPillForm(screens[forms.Count]));
                                }
                                while (forms.Count > screens.Length)
                                {
                                    OverlayPillForm extra = forms[forms.Count - 1];
                                    forms.RemoveAt(forms.Count - 1);
                                    try { extra.Dispose(); } catch { }
                                }
                                for (int i = 0; i < screens.Length; i++)
                                {
                                    forms[i].SetContent(screens[i], style, label, keyText, hintText, true);
                                }
                            });
                            return true;
                        }
                        catch
                        {
                            return false;
                        }
                    }
                }

                public void Dispose()
                {
                    Thread t;
                    Control ctl;
                    lock (sync)
                    {
                        if (disposed) return;
                        disposed = true;
                        t = uiThread;
                        ctl = invoker;
                        uiThread = null;
                    }
                    if (ctl != null && !ctl.IsDisposed && ctl.IsHandleCreated)
                    {
                        try
                        {
                            ctl.BeginInvoke((MethodInvoker)delegate
                            {
                                foreach (OverlayPillForm f in forms)
                                {
                                    try { f.Close(); f.Dispose(); } catch { }
                                }
                                forms.Clear();
                                Application.ExitThread();
                            });
                        }
                        catch { }
                    }
                    if (t != null && t.IsAlive) t.Join(1500);
                }
            }
        }
    }
}
