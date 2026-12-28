// Framely Bridge - the Windows notification-area icon.
//
// A small native program (C# 5 on the .NET Framework 4.8 that ships with
// Windows 10 and 11, compiled by scripts/bridge/build.mjs with Windows' own
// csc.exe): no runtime to install, a few megabytes of memory, and nothing
// of the web app or of media work in it. It starts, stops and watches
// framely-bridge.exe, which sits next to it, and shows what that program
// reports - it never decides a port, a path or a version for itself:
//
//   framely-bridge.exe --paths   folders, configured port, web app, release location (once)
//   bridge.json (state file)     the process id and the port it actually bound, or why it failed
//   GET /bridge/status           live facts, answered only to local programs
//
// Left-click: the status window. Right-click: open Framely, start / stop /
// restart, logs, folders, check for updates, quit. Closing the window leaves
// the Bridge running; "Quit Framely Bridge" stops both.
//
// What it calls "Running" is measured, never assumed: the program that
// answers on the port must be *this* installation's framely-bridge.exe (the
// status reply names its executable). Another Bridge on the port - a second
// installation, an old copy, a development build - is shown as a conflict,
// with its version, and is never taken for this one.
//
// Arguments: `--background` (the Startup shortcut) starts quietly; without
// it the status window opens too, so the Start menu entry always shows
// something. `--no-start` watches without starting the Bridge.
// `--uninstall` opens the uninstall window (the Start menu's "Uninstall
// Framely Bridge", the tray menu, and Framely's Bridge page use it); it
// runs the installer's own uninstaller once the person confirms.
// `--write-icon <file.ico>` writes the program icon (the build uses it, so
// the icon is drawn by the same code as the tray's). A second launch while
// one is running opens that one's status window instead.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Framely Bridge")]
[assembly: System.Reflection.AssemblyDescription("Framely Bridge notification-area icon")]
[assembly: System.Reflection.AssemblyCompany("Framely")]
[assembly: System.Reflection.AssemblyProduct("Framely Bridge")]

namespace Framely.Bridge.Tray
{
    enum BridgeState { Unknown, Starting, Running, Stopping, Restarting, Stopped, Error, Conflict, NotResponding }

    /// What the Bridge program says about itself (--paths). Read once; never guessed.
    class BridgeInfo
    {
        public string Version = "";
        public string Build = "";
        public string InstallDir = "";
        public string Executable = "";
        public string DataDir = "";
        public string StateFile = "";
        public string LogFile = "";
        public string Workspace = "";
        public string Host = "127.0.0.1";
        public int ConfiguredPort;
        public string AppUrl = "";
        public string ReleaseRepoUrl = "";
        public string ReleaseManifestUrl = "";
    }

    /// One poll: the state file and, if it answers, the live status.
    class Snapshot
    {
        public Dictionary<string, object> StateFile;
        public Dictionary<string, object> Live;
        public int Port;
    }

    /// Sizes in the status window are written for 96 DPI and scaled to the screen's (the process is DPI-aware, so text is sharp).
    static class Dpi
    {
        public static float K = 1f;

        public static void Measure()
        {
            try { using (var g = Graphics.FromHwnd(IntPtr.Zero)) K = Math.Max(1f, g.DpiX / 96f); } catch { }
        }

        public static int S(int value) { return (int)Math.Round(value * K); }
        public static Size Size(int w, int h) { return new Size(S(w), S(h)); }
        public static Padding Pad(int l, int t, int r, int b) { return new Padding(S(l), S(t), S(r), S(b)); }
    }

    /// The workspace folders the person approved for Framely, as the Bridge keeps them in workspaces.json
    /// (server/services/bridgeWorkspaces.ts): { version, workspaces: [ { id, root, name, approvedAt } ] }. Reading and
    /// removing one, nothing else - the tray never adds an approval, and never touches the folders themselves. Kept apart
    /// from the menu so it is tested on its own (tests/bridgeWorkspaces.test.ts compiles it with a harness).
    static class WorkspaceApprovals
    {
        public static List<Dictionary<string, object>> Read(string file)
        {
            var list = new List<Dictionary<string, object>>();
            if (file == null || !File.Exists(file)) return list;
            Dictionary<string, object> doc = null;
            try { doc = Json.Parse(File.ReadAllText(file)); } catch { }
            object raw;
            if (doc == null || !doc.TryGetValue("workspaces", out raw)) return list;
            var items = raw as System.Collections.ArrayList;
            if (items == null) return list;
            foreach (object item in items)
            {
                var entry = item as Dictionary<string, object>;
                if (entry != null && Json.Str(entry, "id") != null) list.Add(entry);
            }
            return list;
        }

        /// Removes approval `id`, writing the file whole and swapping it in (a reader never sees half a file). The other
        /// approvals are kept as they were. False when it could not be written.
        public static bool Revoke(string file, string id)
        {
            var kept = new System.Collections.ArrayList();
            foreach (var entry in Read(file)) if (Json.Str(entry, "id") != id) kept.Add(entry);
            var doc = new Dictionary<string, object> { { "version", 1 }, { "workspaces", kept } };
            string temp = file + "." + Guid.NewGuid().ToString("N").Substring(0, 8) + ".tmp";
            try
            {
                File.WriteAllText(temp, new JavaScriptSerializer().Serialize(doc));
                if (File.Exists(file)) File.Replace(temp, file, null);
                else File.Move(temp, file);
                return true;
            }
            catch
            {
                try { File.Delete(temp); } catch { }
                return false;
            }
        }
    }

    static class Json
    {
        static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer();

        public static Dictionary<string, object> Parse(string text)
        {
            try { return Serializer.Deserialize<Dictionary<string, object>>(text); }
            catch { return null; }
        }

        public static string Str(Dictionary<string, object> d, string key)
        {
            object value;
            if (d == null || !d.TryGetValue(key, out value) || value == null) return null;
            return Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture);
        }

        public static long? Num(Dictionary<string, object> d, string key)
        {
            object value;
            if (d == null || !d.TryGetValue(key, out value) || value == null) return null;
            try { return Convert.ToInt64(value, System.Globalization.CultureInfo.InvariantCulture); }
            catch { return null; }
        }

        public static Dictionary<string, object> Obj(Dictionary<string, object> d, string key)
        {
            object value;
            if (d == null || !d.TryGetValue(key, out value)) return null;
            return value as Dictionary<string, object>;
        }
    }

    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        public const string ShowSignal = @"Local\FramelyBridgeTray.Show";
        /// Asks a running tray to stop the Bridge and quit (the uninstall window uses it before removing files).
        public const string QuitSignal = @"Local\FramelyBridgeTray.Quit";

        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length == 2 && args[0] == "--write-icon")
            {
                Icons.WriteIco(args[1]);
                return 0;
            }
            if (Array.IndexOf(args, "--uninstall") >= 0)
            {
                try { SetProcessDPIAware(); } catch { }
                Dpi.Measure();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                return Uninstaller.Run(args);
            }
            bool created;
            using (var mutex = new Mutex(true, @"Local\FramelyBridgeTray", out created))
            {
                if (!created)
                {
                    // Already running: bring its status window forward instead of a second icon.
                    try { using (var show = EventWaitHandle.OpenExisting(ShowSignal)) show.Set(); } catch { }
                    return 0;
                }
                try { SetProcessDPIAware(); } catch { }
                Dpi.Measure();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                bool start = Array.IndexOf(args, "--no-start") < 0;
                bool quiet = Array.IndexOf(args, "--background") >= 0;
                Application.Run(new TrayContext(start, !quiet));
                GC.KeepAlive(mutex);
            }
            return 0;
        }
    }

    static class Icons
    {
        static readonly Color Blue = Color.FromArgb(0x5b, 0x9c, 0xf6);
        static readonly Color Purple = Color.FromArgb(0x8b, 0x5c, 0xf6);

        static GraphicsPath RoundedRect(RectangleF r, float radius)
        {
            var path = new GraphicsPath();
            float d = radius * 2;
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        /// The Framely mark, drawn at any size, with an optional status dot.
        public static Bitmap Draw(int size, Color? status)
        {
            var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                float k = size / 32f;
                using (var square = RoundedRect(new RectangleF(3 * k, 4.5f * k, 26 * k, 26 * k), 8 * k))
                {
                    var left = new[] { new PointF(0, 0), new PointF(18.2f * k, 0), new PointF(11.2f * k, 32 * k), new PointF(0, 32 * k) };
                    var right = new[] { new PointF(21.2f * k, 0), new PointF(32 * k, 0), new PointF(32 * k, 32 * k), new PointF(14.2f * k, 32 * k) };
                    using (var clip = new GraphicsPath())
                    using (var brush = new SolidBrush(Blue))
                    {
                        clip.AddPolygon(left);
                        g.SetClip(clip);
                        g.FillPath(brush, square);
                        g.ResetClip();
                    }
                    using (var clip = new GraphicsPath())
                    using (var brush = new SolidBrush(Purple))
                    {
                        clip.AddPolygon(right);
                        g.SetClip(clip);
                        g.TranslateTransform(0.6f * k, -1.8f * k);
                        g.FillPath(brush, square);
                        g.ResetTransform();
                        g.ResetClip();
                    }
                }
                if (status.HasValue)
                {
                    float r = size * 0.24f;
                    var dot = new RectangleF(size - 2 * r - 0.5f, size - 2 * r - 0.5f, 2 * r, 2 * r);
                    using (var ring = new SolidBrush(Color.White)) g.FillEllipse(ring, RectangleF.Inflate(dot, size * 0.06f, size * 0.06f));
                    using (var fill = new SolidBrush(status.Value)) g.FillEllipse(fill, dot);
                }
            }
            return bmp;
        }

        /// A multi-size .ico with PNG images (Windows Vista and later).
        public static void WriteIco(string file)
        {
            int[] sizes = { 16, 24, 32, 48, 64, 256 };
            var images = new List<byte[]>();
            foreach (int size in sizes)
            {
                using (var bmp = Draw(size, null))
                using (var ms = new MemoryStream())
                {
                    bmp.Save(ms, ImageFormat.Png);
                    images.Add(ms.ToArray());
                }
            }
            using (var fs = File.Create(file))
            using (var w = new BinaryWriter(fs))
            {
                w.Write((short)0); w.Write((short)1); w.Write((short)sizes.Length);
                int offset = 6 + 16 * sizes.Length;
                for (int i = 0; i < sizes.Length; i++)
                {
                    w.Write((byte)(sizes[i] >= 256 ? 0 : sizes[i]));
                    w.Write((byte)(sizes[i] >= 256 ? 0 : sizes[i]));
                    w.Write((byte)0); w.Write((byte)0);
                    w.Write((short)1); w.Write((short)32);
                    w.Write(images[i].Length); w.Write(offset);
                    offset += images[i].Length;
                }
                foreach (var image in images) w.Write(image);
            }
        }
    }

    class TrayContext : ApplicationContext
    {
        static readonly Color Green = Color.FromArgb(0x2f, 0xb8, 0x6e);
        static readonly Color Amber = Color.FromArgb(0xe8, 0xa3, 0x2e);
        static readonly Color Red = Color.FromArgb(0xe5, 0x48, 0x4d);
        static readonly Color Grey = Color.FromArgb(0x8b, 0x91, 0x9e);

        readonly NotifyIcon icon = new NotifyIcon();
        readonly Control ui = new Control();
        readonly Dictionary<BridgeState, Icon> stateIcons = new Dictionary<BridgeState, Icon>();
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        readonly string exe;
        BridgeInfo info;
        string infoError;
        Snapshot last = new Snapshot();
        StatusForm form;
        Process child;
        DateTime startRequestedAt = DateTime.MinValue;
        bool userStopped;
        bool polling;
        BridgeState state = BridgeState.Unknown;
        string errorMessage;
        ToolStripMenuItem header, startItem, stopItem, restartItem;
        BridgeState? operation;
        string operationError;

        public TrayContext(bool start, bool showStatus)
        {
            exe = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "framely-bridge.exe");
            ui.CreateControl();
            int small = Math.Max(16, SystemInformation.SmallIconSize.Width);
            stateIcons[BridgeState.Unknown] = Icon.FromHandle(Icons.Draw(small, Grey).GetHicon());
            stateIcons[BridgeState.Starting] = Icon.FromHandle(Icons.Draw(small, Amber).GetHicon());
            stateIcons[BridgeState.Running] = Icon.FromHandle(Icons.Draw(small, Green).GetHicon());
            stateIcons[BridgeState.Stopped] = Icon.FromHandle(Icons.Draw(small, Grey).GetHicon());
            stateIcons[BridgeState.Error] = Icon.FromHandle(Icons.Draw(small, Red).GetHicon());
            stateIcons[BridgeState.Conflict] = stateIcons[BridgeState.Error];
            stateIcons[BridgeState.NotResponding] = Icon.FromHandle(Icons.Draw(small, Amber).GetHicon());
            stateIcons[BridgeState.Stopping] = stateIcons[BridgeState.NotResponding];
            stateIcons[BridgeState.Restarting] = stateIcons[BridgeState.NotResponding];
            icon.Icon = stateIcons[BridgeState.Unknown];
            icon.Text = "Framely Bridge";
            icon.ContextMenuStrip = BuildMenu();
            icon.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) ShowStatus(); };
            icon.Visible = true;

            LoadInfo();
            ListenForShow();
            ListenForQuit();
            timer.Interval = 3000;
            timer.Tick += delegate { Poll(); };
            timer.Start();

            // Started with the session: start the Bridge unless one already answers.
            if (start && info != null)
            {
                ThreadPool.QueueUserWorkItem(delegate
                {
                    var snap = Read();
                    ui.BeginInvoke((MethodInvoker)delegate { Apply(snap); if (snap.Live == null) StartBridge(); });
                });
            }
            else Poll();
            if (showStatus) ShowStatus();
        }

        public BridgeInfo Info { get { return info; } }
        public Snapshot Last { get { return last; } }
        public BridgeState State { get { return state; } }
        public string ErrorMessage { get { return errorMessage ?? infoError; } }

        void LoadInfo()
        {
            if (!File.Exists(exe)) { infoError = "The Framely Bridge program is missing. Reinstall Framely Bridge."; return; }
            try
            {
                var psi = new ProcessStartInfo(exe, "--paths") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8 };
                using (var p = Process.Start(psi))
                {
                    string output = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(15000);
                    var d = Json.Parse(output);
                    if (d == null) { infoError = "Framely Bridge did not describe itself."; return; }
                    var i = new BridgeInfo();
                    i.Version = Json.Str(d, "version") ?? "";
                    i.Build = Json.Str(d, "build") ?? "";
                    i.InstallDir = Json.Str(d, "installDir") ?? "";
                    i.Executable = Json.Str(d, "executable") ?? exe;
                    i.DataDir = Json.Str(d, "dataDir") ?? "";
                    i.StateFile = Json.Str(d, "stateFile") ?? "";
                    i.LogFile = Json.Str(d, "logFile") ?? "";
                    i.Workspace = Json.Str(d, "workspace") ?? "";
                    i.Host = Json.Str(d, "host") ?? "127.0.0.1";
                    i.ConfiguredPort = (int)(Json.Num(d, "configuredPort") ?? 0);
                    i.AppUrl = Json.Str(d, "appUrl") ?? "";
                    i.ReleaseRepoUrl = Json.Str(d, "releaseRepoUrl") ?? "";
                    i.ReleaseManifestUrl = Json.Str(d, "releaseManifestUrl") ?? "";
                    info = i;
                }
            }
            catch (Exception e) { infoError = "Framely Bridge could not be asked about itself: " + e.Message; }
        }

        void ListenForQuit()
        {
            var thread = new Thread(delegate()
            {
                using (var quit = new EventWaitHandle(false, EventResetMode.AutoReset, Program.QuitSignal))
                {
                    quit.WaitOne();
                    try { ui.BeginInvoke((MethodInvoker)delegate { Quit(true); }); } catch { }
                }
            });
            thread.IsBackground = true;
            thread.Start();
        }

        void ListenForShow()
        {
            var thread = new Thread(delegate()
            {
                using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, Program.ShowSignal))
                {
                    while (true)
                    {
                        show.WaitOne();
                        try { ui.BeginInvoke((MethodInvoker)ShowStatus); } catch { return; }
                    }
                }
            });
            thread.IsBackground = true;
            thread.Start();
        }

        ContextMenuStrip BuildMenu()
        {
            var menu = new ContextMenuStrip();
            header = new ToolStripMenuItem("Framely Bridge") { Enabled = false };
            menu.Items.Add(header);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Open Framely", null, delegate { OpenApp(); });
            menu.Items.Add("Status…", null, delegate { ShowStatus(); });
            menu.Items.Add(new ToolStripSeparator());
            startItem = new ToolStripMenuItem("Start Bridge", null, delegate { StartOrRetry(); });
            stopItem = new ToolStripMenuItem("Stop Bridge", null, delegate { StopBridge(true); });
            restartItem = new ToolStripMenuItem("Restart Bridge", null, delegate { RestartBridge(); });
            menu.Items.Add(startItem);
            menu.Items.Add(stopItem);
            menu.Items.Add(restartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Open log", null, delegate { OpenLog(); });
            var folders = new ToolStripMenuItem("Open folder");
            folders.DropDownItems.Add("Program folder", null, delegate { OpenFolder(info == null ? null : info.InstallDir); });
            folders.DropDownItems.Add("Settings and logs", null, delegate { OpenFolder(info == null ? null : info.DataDir); });
            folders.DropDownItems.Add("Temporary workspace", null, delegate { OpenFolder(info == null ? null : info.Workspace); });
            menu.Items.Add(folders);
            // Workspace folders the person approved for Framely (server/services/bridgeWorkspaces.ts): each can be
            // closed again here. Filled when the menu opens, from workspaces.json in the Bridge's settings folder.
            workspacesItem = new ToolStripMenuItem("Workspace folders");
            menu.Items.Add(workspacesItem);
            // Review Hosting (server/services/reviewKeeping.ts): what this computer keeps available, as the Bridge last told it.
            hostingItem = new ToolStripMenuItem("Review Hosting");
            menu.Items.Add(hostingItem);
            menu.Items.Add("Check for updates…", null, delegate { CheckForUpdates(); });
            menu.Items.Add("Uninstall Framely Bridge…", null, delegate { OpenUninstall(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Quit Framely Bridge", null, delegate { Quit(false); });
            menu.Opening += delegate { RefreshMenu(); RefreshWorkspaces(); RefreshHosting(); };
            return menu;
        }

        ToolStripMenuItem workspacesItem;
        ToolStripMenuItem hostingItem;
        HostingForm hostingForm;

        /// What the running Bridge says of Review Hosting; null when it isn't running or can't do it.
        public Dictionary<string, object> Hosting { get { return last.Live != null && IsOurs(last.Live) ? Json.Obj(last.Live, "hosting") : null; } }

        public void ShowHosting()
        {
            if (hostingForm == null || hostingForm.IsDisposed) hostingForm = new HostingForm(delegate { return Hosting; }, TellReview, OpenApp);
            hostingForm.Render();
            hostingForm.Show();
            if (hostingForm.WindowState == FormWindowState.Minimized) hostingForm.WindowState = FormWindowState.Normal;
            hostingForm.Activate();
        }

        void RefreshHosting()
        {
            if (hostingItem == null) return;
            var items = hostingItem.DropDownItems;
            items.Clear();
            items.Add("Open Review Hosting…", null, delegate { ShowHosting(); });
            var hosting = Hosting;
            if (hosting == null) { items.Add(new ToolStripMenuItem("Start Framely Bridge to use it") { Enabled = false }); return; }
            bool on = Json.Str(hosting, "on") == "True";
            items.Add(new ToolStripMenuItem("Host reviews from this computer", null, delegate { TellReview(null, "hosting", on ? "{\"on\":false}" : "{\"on\":true}"); }) { Checked = on });
            items.Add(new ToolStripSeparator());
            var list = HostingForm.Reviews(hosting);
            if (list.Count == 0) { items.Add(new ToolStripMenuItem("No reviews are kept here") { Enabled = false }); return; }
            foreach (var entry in list)
            {
                string id = Json.Str(entry, "id");
                string title = Json.Str(entry, "title") ?? "A review";
                string state = Json.Str(entry, "state");
                // "&" would underline the letter after it.
                var item = new ToolStripMenuItem(title.Replace("&", "&&"));
                item.DropDownItems.Add(new ToolStripMenuItem(HostingForm.StateWords(entry)) { Enabled = false });
                item.DropDownItems.Add(new ToolStripSeparator());
                if (state == "on" || state == "asking") item.DropDownItems.Add("Pause", null, delegate { TellReview(id, "pause", ""); });
                if (state == "paused") item.DropDownItems.Add("Resume", null, delegate { TellReview(id, "resume", ""); });
                item.DropDownItems.Add("Stop and delete the copy here…", null, delegate { if (HostingForm.AskStop(title)) TellReview(id, "stop", ""); });
                items.Add(item);
            }
        }

        /// One word about one review, or about hosting as a whole (no id), to the Bridge on this computer; what came of it is read back at the next look.
        void TellReview(string id, string what, string body)
        {
            string url = "http://" + info.Host + ":" + Port + "/bridge/reviews/" + (id == null ? "" : Uri.EscapeDataString(id) + "/") + what;
            ThreadPool.QueueUserWorkItem(delegate
            {
                bool done = false;
                try
                {
                    var request = (HttpWebRequest)WebRequest.Create(url);
                    request.Proxy = null;
                    request.Method = "POST";
                    request.ContentType = "application/json";
                    request.Timeout = 20000;
                    byte[] bytes = Encoding.UTF8.GetBytes(body);
                    request.ContentLength = bytes.Length;
                    using (var stream = request.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
                    using (var response = (HttpWebResponse)request.GetResponse()) done = response.StatusCode == HttpStatusCode.OK;
                }
                catch { }
                try
                {
                    ui.BeginInvoke((MethodInvoker)delegate
                    {
                        if (!done) MessageBox.Show("Framely Bridge did not answer, so nothing was changed. Try again, or quit Framely Bridge to stop everything it shares.", "Framely Bridge", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        Poll();
                    });
                }
                catch { }
            });
        }

        string WorkspacesFile()
        {
            return info == null || string.IsNullOrEmpty(info.DataDir) ? null : Path.Combine(info.DataDir, "workspaces.json");
        }

        List<Dictionary<string, object>> ReadWorkspaces()
        {
            string file = WorkspacesFile();
            return file == null ? new List<Dictionary<string, object>>() : WorkspaceApprovals.Read(file);
        }

        void RefreshWorkspaces()
        {
            if (workspacesItem == null) return;
            workspacesItem.DropDownItems.Clear();
            var list = ReadWorkspaces();
            if (list.Count == 0)
            {
                workspacesItem.DropDownItems.Add(new ToolStripMenuItem("None approved") { Enabled = false });
                return;
            }
            foreach (var entry in list)
            {
                string id = Json.Str(entry, "id");
                string name = Json.Str(entry, "name") ?? id;
                string root = Json.Str(entry, "root");
                var item = new ToolStripMenuItem(name) { ToolTipText = root };
                item.DropDownItems.Add("Open folder", null, delegate { OpenFolder(root); });
                item.DropDownItems.Add("Remove Framely's access", null, delegate { RevokeWorkspace(id, name); });
                workspacesItem.DropDownItems.Add(item);
            }
        }

        /// Closes a folder to Framely: it is removed from the approvals (the Bridge reads the file again). The folder and
        /// its files are not touched.
        void RevokeWorkspace(string id, string name)
        {
            var answer = MessageBox.Show("Framely will no longer be able to open \"" + name + "\" through the Bridge. The folder and its files are not changed; you can choose it again in Framely at any time.", "Remove Framely's access", MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
            if (answer != DialogResult.OK) return;
            string file = WorkspacesFile();
            if (file == null) return;
            if (!WorkspaceApprovals.Revoke(file, id))
                MessageBox.Show("The approval could not be removed. Try again, or remove the folder in Framely (Settings, Data & storage).", "Framely Bridge", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        // ---------------------------------------------------------------- polling

        Snapshot Read()
        {
            var snap = new Snapshot();
            if (info == null) return snap;
            try { if (File.Exists(info.StateFile)) snap.StateFile = Json.Parse(File.ReadAllText(info.StateFile)); } catch { }
            long? filePort = Json.Num(snap.StateFile, "port");
            snap.Port = filePort.HasValue && filePort.Value > 0 ? (int)filePort.Value : info.ConfiguredPort;
            snap.Live = HttpJson("http://" + info.Host + ":" + snap.Port + "/bridge/status", 1500);
            return snap;
        }

        static Dictionary<string, object> HttpJson(string url, int timeoutMs)
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Proxy = null;
                request.Timeout = timeoutMs;
                request.ReadWriteTimeout = timeoutMs;
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    var d = Json.Parse(reader.ReadToEnd());
                    return d != null && Json.Str(d, "name") == "Framely Bridge" ? d : null;
                }
            }
            catch { return null; }
        }

        void Poll()
        {
            if (polling || info == null) { if (info == null) Apply(new Snapshot()); return; }
            polling = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                var snap = Read();
                try { ui.BeginInvoke((MethodInvoker)delegate { polling = false; Apply(snap); }); } catch { }
            });
        }

        /// Is this status reply from this installation's framely-bridge.exe? Its instance fingerprint
        /// (a hash of the program's path) says so; older Bridges do not report one - then the
        /// process id is looked up.
        public bool IsOurs(Dictionary<string, object> live)
        {
            if (live == null) return false;
            string reported = Json.Str(live, "instance");
            if (!string.IsNullOrEmpty(reported)) return string.Equals(reported, InstanceId(exe), StringComparison.OrdinalIgnoreCase);
            long? pid = Json.Num(live, "pid");
            return pid.HasValue && ProcessIsOurs((int)pid.Value);
        }

        /// The same fingerprint the Bridge reports (server/bridge/install.ts instanceId): SHA-256 of
        /// the canonical, lower-cased executable path, first 16 hex digits.
        static string InstanceId(string path)
        {
            try
            {
                string canonical = Path.GetFullPath(LongPath(path)).ToLowerInvariant();
                using (var sha = System.Security.Cryptography.SHA256.Create())
                {
                    var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(canonical));
                    var sb = new StringBuilder();
                    for (int i = 0; i < 8; i++) sb.Append(bytes[i].ToString("x2"));
                    return sb.ToString();
                }
            }
            catch { return ""; }
        }

        static bool SamePath(string a, string b)
        {
            try { return string.Equals(Path.GetFullPath(LongPath(a)).TrimEnd('\\'), Path.GetFullPath(LongPath(b)).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase); }
            catch { return false; }
        }

        bool ProcessIsOurs(int pid)
        {
            try
            {
                using (var p = Process.GetProcessById(pid))
                {
                    if (p.HasExited) return false;
                    string path = null;
                    try { path = p.MainModule.FileName; } catch { }
                    return path != null ? SamePath(path, exe) : string.Equals(p.ProcessName, "framely-bridge", StringComparison.OrdinalIgnoreCase);
                }
            }
            catch { return false; }
        }

        /// This installation's Bridge process, if one is alive (whether or not it answers).
        bool OurProcessAlive(Snapshot snap)
        {
            if (child != null && !child.HasExited) return true;
            long? pid = Json.Num(snap.StateFile, "pid");
            return pid.HasValue && Json.Str(snap.StateFile, "state") == "running" && ProcessIsOurs((int)pid.Value);
        }

        void Apply(Snapshot snap)
        {
            last = snap;
            var previous = state;
            string fileState = Json.Str(snap.StateFile, "state");
            bool alive = info != null && OurProcessAlive(snap);
            bool withinStart = (DateTime.Now - startRequestedAt).TotalSeconds < 25;
            errorMessage = null;
            if (operation != null) { state = operation.Value; }
            else if (info == null) { state = BridgeState.Error; }
            else if (snap.Live != null && IsOurs(snap.Live)) { state = BridgeState.Running; userStopped = false; }
            else if (snap.Live != null)
            {
                // Something answers on the port, and it is not this installation: never "Running".
                state = BridgeState.Conflict;
                bool dev = Json.Str(snap.Live, "development") == "True";
                errorMessage = "Port " + snap.Port + " is used by " + (dev ? "a development copy of Framely Bridge" : "another Framely Bridge installation") + " (version " + (Json.Str(snap.Live, "version") ?? "unknown") + ", process " + (Json.Str(snap.Live, "pid") ?? "?") + "). Framely talks to that one, not to this installation. Close it, then press Retry.";
            }
            else if (alive && withinStart) { state = BridgeState.Starting; }
            else if (alive) { state = BridgeState.NotResponding; errorMessage = "Framely Bridge is running but does not answer on 127.0.0.1:" + snap.Port + ". Restart it; if that does not help, the log has the details."; }
            else if (!userStopped && withinStart && child != null && !child.HasExited) { state = BridgeState.Starting; }
            else if (!userStopped && fileState == "error")
            {
                state = Json.Str(snap.StateFile, "reason") == "other-bridge" ? BridgeState.Error : BridgeState.Error;
                errorMessage = Json.Str(snap.StateFile, "message") ?? "Framely Bridge could not start.";
            }
            else if (!userStopped && child != null && child.HasExited && child.ExitCode != 0)
            {
                state = BridgeState.Error;
                errorMessage = "Framely Bridge stopped unexpectedly. The log has the details.";
            }
            else { state = BridgeState.Stopped; }
            if (operationError != null) errorMessage = operationError;

            icon.Icon = stateIcons[state];
            icon.Text = Clip("Framely Bridge " + (info != null ? info.Version : "") + " - " + Describe(state) + (state == BridgeState.Running ? " on " + (info != null ? info.Host : "127.0.0.1") + ":" + Port : ""), 63);
            if (state == BridgeState.Error && previous != BridgeState.Error && previous != BridgeState.Unknown)
                icon.ShowBalloonTip(6000, "Framely Bridge", ErrorMessage ?? "Framely Bridge is not running.", ToolTipIcon.Warning);
            RefreshMenu();
            if (form != null && form.Visible) form.Render();
            if (hostingForm != null && !hostingForm.IsDisposed && hostingForm.Visible) hostingForm.Render();
        }

        public int Port
        {
            get
            {
                long? live = Json.Num(last.Live, "port");
                return live.HasValue ? (int)live.Value : last.Port;
            }
        }

        public static string Describe(BridgeState s)
        {
            switch (s)
            {
                case BridgeState.Running: return "Running";
                case BridgeState.Starting: return "Starting…";
                case BridgeState.Stopping: return "Stopping…";
                case BridgeState.Restarting: return "Restarting…";
                case BridgeState.Stopped: return "Stopped";
                case BridgeState.Conflict: return "Another Bridge is using the port";
                case BridgeState.NotResponding: return "Running, not responding";
                case BridgeState.Error: return "Not running (error)";
                default: return "Checking…";
            }
        }

        static string Clip(string s, int max) { return s.Length <= max ? s : s.Substring(0, max - 1) + "…"; }

        void RefreshMenu()
        {
            if (header == null) return;
            header.Text = "Framely Bridge " + (info != null ? info.Version : "") + " - " + Describe(state);
            var c = Controls(state);
            startItem.Text = c.StartText + (c.StartText == "Retry" ? "" : " Bridge");
            startItem.Enabled = c.Start;
            stopItem.Enabled = c.Stop;
            restartItem.Enabled = c.Restart;
        }

        // ---------------------------------------------------------------- control

        /// Which controls make sense in a state - the tray menu and the status window use the same answer.
        public struct ControlSet { public bool Start, Stop, Restart; public string StartText; }

        public ControlSet Controls(BridgeState s)
        {
            var c = new ControlSet { StartText = "Start" };
            bool ready = info != null && File.Exists(exe);
            switch (s)
            {
                case BridgeState.Stopped:
                case BridgeState.Error:
                    c.Start = ready; break;
                case BridgeState.Starting:
                    c.StartText = "Starting…"; break;
                case BridgeState.Running:
                case BridgeState.NotResponding:
                    c.Stop = true; c.Restart = true; break;
                case BridgeState.Conflict:
                    c.Start = ready; c.StartText = "Retry"; break;
                case BridgeState.Unknown:
                    c.Start = false; break;
            }
            return c;
        }

        /// Start, or - in a conflict - look again and start if the port is free now.
        public void StartOrRetry()
        {
            if (state == BridgeState.Conflict) { operationError = null; Poll(); ThreadPool.QueueUserWorkItem(delegate { Thread.Sleep(800); try { ui.BeginInvoke((MethodInvoker)delegate { if (state != BridgeState.Conflict && state != BridgeState.Running) StartBridge(); }); } catch { } }); return; }
            userStopped = false;
            StartBridge();
        }

        public void StartBridge()
        {
            if (info == null || !File.Exists(exe)) return;
            operationError = null;
            try
            {
                var psi = new ProcessStartInfo(exe) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(exe) };
                child = Process.Start(psi);
                startRequestedAt = DateTime.Now;
                userStopped = false;
                state = BridgeState.Starting;
                icon.Icon = stateIcons[state];
                RefreshMenu();
                if (form != null && form.Visible) form.Render();
                if (hostingForm != null && !hostingForm.IsDisposed && hostingForm.Visible) hostingForm.Render();
            }
            catch (Exception e)
            {
                state = BridgeState.Error;
                operationError = "Framely Bridge could not be started: " + e.Message;
                if (form != null && form.Visible) form.Render();
                if (hostingForm != null && !hostingForm.IsDisposed && hostingForm.Visible) hostingForm.Render();
            }
        }

        /// This installation's running Bridge process - never another program's.
        Process RunningBridge()
        {
            var candidates = new List<long?> { IsOurs(last.Live) ? Json.Num(last.Live, "pid") : null, Json.Num(last.StateFile, "pid") };
            foreach (var pid in candidates)
            {
                if (!pid.HasValue) continue;
                if (ProcessIsOurs((int)pid.Value)) { try { return Process.GetProcessById((int)pid.Value); } catch { } }
            }
            if (child != null && !child.HasExited) return child;
            return null;
        }

        /// Stops this installation's Bridge (with the imports it runs) on a worker thread; the window shows "Stopping…".
        public void StopBridge(bool byUser)
        {
            RunOperation(BridgeState.Stopping, delegate
            {
                if (!StopNow()) return "This installation's Framely Bridge is not running, so there was nothing to stop.";
                if (byUser) userStopped = true;
                return null;
            });
        }

        public void RestartBridge()
        {
            RunOperation(BridgeState.Restarting, delegate
            {
                StopNow();
                try { ui.Invoke((MethodInvoker)delegate { operation = null; StartBridge(); }); } catch { }
                return null;
            });
        }

        /// Kills this installation's Bridge process tree; true if there was one.
        bool StopNow()
        {
            var p = RunningBridge();
            if (p == null) return false;
            // With the imports it is running (yt-dlp, FFmpeg): the whole tree, by process id, never by name.
            try
            {
                var kill = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + p.Id + " /T /F") { UseShellExecute = false, CreateNoWindow = true };
                using (var k = Process.Start(kill)) k.WaitForExit(8000);
                p.WaitForExit(5000);
            }
            catch { try { p.Kill(); } catch { } }
            startRequestedAt = DateTime.MinValue;
            return true;
        }

        void RunOperation(BridgeState during, Func<string> work)
        {
            if (operation != null) return;
            operation = during;
            operationError = null;
            state = during;
            icon.Icon = stateIcons[state];
            RefreshMenu();
            if (form != null && form.Visible) form.Render();
            if (hostingForm != null && !hostingForm.IsDisposed && hostingForm.Visible) hostingForm.Render();
            ThreadPool.QueueUserWorkItem(delegate
            {
                string failure = null;
                try { failure = work(); } catch (Exception e) { failure = e.Message; }
                try
                {
                    ui.BeginInvoke((MethodInvoker)delegate
                    {
                        operation = null;
                        operationError = failure;
                        Poll();
                    });
                }
                catch { }
            });
        }

        void Quit(bool silent)
        {
            long? active = Json.Num(last.Live, "activeImports");
            if (!silent && IsOurs(last.Live) && active.HasValue && active.Value > 0 && MessageBox.Show("An import is still running. Quit Framely Bridge anyway?", "Framely Bridge", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            StopNow();
            userStopped = true;
            icon.Visible = false;
            timer.Stop();
            if (form != null) { form.AllowClose = true; form.Close(); }
            ExitThread();
        }

        public void OpenUninstall()
        {
            try { Process.Start(new ProcessStartInfo(Application.ExecutablePath, "--uninstall") { UseShellExecute = false }); } catch { }
        }

        // ---------------------------------------------------------------- opening things

        public void OpenApp()
        {
            if (info == null) return;
            string url = info.AppUrl;
            // Only a web address, from the Bridge's own description of itself.
            if (url.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || url.StartsWith("http://localhost", StringComparison.OrdinalIgnoreCase) || url.StartsWith("http://127.0.0.1", StringComparison.OrdinalIgnoreCase))
                Launch(url);
        }

        public void OpenUrl(string url)
        {
            if (!string.IsNullOrEmpty(url) && url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) Launch(url);
        }

        static void Launch(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
        }

        public void OpenFolder(string dir)
        {
            // Folders only, and only ones that exist: never a file handed to the shell.
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
            {
                MessageBox.Show("That folder does not exist yet. It is created when Framely Bridge first needs it.", "Framely Bridge", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            try { Process.Start("explorer.exe", "\"" + dir + "\""); } catch { }
        }

        public void OpenLog()
        {
            if (info == null) return;
            if (File.Exists(info.LogFile)) { try { Process.Start("notepad.exe", "\"" + info.LogFile + "\""); } catch { } }
            else OpenFolder(info.DataDir);
        }

        public void ShowStatus()
        {
            if (form == null || form.IsDisposed) form = new StatusForm(this);
            form.Render();
            form.Show();
            if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal;
            form.Activate();
            Poll();
        }

        public void CheckForUpdates()
        {
            if (info == null || !info.ReleaseManifestUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
            string manifestUrl = info.ReleaseManifestUrl;
            string installed = info.Version;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string latest = null;
                string failure = null;
                try
                {
                    ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; // TLS 1.2
                    using (var client = new WebClient())
                    {
                        client.Encoding = Encoding.UTF8;
                        latest = Json.Str(Json.Parse(client.DownloadString(manifestUrl)), "version");
                    }
                }
                catch (Exception e) { failure = e.Message; }
                ui.BeginInvoke((MethodInvoker)delegate
                {
                    if (latest == null)
                    {
                        MessageBox.Show("Could not check for updates right now." + (failure != null ? "\n\n" + failure : ""), "Framely Bridge", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        return;
                    }
                    if (Newer(latest, installed))
                    {
                        if (MessageBox.Show("Framely Bridge " + latest + " is available (you have " + installed + ").\n\nOpen Framely to install it? Framely shows what the update contains before anything is downloaded.", "Framely Bridge update", MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes && info.AppUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                            Launch(info.AppUrl + "?open=bridge");
                    }
                    else MessageBox.Show("You have the latest Framely Bridge (" + installed + ").", "Framely Bridge", MessageBoxButtons.OK, MessageBoxIcon.Information);
                });
            });
        }

        static bool Newer(string candidate, string current)
        {
            Version a, b;
            if (!Version.TryParse(candidate.Split('-')[0], out a) || !Version.TryParse(current.Split('-')[0], out b)) return false;
            return a > b;
        }

        // ---------------------------------------------------------------- diagnostics

        /// Facts only. No environment, no settings, no cookies or proxies (the Bridge never reports them),
        /// and the user's own folders shortened to their %NAMES%.
        public string Diagnostics()
        {
            var sb = new StringBuilder();
            sb.AppendLine("Framely Bridge diagnostics");
            sb.AppendLine("Status: " + Describe(state) + (ErrorMessage != null ? " - " + ErrorMessage : ""));
            if (info != null)
            {
                sb.AppendLine("Version: " + info.Version + " (build " + info.Build + ")");
                sb.AppendLine("Listening: " + info.Host + ":" + Port + (info.ConfiguredPort != Port ? " (configured " + info.ConfiguredPort + ")" : ""));
            }
            var live = last.Live;
            if (live != null && !IsOurs(live))
            {
                sb.AppendLine("Port answered by ANOTHER Bridge: version " + Json.Str(live, "version") + (Json.Str(live, "development") == "True" ? " (development copy)" : "") + ", process " + Json.Str(live, "pid"));
                live = null;
            }
            if (live != null)
            {
                sb.AppendLine("Process: " + Json.Str(live, "pid") + ", up " + Uptime(Json.Num(live, "uptimeSec")));
                sb.AppendLine("Last used by Framely: " + LastUsed(Json.Num(live, "lastAppRequestAt")));
                var install = Json.Obj(live, "install");
                if (install != null)
                {
                    string verified = Json.Str(install, "verified");
                    sb.AppendLine("Installation: " + Json.Str(install, "platform") + " " + Json.Str(install, "arch") + ", " + (verified == "True" ? "all components match their checksums" : verified == "False" ? "a component does NOT match its checksum" : "not an installed build"));
                }
                var tools = Json.Obj(live, "tools");
                foreach (var name in new[] { "ytDlp", "ffmpeg" })
                {
                    var tool = Json.Obj(tools, name);
                    if (tool != null) sb.AppendLine((name == "ytDlp" ? "yt-dlp" : "FFmpeg") + ": " + (Json.Str(tool, "available") == "True" ? (Json.Str(tool, "version") ?? "available") : "not found") + (Json.Str(tool, "bundled") == "True" ? " (bundled, verified)" : ""));
                }
            }
            if (info != null)
            {
                sb.AppendLine("Program folder: " + Mask(info.InstallDir));
                sb.AppendLine("Settings and logs: " + Mask(info.DataDir));
                sb.AppendLine("Temporary workspace: " + Mask(info.Workspace));
            }
            sb.AppendLine("Windows: " + Environment.OSVersion.Version + (Environment.Is64BitOperatingSystem ? ", 64-bit" : ""));
            return sb.ToString();
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint size);

        /// C:\Users\ABCDEF~1\... and C:\Users\Abcdef Ghi\... are the same folder; compare the long form.
        public static string LongPath(string path)
        {
            if (string.IsNullOrEmpty(path) || path.IndexOf('~') < 0) return path;
            var buffer = new StringBuilder(1024);
            uint n = GetLongPathName(path, buffer, (uint)buffer.Capacity);
            return n > 0 && n < buffer.Capacity ? buffer.ToString() : path;
        }

        public static string Mask(string path)
        {
            if (string.IsNullOrEmpty(path)) return "";
            path = LongPath(path);
            var names = new[] {
                new KeyValuePair<string, string>("%TEMP%", LongPath(Path.GetTempPath().TrimEnd('\\'))),
                new KeyValuePair<string, string>("%LOCALAPPDATA%", Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)),
                new KeyValuePair<string, string>("%APPDATA%", Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)),
                new KeyValuePair<string, string>("%USERPROFILE%", Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)),
            };
            foreach (var pair in names)
                if (!string.IsNullOrEmpty(pair.Value) && path.StartsWith(pair.Value, StringComparison.OrdinalIgnoreCase)) return pair.Key + path.Substring(pair.Value.Length);
            return path;
        }

        public static string Uptime(long? seconds)
        {
            if (!seconds.HasValue) return "-";
            var t = TimeSpan.FromSeconds(seconds.Value);
            return t.TotalHours >= 1 ? string.Format("{0}h {1}m", (int)t.TotalHours, t.Minutes) : t.TotalMinutes >= 1 ? string.Format("{0}m {1}s", t.Minutes, t.Seconds) : string.Format("{0}s", t.Seconds);
        }

        public static string LastUsed(long? epochMs)
        {
            if (!epochMs.HasValue) return "not since it started";
            var when = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(epochMs.Value).ToLocalTime();
            var ago = DateTime.Now - when;
            if (ago.TotalSeconds < 60) return "just now";
            if (ago.TotalMinutes < 60) return (int)ago.TotalMinutes + " min ago";
            return when.ToString("g");
        }
    }

    class StatusForm : Form
    {
        readonly TrayContext tray;
        readonly Label status = new Label();
        readonly Label detail = new Label();
        readonly TableLayoutPanel facts = new TableLayoutPanel();
        readonly TableLayoutPanel checks = new TableLayoutPanel();
        readonly ListView components = new ListView();
        readonly Button start = new Button(), stop = new Button(), restart = new Button();
        public bool AllowClose;

        public StatusForm(TrayContext tray)
        {
            this.tray = tray;
            Text = "Framely Bridge";
            Icon = Icon.FromHandle(Icons.Draw(32, null).GetHicon());
            Font = new Font("Segoe UI", 9f);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = Dpi.Size(580, 800);
            BackColor = SystemColors.Window;

            var root = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoScroll = true, Padding = Dpi.Pad(16, 14, 16, 12) };
            Controls.Add(root);

            var title = new Label { Text = "Framely Bridge", Font = new Font("Segoe UI Semibold", 13f), AutoSize = true, Margin = Dpi.Pad(0, 0, 0, 2) };
            root.Controls.Add(title);
            status.AutoSize = true; status.Font = new Font("Segoe UI Semibold", 10f); status.Margin = Dpi.Pad(0, 0, 0, 2);
            root.Controls.Add(status);
            detail.AutoSize = true; detail.MaximumSize = Dpi.Size(520, 0); detail.ForeColor = SystemColors.GrayText; detail.Margin = Dpi.Pad(0, 0, 0, 8);
            root.Controls.Add(detail);

            var controlRow = Row();
            start.Text = "Start"; stop.Text = "Stop"; restart.Text = "Restart";
            foreach (var b in new[] { start, stop, restart }) { b.AutoSize = true; controlRow.Controls.Add(b); }
            start.Click += delegate { tray.StartOrRetry(); };
            stop.Click += delegate { tray.StopBridge(true); };
            restart.Click += delegate { tray.RestartBridge(); };
            controlRow.Controls.Add(Btn("Open Framely", delegate { tray.OpenApp(); }));
            controlRow.Controls.Add(Btn("Review Hosting…", delegate { tray.ShowHosting(); }));
            root.Controls.Add(controlRow);

            root.Controls.Add(new Label { Text = "Checks", Font = new Font("Segoe UI Semibold", 9.5f), AutoSize = true, Margin = Dpi.Pad(0, 12, 0, 2) });
            checks.ColumnCount = 2;
            checks.AutoSize = true;
            checks.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, Dpi.S(22)));
            checks.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, Dpi.S(498)));
            checks.Margin = Dpi.Pad(0, 0, 0, 4);
            root.Controls.Add(checks);

            facts.ColumnCount = 2;
            facts.AutoSize = true;
            facts.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, Dpi.S(150)));
            facts.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, Dpi.S(370)));
            facts.Margin = Dpi.Pad(0, 10, 0, 6);
            root.Controls.Add(facts);

            var folderRow = Row();
            folderRow.Controls.Add(Btn("Program folder", delegate { tray.OpenFolder(tray.Info == null ? null : tray.Info.InstallDir); }));
            folderRow.Controls.Add(Btn("Settings and logs", delegate { tray.OpenFolder(tray.Info == null ? null : tray.Info.DataDir); }));
            folderRow.Controls.Add(Btn("Workspace", delegate { tray.OpenFolder(tray.Info == null ? null : tray.Info.Workspace); }));
            folderRow.Controls.Add(Btn("Log", delegate { tray.OpenLog(); }));
            root.Controls.Add(folderRow);

            root.Controls.Add(new Label { Text = "Components and licences", Font = new Font("Segoe UI Semibold", 9.5f), AutoSize = true, Margin = Dpi.Pad(0, 12, 0, 4) });
            components.View = View.Details;
            components.FullRowSelect = true;
            components.HeaderStyle = ColumnHeaderStyle.Nonclickable;
            components.Size = Dpi.Size(520, 118);
            components.Columns.Add("Component", Dpi.S(120));
            components.Columns.Add("Made by", Dpi.S(90));
            components.Columns.Add("Version", Dpi.S(130));
            components.Columns.Add("Licence", Dpi.S(170));
            root.Controls.Add(components);

            var bottom = Row();
            bottom.Margin = Dpi.Pad(0, 10, 0, 0);
            bottom.Controls.Add(Btn("Check for updates", delegate { tray.CheckForUpdates(); }));
            bottom.Controls.Add(Btn("Copy diagnostics", delegate { CopyDiagnostics(); }));
            bottom.Controls.Add(Btn("GitHub releases", delegate { if (tray.Info != null) tray.OpenUrl(tray.Info.ReleaseRepoUrl); }));
            bottom.Controls.Add(Btn("Uninstall…", delegate { tray.OpenUninstall(); }));
            bottom.Controls.Add(Btn("Close", delegate { Hide(); }));
            root.Controls.Add(bottom);

            root.Controls.Add(new Label { Text = "Closing this window leaves Framely Bridge running. To stop it, use Stop, or Quit in the icon's menu.", AutoSize = true, MaximumSize = Dpi.Size(520, 0), ForeColor = SystemColors.GrayText, Margin = Dpi.Pad(0, 8, 0, 0) });
        }

        static FlowLayoutPanel Row() { return new FlowLayoutPanel { AutoSize = true, WrapContents = true, Margin = Dpi.Pad(0, 2, 0, 2), MaximumSize = Dpi.Size(528, 0) }; }

        static Button Btn(string text, EventHandler onClick)
        {
            var b = new Button { Text = text, AutoSize = true };
            b.Click += onClick;
            return b;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // The window is a view: closing it never stops the Bridge.
            if (!AllowClose && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); }
            base.OnFormClosing(e);
        }

        /// One line of the checklist: ✓ (true), ✗ (false) or ○ (not a failure; null).
        void Check(bool? ok, string text, bool? overrideMark = null)
        {
            bool? mark = overrideMark.HasValue ? overrideMark : ok;
            var sign = new Label { Text = mark == true ? "\u2713" : mark == false ? "\u2717" : "\u25CB", AutoSize = true, Font = new Font("Segoe UI Semibold", 9.5f), Margin = Dpi.Pad(0, 2, 4, 2) };
            sign.ForeColor = mark == true ? Color.FromArgb(0x1f, 0x8a, 0x50) : mark == false ? Color.FromArgb(0xc0, 0x33, 0x39) : SystemColors.GrayText;
            checks.Controls.Add(sign);
            checks.Controls.Add(new Label { Text = text, AutoSize = true, MaximumSize = Dpi.Size(498, 0), Margin = Dpi.Pad(0, 2, 0, 2) });
        }

        void Fact(string label, string value)
        {
            facts.Controls.Add(new Label { Text = label, AutoSize = true, ForeColor = SystemColors.GrayText, Margin = Dpi.Pad(0, 2, 6, 2) });
            facts.Controls.Add(new Label { Text = string.IsNullOrEmpty(value) ? "-" : value, AutoSize = true, MaximumSize = Dpi.Size(370, 0), Margin = Dpi.Pad(0, 2, 0, 2) });
        }

        public void Render()
        {
            var info = tray.Info;
            var live = tray.Last.Live;
            var s = tray.State;
            bool ours = tray.IsOurs(live);
            status.Text = TrayContext.Describe(s);
            status.ForeColor = s == BridgeState.Running ? Color.FromArgb(0x1f, 0x8a, 0x50) : s == BridgeState.Error || s == BridgeState.Conflict ? Color.FromArgb(0xc0, 0x33, 0x39) : s == BridgeState.NotResponding ? Color.FromArgb(0xa0, 0x6a, 0x00) : SystemColors.ControlText;
            detail.Text = s == BridgeState.Running
                ? (Json.Num(live, "lastAppRequestAt").HasValue ? "Framely is connected to this Bridge. It waits idle until you import a video link." : "Running and reachable on this computer. Framely connects when you open it (no Framely page has connected since the Bridge started).")
                : s == BridgeState.Starting ? "Starting Framely Bridge…"
                : s == BridgeState.Stopping ? "Stopping Framely Bridge and any import it is running…"
                : s == BridgeState.Restarting ? "Restarting Framely Bridge…"
                : tray.ErrorMessage ?? "Framely Bridge is not running. Framely cannot import video links until it is started.";
            var c = tray.Controls(s);
            start.Text = c.StartText;
            start.Enabled = c.Start;
            stop.Text = s == BridgeState.Stopping ? "Stopping…" : "Stop";
            stop.Enabled = c.Stop;
            restart.Text = s == BridgeState.Restarting ? "Restarting…" : "Restart";
            restart.Enabled = c.Restart;

            // The checklist: each line a measured fact, in the order a problem would be found.
            checks.SuspendLayout();
            while (checks.Controls.Count > 0) checks.Controls[0].Dispose();
            checks.RowStyles.Clear();
            var install = ours ? Json.Obj(live, "install") : null;
            string verified = install != null ? Json.Str(install, "verified") : null;
            Check(info != null, info != null ? "Installed: Framely Bridge " + info.Version + (verified == "True" ? ", every component matches its checksum" : verified == "False" ? " - a component does NOT match its checksum; reinstall" : "") : (tray.ErrorMessage ?? "The installation could not be read"), verified == "False" ? (bool?)false : null);
            bool processUp = s == BridgeState.Running || s == BridgeState.NotResponding || s == BridgeState.Starting;
            Check(processUp, processUp ? "Bridge process running" + (ours ? " (PID " + Json.Str(live, "pid") + ", for " + TrayContext.Uptime(Json.Num(live, "uptimeSec")) + ")" : "") : "Bridge process not running");
            if (s == BridgeState.Conflict) Check(false, "Port " + tray.Port + " is held by another Framely Bridge - see above");
            else Check(ours, ours ? "Answering on " + (info != null ? info.Host : "127.0.0.1") + ":" + tray.Port + " - this computer only" : "Not answering on port " + tray.Port);
            if (ours)
            {
                var tools = Json.Obj(live, "tools");
                foreach (var name in new[] { "ytDlp", "ffmpeg" })
                {
                    var tool = Json.Obj(tools, name);
                    bool ok = tool != null && Json.Str(tool, "available") == "True";
                    Check(ok, (name == "ytDlp" ? "yt-dlp " : "FFmpeg ") + (ok ? (Json.Str(tool, "version") ?? "available") + (Json.Str(tool, "bundled") == "True" ? " (bundled)" : " (from this computer)") : "not found"));
                }
                long? lastApp = Json.Num(live, "lastAppRequestAt");
                Check(lastApp.HasValue ? (bool?)true : null, lastApp.HasValue ? "Framely connected " + TrayContext.LastUsed(lastApp) : "Waiting for Framely: open Framely in your browser to connect", null);
            }
            checks.ResumeLayout();

            facts.SuspendLayout();
            // Rebuilt on every poll while the window is open: the old labels are disposed, not just removed, or their handles would pile up.
            while (facts.Controls.Count > 0) facts.Controls[0].Dispose();
            facts.RowStyles.Clear();
            if (info != null)
            {
                Fact("Version", info.Version + "  (build " + info.Build + ")");
                int port = tray.Port;
                Fact("Listening on", s == BridgeState.Running ? info.Host + ":" + port + (info.ConfiguredPort != port ? "  (configured " + info.ConfiguredPort + ")" : "") + " - this computer only" : "not listening (port " + port + " when running)");
            }
            if (live != null && ours)
            {
                Fact("Process", "PID " + Json.Str(live, "pid") + ", running for " + TrayContext.Uptime(Json.Num(live, "uptimeSec")));
                Fact("Last used by Framely", TrayContext.LastUsed(Json.Num(live, "lastAppRequestAt")));
                long? active = Json.Num(live, "activeImports");
                if (active.HasValue && active.Value > 0) Fact("Imports in progress", active.Value.ToString());
                var installFacts = Json.Obj(live, "install");
                if (installFacts != null) Fact("Installation", Json.Str(installFacts, "verified") == "True" ? "Verified against its build checksums" : Json.Str(installFacts, "packaged") == "True" ? "A component does not match its checksum - reinstall" : "Development build");
            }
            if (info != null)
            {
                Fact("Program folder", TrayContext.Mask(info.InstallDir));
                Fact("Settings and logs", TrayContext.Mask(info.DataDir));
                Fact("Temporary workspace", TrayContext.Mask(info.Workspace));
                Fact("Releases", info.ReleaseRepoUrl);
            }
            facts.ResumeLayout();

            components.BeginUpdate();
            components.Items.Clear();
            var rows = ComponentRows(info, ours ? live : null);
            foreach (var row in rows) components.Items.Add(new ListViewItem(row));
            components.EndUpdate();
        }

        /// From the live Bridge when it runs, otherwise from the install manifest beside it - the same source either way.
        static List<string[]> ComponentRows(BridgeInfo info, Dictionary<string, object> live)
        {
            var rows = new List<string[]>();
            object list = null;
            if (live != null) live.TryGetValue("components", out list);
            if (list == null && info != null)
            {
                try
                {
                    var manifest = Json.Parse(File.ReadAllText(Path.Combine(info.InstallDir, "install-manifest.json")));
                    if (manifest != null) manifest.TryGetValue("components", out list);
                }
                catch { }
            }
            var items = list as System.Collections.ArrayList;
            if (items == null) return rows;
            foreach (var item in items)
            {
                var c = item as Dictionary<string, object>;
                if (c == null) continue;
                string id = Json.Str(c, "id") ?? "";
                string name = id == "bridge" ? "Framely Bridge" : id == "node" ? "Node.js runtime" : id == "yt-dlp" ? "yt-dlp" : id == "ffmpeg" ? "FFmpeg" : id;
                string licence = Json.Str(c, "licence") ?? (id == "bridge" ? "Framely" : "");
                rows.Add(new[] { name, id == "bridge" ? "Framely" : "Third party", Json.Str(c, "version") ?? "", licence });
            }
            return rows;
        }

        void CopyDiagnostics()
        {
            try
            {
                Clipboard.SetText(tray.Diagnostics());
                MessageBox.Show("Diagnostics copied. They contain versions, status and folder locations - no passwords, cookies, keys or tokens.", "Framely Bridge", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch { }
        }
    }

    /// Review Hosting: whether this computer keeps reviews available, each one it keeps, and every way to stop it. It asks
    /// for what it shows and says what was pressed through what it is given, so it can be tried on its own
    /// (tests/ReviewHostingHarness.cs).
    class HostingForm : Form
    {
        public delegate void Teller(string id, string what, string body);
        readonly Func<Dictionary<string, object>> look;
        readonly Teller tell;
        readonly Label status = new Label();
        readonly CheckBox on = new CheckBox();
        readonly FlowLayoutPanel list = new FlowLayoutPanel();
        readonly Label room = new Label();
        string drawn;

        public HostingForm(Func<Dictionary<string, object>> look, Teller tell, Action openFramely)
        {
            this.look = look;
            this.tell = tell;
            Text = "Framely Bridge: Review Hosting";
            Icon = Icon.FromHandle(Icons.Draw(32, null).GetHicon());
            Font = new Font("Segoe UI", 9f);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = Dpi.Size(560, 640);
            BackColor = SystemColors.Window;
            var root = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoScroll = true, Padding = Dpi.Pad(16, 14, 16, 12) };
            Controls.Add(root);
            root.Controls.Add(new Label { Text = "Review Hosting", Font = new Font("Segoe UI Semibold", 13f), AutoSize = true, Margin = Dpi.Pad(0, 0, 0, 2) });
            root.Controls.Add(Words("A backup for when you're away: a review stays available from this computer while no page of yours is open. Only people you let save a copy can have it, and only while this computer is on, awake and online.", 0, 8));
            on.Text = "Host reviews from this computer";
            on.AutoSize = true;
            on.AutoCheck = false;
            on.Click += delegate { tell(null, "hosting", on.Checked ? "{\"on\":false}" : "{\"on\":true}"); };
            root.Controls.Add(on);
            status.AutoSize = true; status.MaximumSize = Dpi.Size(500, 0); status.Margin = Dpi.Pad(0, 6, 0, 6);
            root.Controls.Add(status);
            list.FlowDirection = FlowDirection.TopDown; list.WrapContents = false; list.AutoSize = true; list.Margin = Dpi.Pad(0, 0, 0, 0);
            root.Controls.Add(list);
            room.AutoSize = true; room.ForeColor = SystemColors.GrayText; room.Margin = Dpi.Pad(0, 6, 0, 0);
            root.Controls.Add(room);
            root.Controls.Add(Words("A guest's browser and this computer can see each other's network address, unless the review goes through a relay only. Nothing else on this computer can be reached. To keep a review here, open it in Framely, press People, then Connecting.", 8, 8));
            var row = new FlowLayoutPanel { AutoSize = true, Margin = Dpi.Pad(0, 2, 0, 0) };
            var open = new Button { Text = "Open Framely", AutoSize = true };
            open.Click += delegate { openFramely(); };
            var close = new Button { Text = "Close", AutoSize = true };
            close.Click += delegate { Close(); };
            row.Controls.Add(open);
            row.Controls.Add(close);
            root.Controls.Add(row);
        }

        static Label Words(string text, int above, int below)
        {
            return new Label { Text = text, AutoSize = true, MaximumSize = Dpi.Size(500, 0), ForeColor = SystemColors.GrayText, Margin = Dpi.Pad(0, above, 0, below), UseMnemonic = false };
        }

        public static List<Dictionary<string, object>> Reviews(Dictionary<string, object> hosting)
        {
            var all = new List<Dictionary<string, object>>();
            object raw = null;
            if (hosting != null) hosting.TryGetValue("reviews", out raw);
            var items = raw as System.Collections.ArrayList;
            if (items == null) return all;
            foreach (object one in items)
            {
                var entry = one as Dictionary<string, object>;
                if (Json.Str(entry, "id") != null) all.Add(entry);
            }
            return all;
        }

        public static string Bytes(long? bytes)
        {
            double b = bytes ?? 0;
            var c = System.Globalization.CultureInfo.InvariantCulture;
            return b >= 1e9 ? (b / 1e9).ToString("0.0", c) + " GB" : b >= 1e6 ? (b / 1e6).ToString(b >= 1e7 ? "0" : "0.0", c) + " MB" : Math.Max(1, Math.Round(b / 1000)).ToString(c) + " KB";
        }

        public static string StateWords(Dictionary<string, object> entry)
        {
            long going = Json.Num(entry, "going") ?? 0;
            return going > 0 ? "Going to " + (going == 1 ? "somebody" : going + " people") + " now" : Json.Str(entry, "words") ?? "";
        }

        public static bool AskStop(string title)
        {
            return MessageBox.Show("\"" + title + "\" stops being available from this computer, and the copy Framely Bridge made of it is deleted. The review itself, and your own files, are not changed.", "Stop and delete the copy", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) == DialogResult.OK;
        }

        static string People(Dictionary<string, object> entry)
        {
            object raw = null;
            entry.TryGetValue("people", out raw);
            var items = raw as System.Collections.ArrayList;
            if (items == null || items.Count == 0) return "Nobody may save it now";
            var names = new List<string>();
            foreach (object one in items) names.Add(Convert.ToString(one, System.Globalization.CultureInfo.InvariantCulture));
            return "For " + string.Join(", ", names.ToArray());
        }

        public void Render()
        {
            var hosting = look();
            string print = hosting == null ? "none" : new JavaScriptSerializer().Serialize(new object[] { Json.Str(hosting, "on"), Reviews(hosting), Bytes(Json.Num(hosting, "free")) });
            // Drawn again only when something is different: a press is never lost to a redraw every few seconds.
            if (print == drawn) return;
            drawn = print;
            bool can = hosting != null;
            bool hosts = can && Json.Str(hosting, "on") == "True";
            on.Enabled = can;
            on.Checked = hosts;
            var reviews = Reviews(hosting);
            status.Text = !can ? "Framely Bridge isn't running, so nothing is available from here. Start it from the icon's menu."
                : reviews.Count == 0 ? (hosts ? "On, with no reviews kept here yet." : "Off. It comes on when you keep a review available from Framely, or here.")
                : hosts ? "On. These are kept on this computer:" : "Off. Nothing is sent. These copies stay here until you delete them:";
            list.SuspendLayout();
            while (list.Controls.Count > 0) list.Controls[0].Dispose();
            foreach (var entry in reviews) list.Controls.Add(Row(entry, hosts));
            list.ResumeLayout();
            room.Text = reviews.Count == 0 ? "" : "The copies take " + Bytes(Json.Num(hosting, "used")) + (Json.Num(hosting, "free").HasValue ? ", with " + Bytes(Json.Num(hosting, "free")) + " free." : ".");
        }

        Control Row(Dictionary<string, object> entry, bool hosts)
        {
            string id = Json.Str(entry, "id");
            string title = Json.Str(entry, "title") ?? "A review";
            string state = Json.Str(entry, "state");
            bool again = Json.Str(entry, "again") == "True";
            var box = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, MinimumSize = Dpi.Size(500, 0), Padding = Dpi.Pad(10, 8, 10, 8), Margin = Dpi.Pad(0, 0, 0, 8), BorderStyle = BorderStyle.FixedSingle };
            box.Controls.Add(new Label { Text = title, AutoSize = true, MaximumSize = Dpi.Size(476, 0), Font = new Font("Segoe UI Semibold", 9.5f), UseMnemonic = false });
            box.Controls.Add(new Label { Text = StateWords(entry), AutoSize = true, MaximumSize = Dpi.Size(476, 0), ForeColor = state == "on" ? Color.FromArgb(0x1f, 0x8a, 0x50) : SystemColors.ControlText, UseMnemonic = false });
            DateTime until;
            string day = DateTime.TryParse(Json.Str(entry, "until"), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out until) ? "Until " + until.ToLocalTime().ToString("d MMMM, HH:mm") + ". " : "";
            long sent = Json.Num(entry, "sent") ?? 0;
            box.Controls.Add(new Label { Text = People(entry) + ". " + day + Bytes(Json.Num(entry, "bytes")) + (sent > 0 ? ", sent " + Bytes(sent) + " of at most " + Bytes(Json.Num(entry, "mostSent")) + "." : ", not sent yet."), AutoSize = true, MaximumSize = Dpi.Size(476, 0), ForeColor = SystemColors.GrayText, UseMnemonic = false });
            var go = new CheckBox { Text = "Go on after this computer restarts", Checked = again, AutoCheck = false, AutoSize = true };
            go.Click += delegate { tell(id, "again", again ? "{\"again\":false}" : "{\"again\":true}"); };
            box.Controls.Add(go);
            var row = new FlowLayoutPanel { AutoSize = true, Margin = Dpi.Pad(0, 2, 0, 0) };
            if (hosts && (state == "on" || state == "asking")) row.Controls.Add(Press("Pause", delegate { tell(id, "pause", ""); }));
            if (hosts && state == "paused") row.Controls.Add(Press("Resume", delegate { tell(id, "resume", ""); }));
            row.Controls.Add(Press("Stop and delete the copy…", delegate { if (AskStop(title)) tell(id, "stop", ""); }));
            box.Controls.Add(row);
            return box;
        }

        static Button Press(string text, EventHandler onClick)
        {
            var b = new Button { Text = text, AutoSize = true };
            b.Click += onClick;
            return b;
        }
    }

    /// The uninstall window: what will be removed, then the installer's own uninstaller (unins000.exe,
    /// which removes the files, shortcuts, Startup entry and the Apps list entry), then a check that it
    /// really is gone. It runs from a copy in the temporary folder, so it can remove the folder it came from.
    static class Uninstaller
    {
        public static int Run(string[] args)
        {
            string appDir = Arg(args, "--app") ?? AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            string uninstaller = Path.Combine(appDir, "unins000.exe");
            bool isCopy = Arg(args, "--app") != null;
            if (!isCopy && File.Exists(uninstaller))
            {
                // Relaunch from %TEMP%: a program cannot delete the folder it runs from.
                try
                {
                    string copy = Path.Combine(Path.GetTempPath(), "FramelyBridgeUninstall.exe");
                    File.Copy(Application.ExecutablePath, copy, true);
                    Process.Start(new ProcessStartInfo(copy, "--uninstall --app \"" + appDir + "\"") { UseShellExecute = false });
                    return 0;
                }
                catch (Exception e)
                {
                    MessageBox.Show("The uninstall window could not be opened: " + e.Message, "Framely Bridge", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
            }
            using (var form = new UninstallForm(appDir)) Application.Run(form);
            if (isCopy) ScheduleDelete(Application.ExecutablePath);
            return 0;
        }

        static string Arg(string[] args, string name)
        {
            int i = Array.IndexOf(args, name);
            return i >= 0 && i + 1 < args.Length ? args[i + 1] : null;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern bool MoveFileEx(string existing, string replacement, int flags);

        /// The temporary copy of this window goes at the next restart (it is running now).
        static void ScheduleDelete(string file) { try { MoveFileEx(file, null, 4); } catch { } }
    }

    class UninstallForm : Form
    {
        readonly string appDir;
        readonly Label heading = new Label();
        readonly Label note = new Label();
        readonly FlowLayoutPanel list = new FlowLayoutPanel();
        readonly Button uninstall = new Button(), cancel = new Button();
        readonly FlowLayoutPanel secondary = new FlowLayoutPanel();
        string version = "";
        string appUrl = "";

        public UninstallForm(string appDir)
        {
            this.appDir = appDir;
            Text = "Uninstall Framely Bridge";
            Icon = Icon.FromHandle(Icons.Draw(32, null).GetHicon());
            Font = new Font("Segoe UI", 9f);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = Dpi.Size(500, 470);
            BackColor = SystemColors.Window;
            ReadFacts();

            var root = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, Padding = Dpi.Pad(22, 18, 22, 14) };
            Controls.Add(root);
            var top = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = Dpi.Pad(0, 0, 0, 10) };
            top.Controls.Add(new PictureBox { Image = Icons.Draw(Dpi.S(40), null), Size = Dpi.Size(40, 40), Margin = Dpi.Pad(0, 0, 12, 0) });
            var titles = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.TopDown, WrapContents = false };
            heading.Text = "Uninstall Framely Bridge";
            heading.Font = new Font("Segoe UI Semibold", 13f);
            heading.AutoSize = true;
            titles.Controls.Add(heading);
            titles.Controls.Add(new Label { Text = string.IsNullOrEmpty(version) ? "Installed for your Windows account" : "Version " + version + ", installed for your Windows account", AutoSize = true, ForeColor = SystemColors.GrayText });
            top.Controls.Add(titles);
            root.Controls.Add(top);

            root.Controls.Add(new Label { Text = "What will be removed", Font = new Font("Segoe UI Semibold", 9.5f), AutoSize = true, Margin = Dpi.Pad(0, 4, 0, 4) });
            list.FlowDirection = FlowDirection.TopDown;
            list.WrapContents = false;
            list.AutoSize = true;
            list.Margin = Dpi.Pad(0, 0, 0, 8);
            foreach (var line in RemovalLines()) list.Controls.Add(new Label { Text = "\u2022  " + line, AutoSize = true, MaximumSize = Dpi.Size(450, 0), Margin = Dpi.Pad(4, 1, 0, 1) });
            root.Controls.Add(list);

            note.Text = "Your videos, projects and exports are not touched. Framely keeps working with files from this computer; importing video links needs the Bridge.";
            note.AutoSize = true;
            note.MaximumSize = Dpi.Size(450, 0);
            note.ForeColor = SystemColors.GrayText;
            note.Margin = Dpi.Pad(0, 4, 0, 14);
            root.Controls.Add(note);

            var buttons = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = Dpi.Pad(0, 0, 0, 12) };
            uninstall.Text = "Uninstall";
            uninstall.AutoSize = true;
            uninstall.Padding = Dpi.Pad(10, 2, 10, 2);
            uninstall.Font = new Font("Segoe UI Semibold", 9.5f);
            uninstall.BackColor = Color.FromArgb(0xc0, 0x33, 0x39);
            uninstall.ForeColor = Color.White;
            uninstall.FlatStyle = FlatStyle.Flat;
            uninstall.FlatAppearance.BorderSize = 0;
            uninstall.Click += delegate { Remove(); };
            cancel.Text = "Cancel";
            cancel.AutoSize = true;
            cancel.Padding = Dpi.Pad(10, 2, 10, 2);
            cancel.Click += delegate { Close(); };
            buttons.Controls.Add(uninstall);
            buttons.Controls.Add(cancel);
            root.Controls.Add(buttons);
            AcceptButton = cancel;
            CancelButton = cancel;

            secondary.AutoSize = true;
            secondary.WrapContents = false;
            secondary.Controls.Add(Link("Give feedback", delegate { OpenWeb("/app?open=feedback"); }));
            secondary.Controls.Add(new Label { Text = "\u00B7", AutoSize = true, ForeColor = SystemColors.GrayText, Margin = Dpi.Pad(2, 3, 2, 0) });
            secondary.Controls.Add(Link("Visit Framely", delegate { OpenWeb("/"); }));
            root.Controls.Add(secondary);
        }

        static LinkLabel Link(string text, EventHandler onClick)
        {
            var link = new LinkLabel { Text = text, AutoSize = true, LinkColor = SystemColors.GrayText, ActiveLinkColor = SystemColors.ControlText, LinkBehavior = LinkBehavior.HoverUnderline, Margin = Dpi.Pad(0, 3, 0, 0) };
            link.Click += onClick;
            return link;
        }

        void ReadFacts()
        {
            try
            {
                var manifest = Json.Parse(File.ReadAllText(Path.Combine(appDir, "install-manifest.json")));
                version = Json.Str(manifest, "version") ?? "";
            }
            catch { }
            try
            {
                var psi = new ProcessStartInfo(Path.Combine(appDir, "framely-bridge.exe"), "--paths") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8 };
                using (var p = Process.Start(psi))
                {
                    var d = Json.Parse(p.StandardOutput.ReadToEnd());
                    p.WaitForExit(10000);
                    string url = Json.Str(d, "appUrl") ?? "";
                    // The web app's own address, from the program's description of itself; https only.
                    if (url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) appUrl = url.Substring(0, url.IndexOf('/', 8) > 0 ? url.IndexOf('/', 8) : url.Length);
                }
            }
            catch { }
        }

        List<string> RemovalLines()
        {
            var lines = new List<string> { "Framely Bridge and its notification-area icon" };
            try
            {
                var manifest = Json.Parse(File.ReadAllText(Path.Combine(appDir, "install-manifest.json")));
                object list;
                if (manifest != null && manifest.TryGetValue("components", out list))
                {
                    var parts = new List<string>();
                    foreach (var item in (System.Collections.ArrayList)list)
                    {
                        var c = item as Dictionary<string, object>;
                        string id = Json.Str(c, "id") ?? "";
                        if (id == "bridge") continue;
                        string name = id == "node" ? "Node.js runtime" : id == "yt-dlp" ? "yt-dlp" : id == "ffmpeg" ? "FFmpeg" : id;
                        parts.Add(name + " " + (Json.Str(c, "version") ?? ""));
                    }
                    if (parts.Count > 0) lines.Add("Bundled third-party components: " + string.Join(", ", parts.ToArray()));
                }
            }
            catch { lines.Add("Bundled third-party components (yt-dlp, FFmpeg)"); }
            lines.Add("Settings and logs (" + TrayContext.Mask(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Framely Bridge")) + ")");
            lines.Add("Temporary import files (" + TrayContext.Mask(Path.Combine(Path.GetTempPath(), "framely-bridge")) + ")");
            lines.Add("Start menu and Startup shortcuts, and the entry in Windows' installed apps");
            return lines;
        }

        void OpenWeb(string path)
        {
            if (string.IsNullOrEmpty(appUrl)) return;
            try { Process.Start(new ProcessStartInfo(appUrl + path) { UseShellExecute = true }); } catch { }
        }

        void Remove()
        {
            uninstall.Enabled = false;
            cancel.Enabled = false;
            ControlBox = false;
            heading.Text = "Removing Framely Bridge…";
            note.ForeColor = SystemColors.ControlText;
            note.Text = "Stopping Framely Bridge…";
            ThreadPool.QueueUserWorkItem(delegate
            {
                string failure = null;
                try { failure = Work(); } catch (Exception e) { failure = e.Message; }
                BeginInvoke((MethodInvoker)delegate { Done(failure); });
            });
        }

        void Say(string text) { try { BeginInvoke((MethodInvoker)delegate { note.Text = text; }); } catch { } }

        string Work()
        {
            // 1. The icon quits (and stops the Bridge it started); any Bridge from this folder stops.
            try { using (var quit = EventWaitHandle.OpenExisting(Program.QuitSignal)) quit.Set(); } catch { }
            Thread.Sleep(1500);
            foreach (var name in new[] { "FramelyBridgeTray", "framely-bridge" })
            {
                foreach (var p in Process.GetProcessesByName(name))
                {
                    try
                    {
                        string path = null;
                        try { path = p.MainModule.FileName; } catch { }
                        if (path != null && path.StartsWith(appDir, StringComparison.OrdinalIgnoreCase) && p.Id != Process.GetCurrentProcess().Id)
                        {
                            var kill = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + p.Id + " /T /F") { UseShellExecute = false, CreateNoWindow = true };
                            using (var k = Process.Start(kill)) k.WaitForExit(8000);
                        }
                    }
                    catch { }
                }
            }
            // 2. The installer's own uninstaller: files, shortcuts, Startup entry, the Apps list entry.
            string uninstaller = Path.Combine(appDir, "unins000.exe");
            if (!File.Exists(uninstaller)) return "The uninstaller (unins000.exe) is missing from " + TrayContext.Mask(appDir) + ". Remove Framely Bridge from Windows Settings → Apps instead.";
            Say("Removing files…");
            using (var p = Process.Start(new ProcessStartInfo(uninstaller, "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART") { UseShellExecute = false }))
            {
                p.WaitForExit(180000);
            }
            // Its second phase runs from a temporary copy; wait for the program to be gone.
            var deadline = DateTime.Now.AddSeconds(90);
            while (File.Exists(Path.Combine(appDir, "framely-bridge.exe")) && DateTime.Now < deadline) Thread.Sleep(500);
            // 3. Temporary import files (the uninstaller does not know the Bridge's workspace).
            try { string temp = Path.Combine(Path.GetTempPath(), "framely-bridge"); if (Directory.Exists(temp)) Directory.Delete(temp, true); } catch { }
            if (File.Exists(Path.Combine(appDir, "framely-bridge.exe"))) return "Framely Bridge could not be removed completely (a file may be in use). Restart the computer and uninstall again.";
            return null;
        }

        void Done(string failure)
        {
            ControlBox = true;
            cancel.Enabled = true;
            cancel.Text = "Close";
            AcceptButton = cancel;
            if (failure == null)
            {
                heading.Text = "Framely Bridge has been removed";
                note.Text = "Everything listed above is gone. Framely now shows the Bridge as not installed, and you can install it again any time from Framely.";
                uninstall.Visible = false;
            }
            else
            {
                heading.Text = "Framely Bridge was not fully removed";
                note.ForeColor = Color.FromArgb(0xc0, 0x33, 0x39);
                note.Text = failure;
                uninstall.Enabled = true;
                uninstall.Text = "Try again";
            }
        }
    }
}
