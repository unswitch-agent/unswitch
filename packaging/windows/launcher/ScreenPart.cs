// A part of the screen, drawn by the person on a still picture of all screens. Only the chosen part is kept, in memory, until
// the vault process has read it once.
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Windows.Forms;

namespace UnswitchLauncher
{
    internal static partial class Program
    {
        /// <summary>The last picture someone took here, for two minutes.</summary>
        internal static class PickedPicture
        {
            private static readonly TimeSpan Kept = TimeSpan.FromMinutes(2);
            private static readonly object gate = new object();
            private static string held = "";
            private static byte[] picture;
            private static DateTime until;

            public static string Keep(byte[] png)
            {
                lock (gate)
                {
                    held = Guid.NewGuid().ToString("N");
                    picture = png;
                    until = DateTime.UtcNow + Kept;
                    return held;
                }
            }

            /// <summary>Null when there is no such picture. The last part makes it go away.</summary>
            public static byte[] Read(string id, int offset, int length, out int bytes)
            {
                lock (gate)
                {
                    if (picture != null && until <= DateTime.UtcNow) picture = null;
                    bytes = picture == null ? 0 : picture.Length;
                    if (picture == null || id != held || offset < 0 || offset > bytes) return null;
                    byte[] part = new byte[Math.Min(length, bytes - offset)];
                    Array.Copy(picture, offset, part, 0, part.Length);
                    if (offset + part.Length == bytes) picture = null;
                    return part;
                }
            }
        }

        internal sealed class ScreenPartForm : Form
        {
            private const int Smallest = 8;
            private readonly Bitmap screens;
            private Point start;
            private Rectangle part;
            private bool drawing;

            private ScreenPartForm(Bitmap screens, Rectangle place)
            {
                this.screens = screens;
                FormBorderStyle = FormBorderStyle.None;
                StartPosition = FormStartPosition.Manual;
                AutoScaleMode = AutoScaleMode.None;
                ShowInTaskbar = false;
                TopMost = true;
                DoubleBuffered = true;
                KeyPreview = true;
                Cursor = Cursors.Cross;
                Text = "Unswitch";
                AccessibleName = "Draw around the part of the screen to send. Escape cancels.";
                Bounds = place;
            }

            /// <summary>The chosen part as a PNG file, or null when the person changed their mind.</summary>
            public static byte[] Ask()
            {
                Rectangle place = SystemInformation.VirtualScreen;
                using (Bitmap screens = new Bitmap(place.Width, place.Height, PixelFormat.Format24bppRgb))
                {
                    using (Graphics drawn = Graphics.FromImage(screens)) drawn.CopyFromScreen(place.Location, Point.Empty, place.Size, CopyPixelOperation.SourceCopy);
                    using (ScreenPartForm form = new ScreenPartForm(screens, place))
                    {
                        return form.ShowDialog() == DialogResult.OK ? Cut(screens, form.part) : null;
                    }
                }
            }

            internal static byte[] Cut(Bitmap screens, Rectangle part)
            {
                using (Bitmap chosen = screens.Clone(Rectangle.Intersect(part, new Rectangle(Point.Empty, screens.Size)), screens.PixelFormat))
                using (MemoryStream file = new MemoryStream())
                {
                    chosen.Save(file, ImageFormat.Png);
                    return file.ToArray();
                }
            }

            internal static Rectangle Between(Point a, Point b)
            {
                return Rectangle.FromLTRB(Math.Min(a.X, b.X), Math.Min(a.Y, b.Y), Math.Max(a.X, b.X), Math.Max(a.Y, b.Y));
            }

            protected override void OnShown(EventArgs e)
            {
                base.OnShown(e);
                Activate();
            }

            protected override void OnKeyDown(KeyEventArgs e)
            {
                base.OnKeyDown(e);
                if (e.KeyCode == Keys.Escape) DialogResult = DialogResult.Cancel;
            }

            protected override void OnMouseDown(MouseEventArgs e)
            {
                base.OnMouseDown(e);
                if (e.Button != MouseButtons.Left)
                {
                    DialogResult = DialogResult.Cancel;
                    return;
                }
                drawing = true;
                start = e.Location;
                Show(Rectangle.Empty);
            }

            protected override void OnMouseMove(MouseEventArgs e)
            {
                base.OnMouseMove(e);
                if (drawing) Show(Between(start, e.Location));
            }

            protected override void OnMouseUp(MouseEventArgs e)
            {
                base.OnMouseUp(e);
                if (!drawing || e.Button != MouseButtons.Left) return;
                drawing = false;
                Show(Rectangle.Intersect(Between(start, e.Location), ClientRectangle));
                // A click without drawing starts again.
                if (part.Width >= Smallest && part.Height >= Smallest) DialogResult = DialogResult.OK;
                else Show(Rectangle.Empty);
            }

            private void Show(Rectangle next)
            {
                Invalidate(Rectangle.Inflate(part, 3, 3));
                part = next;
                Invalidate(Rectangle.Inflate(part, 3, 3));
            }

            protected override void OnPaintBackground(PaintEventArgs e) { }

            protected override void OnPaint(PaintEventArgs e)
            {
                e.Graphics.InterpolationMode = InterpolationMode.NearestNeighbor;
                e.Graphics.DrawImage(screens, e.ClipRectangle, e.ClipRectangle, GraphicsUnit.Pixel);
                using (Region around = new Region(ClientRectangle))
                using (Brush shade = new SolidBrush(Color.FromArgb(110, 0, 0, 0)))
                {
                    around.Exclude(part);
                    e.Graphics.FillRegion(shade, around);
                }
                if (part.Width > 0 && part.Height > 0) using (Pen line = new Pen(Color.White, 2)) e.Graphics.DrawRectangle(line, part);
            }
        }
    }
}
