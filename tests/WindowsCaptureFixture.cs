// A synthetic window for the Live Desktop capture tests. Password fields are magenta and nothing else is,
// so any magenta pixel in a capture means a mask missed. Commands arrive on stdin, one per line.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal static class WindowsCaptureFixture
{
    private static readonly Color Secret = Color.Magenta;
    private static readonly Color Open = Color.Lime;

    private sealed class FixtureForm : Form
    {
        protected override bool ShowWithoutActivation { get { return true; } }
    }

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--pixels") return Pixels(args[1]);
        SetProcessDPIAware();
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        FixtureForm form = new FixtureForm();
        form.Text = "Live capture fixture";
        form.StartPosition = FormStartPosition.Manual;
        form.Location = new Point(120, 120);
        form.ClientSize = new Size(640, 420);
        form.BackColor = Color.White;
        openField = Field("open-field", 20, 20, Open, false);
        form.Controls.Add(openField);
        otherField = Field("other-field", 320, 210, Open, false);
        form.Controls.Add(otherField);
        TextBox secret = Field("secret-field", 20, 80, Secret, true);
        form.Controls.Add(secret);
        Panel group = new Panel { Left = 320, Top = 60, Width = 300, Height = 120, BackColor = Color.White };
        group.Controls.Add(Field("nested-secret", 10, 20, Secret, true));
        form.Controls.Add(group);
        Button send = new Button { Text = "Send", Left = 20, Top = 300, Width = 160, Height = 60 };
        send.Click += delegate { Console.Out.WriteLine("clicked"); };
        form.Controls.Add(send);
        form.Controls.Add(new Button { Text = "Refresh", Left = 220, Top = 300, Width = 160, Height = 60 });

        form.Shown += delegate
        {
            Console.Out.WriteLine(form.Handle.ToInt64());
            Thread reader = new Thread(delegate()
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    string command = line;
                    form.Invoke((MethodInvoker)delegate { Apply(form, secret, send, command); });
                    Console.Out.WriteLine("ok " + command);
                }
                form.BeginInvoke((MethodInvoker)delegate { form.Close(); });
            });
            reader.IsBackground = true;
            reader.Start();
        };
        Application.Run(form);
        return 0;
    }

    private static TextBox Field(string name, int left, int top, Color color, bool password)
    {
        return new TextBox
        {
            Name = name, AccessibleName = name, Text = "fixture-value", BackColor = color, ForeColor = color,
            Left = left, Top = top, Width = 260, UseSystemPasswordChar = password,
        };
    }

    private static TextBox openField;
    private static TextBox otherField;
    private static System.Windows.Forms.Timer jitter;
    private static FixtureForm cover;

    private static void Apply(Form form, TextBox secret, Button send, string command)
    {
        if (command == "minimize") form.WindowState = FormWindowState.Minimized;
        else if (command == "restore") form.WindowState = FormWindowState.Normal;
        else if (command == "unswitch") form.Text = "Unswitch";
        else if (command == "title") form.Text = "Live capture fixture";
        else if (command == "front") form.TopMost = true;
        else if (command == "focus-secret") form.ActiveControl = secret;
        else if (command == "focus-other") form.ActiveControl = otherField;
        else if (command == "read-other") Console.Out.WriteLine("text " + otherField.Text);
        else if (command == "focus-open")
        {
            form.ActiveControl = openField;
            openField.Clear();
        }
        else if (command == "activate") form.Activate();
        else if (command == "read-open") Console.Out.WriteLine("text " + openField.Text);
        else if (command == "read-secret") Console.Out.WriteLine("text " + secret.Text);
        else if (command == "point-send") Print(send.PointToScreen(new Point(send.Width / 2, send.Height / 2)));
        else if (command == "point-secret") Print(secret.PointToScreen(new Point(secret.Width / 2, secret.Height / 2)));
        else if (command == "jitter")
        {
            jitter = new System.Windows.Forms.Timer { Interval = 5 };
            jitter.Tick += delegate { secret.Top = secret.Top > 220 ? 80 : secret.Top + 12; };
            jitter.Start();
        }
        else if (command == "still") jitter.Stop();
        else if (command == "cover" || command == "cover-most")
        {
            // Covers the fixture completely, or all but a strip along its left edge.
            cover = new FixtureForm { Text = "Cover", StartPosition = FormStartPosition.Manual, TopMost = true, ShowInTaskbar = false };
            cover.Bounds = new Rectangle(form.Left + (command == "cover" ? -10 : 60), form.Top - 10, form.Width + 20, form.Height + 20);
            cover.Show();
        }
        else if (command == "uncover") cover.Close();
    }

    private static void Print(Point point)
    {
        Console.Out.WriteLine("point " + point.X + " " + point.Y);
    }

    // Reads a captured JPEG and counts what it shows.
    private static int Pixels(string file)
    {
        int secret = 0, open = 0, black = 0;
        using (Bitmap image = new Bitmap(new MemoryStream(File.ReadAllBytes(file))))
        {
            for (int y = 0; y < image.Height; y++)
            {
                for (int x = 0; x < image.Width; x++)
                {
                    Color c = image.GetPixel(x, y);
                    if (c.R > 150 && c.B > 150 && c.G < 110) secret++;
                    if (c.G > 180 && c.R < 170 && c.B < 120) open++;
                    if (c.R < 24 && c.G < 24 && c.B < 24) black++;
                }
            }
            Console.Out.WriteLine(image.Width + " " + image.Height + " " + secret + " " + open + " " + black);
        }
        return 0;
    }
}
