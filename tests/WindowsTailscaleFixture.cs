// Stands in for tailscale.exe in the Windows tests. It answers from files beside it, and `serve` really passes connections
// on, from 127.0.0.2 in place of a Tailscale address.
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;

public static class TailscaleFixture
{
    public static int Main(string[] args)
    {
        string folder = AppDomain.CurrentDomain.BaseDirectory;
        string command = string.Join(" ", args);
        File.AppendAllText(Path.Combine(folder, "calls.txt"), command + "\n");
        if (command == "status --json") return Print(Path.Combine(folder, "status.json"));
        if (command.StartsWith("cert ", StringComparison.Ordinal)) return Print(Path.Combine(folder, "cert.pem"));
        if (args.Length != 3 || args[0] != "serve" || !args[1].StartsWith("--tcp=", StringComparison.Ordinal)) return 2;
        int port = int.Parse(args[1].Substring(6));
        if (args[2] != "tcp://127.0.0.1:" + port) return 2;
        string held = Path.Combine(folder, "held.txt");
        if (File.Exists(held))
        {
            // As when the command of a launcher that has just ended is still being cleaned up.
            File.Delete(held);
            Console.Error.WriteLine("updating config: listener already exists for port " + port);
            return 1;
        }
        TcpListener listener = new TcpListener(IPAddress.Parse("127.0.0.2"), port);
        listener.Start();
        Console.WriteLine("Available within your tailnet:\n\n|--> tcp://127.0.0.1:" + port + "\n\nPress Ctrl+C to exit.");
        Console.Out.Flush();
        string restart = Path.Combine(folder, "restart.txt");
        new Thread(delegate()
        {
            while (!File.Exists(restart)) Thread.Sleep(100);
            File.Delete(restart);
            Environment.Exit(0);
        }) { IsBackground = true }.Start();
        while (true)
        {
            TcpClient device = listener.AcceptTcpClient();
            TcpClient broker = new TcpClient(AddressFamily.InterNetwork);
            broker.Connect(IPAddress.Loopback, port);
            Pass(device, broker);
            Pass(broker, device);
        }
    }

    private static int Print(string file)
    {
        if (!File.Exists(file)) return 1;
        Console.Out.Write(File.ReadAllText(file));
        return 0;
    }

    private static void Pass(TcpClient from, TcpClient to)
    {
        new Thread(delegate()
        {
            try { from.GetStream().CopyTo(to.GetStream()); }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
            catch (InvalidOperationException) { }
            finally { from.Close(); to.Close(); }
        }) { IsBackground = true }.Start();
    }
}
