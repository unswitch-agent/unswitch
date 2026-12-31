// Compiled with the real launcher on Windows. The menu goes to a key of its own, never to the menu of this account.
using System;
using System.Collections.Generic;
using System.Linq;
using Microsoft.Win32;
using UnswitchLauncher;

internal static class WindowsFileMenuChecks
{
    private const string Skill = "skl_0123456789abcdef";

    private static void Check(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    internal static void Run()
    {
        CheckRequests();
        CheckTextAndPictures();
        string place = @"Software\UnswitchFileMenuCheck-" + Guid.NewGuid().ToString("N");
        try
        {
            using (RegistryKey classes = Registry.CurrentUser.CreateSubKey(place)) CheckMenu(classes);
        }
        finally { Registry.CurrentUser.DeleteSubKeyTree(place, false); }
    }

    private static Program.HandedRequest Ask(params string[] args)
    {
        return Program.HandedRequest.FromArguments(args);
    }

    internal static void CheckRequests()
    {
        Check(Ask("--send", "--", @"C:\Users\alice\a & b.txt").Paths.Single() == @"C:\Users\alice\a & b.txt", "One file");
        Check(Ask("--send", "--skill", Skill, "--", "--choose").Paths.Single() == "--choose", "A file may be named like an option");
        Check(Ask("--send", "--choose", "--", "x").Choose, "The list of all skills");
        foreach (string[] wrong in new string[][]
        {
            new string[0], new string[] { "--background" }, new string[] { "--send" }, new string[] { "--send", "--" }, new string[] { "--send", "--", "" },
            new string[] { "--send", "x" }, new string[] { "--send", "--skill", "../x", "--", "x" }, new string[] { "--send", "--skill" },
            new string[] { "--send", "--text", "--", "x" },
        })
        {
            Check(Ask(wrong) == null, "Accepted: " + string.Join(" ", wrong));
        }

        // Each file comes in a message of its own. Those of one press end up together, in any order.
        List<Program.HandedRequest> waiting = new List<Program.HandedRequest>();
        foreach (string[] args in new string[][]
        {
            new string[] { "--send", "--skill", Skill, "--", @"C:\a.txt" }, new string[] { "--send", "--", @"C:\b.txt" },
            new string[] { "--send", "--skill", Skill, "--", "C:\\Reuni\u00E3o \"1\".txt" },
        })
        {
            Program.HandedRequest arrived = Program.HandedRequest.FromLine(Ask(args).ToLine());
            Check(arrived != null, "A message must arrive as it was sent");
            arrived.AddTo(waiting);
        }
        Check(waiting.Count == 2 && waiting[0].Skill == Skill && waiting[0].Paths.SequenceEqual(new string[] { @"C:\a.txt", "C:\\Reuni\u00E3o \"1\".txt" }), "Files of one press");
        Check(waiting[1].Skill == "" && !waiting[1].Choose && waiting[1].Paths.Single() == @"C:\b.txt", "Files of another press");
        foreach (string wrong in new string[] { "", "x", "[]", "{}", "{\"paths\":\"C:\"}", "{\"paths\":[]}", "{\"paths\":[1]}", "{\"paths\":[\"C:\"],\"skill\":\"x\"}" })
        {
            Check(Program.HandedRequest.FromLine(wrong) == null, "Accepted: " + wrong);
        }

        Check(waiting[1].ToBody() == "{\"paths\":[\"C:\\\\b.txt\"]}", waiting[1].ToBody());
        Check(waiting[0].ToBody().EndsWith("\"skill\":\"" + Skill + "\"}", StringComparison.Ordinal), waiting[0].ToBody());
        Program.HandedRequest many = Ask("--send", "--", "C:\\" + new string('\u00E3', 1000));
        for (int i = 0; i < 99; i++) many.Paths.Add(many.Paths[0]);
        Check(many.ToBody().Contains("\"more\":76"), "Files beyond the size of a message are counted");
    }

    internal static void CheckTextAndPictures()
    {
        // What `unswitch.cmd` passes on. PowerShell drops the `--` in front of the files.
        Func<string> piped = delegate { return "Total & <b>"; };
        Func<string[], Program.HandedRequest> command = delegate(string[] args) { return Program.HandedRequest.FromCommand(args, piped); };
        string here = System.IO.Path.GetFullPath("a.txt");
        Check(command(new string[] { "--command", "send", "a.txt" }).Paths.Single() == here, "A location relative to the open folder");
        Check(command(new string[] { "--command", "SEND", "--skill", Skill, "--", "a.txt" }).Skill == Skill, "A skill with a file");
        Program.HandedRequest text = command(new string[] { "--command", "send", "--text", "--choose" });
        Check(text.Text == "Total & <b>" && text.Choose && text.Paths.Count == 0, "Text from another command");
        foreach (string[] wrong in new string[][] { new string[] { "--command" }, new string[] { "--command", "send" }, new string[] { "--command", "open", "x" }, new string[] { "--command", "send", "--other", "x" } })
        {
            Check(command(wrong) == null, "Accepted: " + string.Join(" ", wrong));
        }
        Check(Ask("--send", "--skill", Skill).ToBody() == "{\"skill\":\"" + Skill + "\"}", "A skill can start without anything");

        Program.HandedRequest arrived = Program.HandedRequest.FromLine(text.ToLine());
        Check(arrived.Text == text.Text && arrived.Choose, "Text must arrive as it was sent");
        List<Program.HandedRequest> waiting = new List<Program.HandedRequest>();
        Ask("--send", "--choose", "--", "x").AddTo(waiting);
        arrived.AddTo(waiting);
        Check(waiting.Count == 2, "Text opens a message of its own");

        Program.HandedRequest large = new Program.HandedRequest { Text = new string('\u20AC', 20000) };
        Check(large.ToBody().Contains("\"cut\":true") && large.ToBody().Count(letter => letter == '\u20AC') == 16384, "Text is cut at a whole letter");
        large = new Program.HandedRequest { Text = new string('<', 48 * 1024) };
        string twice = new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(large.ToBody());
        Check(twice.Length < 230 * 1024 && twice.Contains("cut"), "Letters that take more room are counted as such: " + twice.Length);
        Check(new Program.HandedRequest { Text = "a\uD83D\uDE00" }.ToBody().Contains("a\uD83D\uDE00"), "A letter of two parts stays whole");

        byte[] utf8 = System.Text.Encoding.UTF8.GetBytes("Ol\u00E1 \u20AC");
        Check(Program.DecodeSentText(utf8, utf8.Length, false) == "Ol\u00E1 \u20AC", "UTF-8");
        Check(Program.DecodeSentText(utf8, utf8.Length - 1, true) == "Ol\u00E1 ", "A letter in the middle of a cut");
        Check(Program.DecodeSentText(new byte[] { 0x4F, 0x6C, 0xA0, 0x0D, 0x0A }, 5, false).StartsWith("Ol", StringComparison.Ordinal), "The letters of a command window");

        int bytes;
        string id = Program.PickedPicture.Keep(new byte[] { 1, 2, 3 });
        Check(Program.PickedPicture.Read(new string('0', 32), 0, 9, out bytes) == null, "Another picture");
        Check(Program.PickedPicture.Read(id, 0, 2, out bytes).SequenceEqual(new byte[] { 1, 2 }) && bytes == 3, "The first part");
        Check(Program.PickedPicture.Read(id, 2, 2, out bytes).Single() == 3, "The last part");
        Check(Program.PickedPicture.Read(id, 0, 2, out bytes) == null, "A picture can be read once");
        Check(new Program.HandedRequest { Picture = id, Choose = true }.ToBody() == "{\"picture\":\"" + id + "\",\"choose\":true}", "The message for a picture");
    }

    private static void CheckMenu(RegistryKey classes)
    {
        const string exe = @"C:\Users\alice\AppData\Local\Unswitch\bin\Unswitch.exe";
        // Another program's entry has to stay as it is.
        using (RegistryKey other = classes.CreateSubKey(@"*\shell\Other")) other.SetValue("", "Other");
        List<KeyValuePair<string, string>> skills = Enumerable.Range(0, 10).Select(i => new KeyValuePair<string, string>("skl_" + i.ToString("x16"), "Skill " + i)).ToList();
        Program.FileMenu.Write(classes, exe, "Send to Unswitch", "All skills\u2026", skills);
        Check(Entries(classes).Length == 12, "Ten skills, sending and all skills");
        skills = new List<KeyValuePair<string, string>>
        {
            new KeyValuePair<string, string>(Skill, "Q&A \r\n for \"Bob\""), new KeyValuePair<string, string>("\" & calc.exe", "Wrong"),
        };
        Program.FileMenu.Write(classes, exe, "Send to Unswitch", "", skills);
        string start = "\"" + exe + "\" --send ";
        Check(Entries(classes).SequenceEqual(new string[]
        {
            "00 Send to Unswitch = " + start + "-- \"%1\"",
            "01 Q&&A for \"Bob\" = " + start + "--skill " + Skill + " -- \"%1\"",
        }), string.Join("\n", Entries(classes)));
        foreach (string kind in new string[] { "*", "Directory" })
        {
            using (RegistryKey top = classes.OpenSubKey(kind + @"\shell\Unswitch"))
            {
                Check((string)top.GetValue("ExtendedSubCommandsKey") == "Unswitch.Menu" && (string)top.GetValue("MultiSelectModel") == "Player", "The menu for " + kind);
                Check(top.GetValue("") == null, "A name of its own would hide the menu");
            }
        }
        using (RegistryKey other = classes.OpenSubKey(@"*\shell\Other")) Check((string)other.GetValue("") == "Other", "Another program's entry");
        Check(Program.FileMenu.MenuText("@C:\\x.dll,-1")[0] != '@', "A name is never read from a file");
    }

    private static string[] Entries(RegistryKey classes)
    {
        using (RegistryKey shell = classes.OpenSubKey(@"Unswitch.Menu\shell"))
        {
            return shell.GetSubKeyNames().OrderBy(name => name, StringComparer.Ordinal).Select(name =>
            {
                using (RegistryKey entry = shell.OpenSubKey(name))
                using (RegistryKey command = entry.OpenSubKey("command"))
                    return name + " " + entry.GetValue("MUIVerb") + " = " + command.GetValue("");
            }).ToArray();
        }
    }
}
