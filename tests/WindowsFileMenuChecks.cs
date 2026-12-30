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
