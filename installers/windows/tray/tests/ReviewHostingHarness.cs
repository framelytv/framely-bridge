// Draws the tray's Review Hosting window (FramelyBridgeTray.cs HostingForm) from what a Bridge would say of it, off the
// screen, and presses what it is told to: tests/bridgeReviews.test.ts compiles it with the tray's own code. Never shipped.
//
//   harness.exe <hosting.json> <picture.png> [text of a button or box to press]...    prints the words shown, then each press

using System;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;
using Framely.Bridge.Tray;

static class ReviewHostingHarness
{
    [STAThread]
    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        var hosting = Json.Parse(File.ReadAllText(args[0], Encoding.UTF8));
        using (var form = new HostingForm(delegate { return hosting; }, delegate(string id, string what, string body) { Console.WriteLine("press " + (id ?? "-") + " " + what + " " + body); }, delegate { Console.WriteLine("open"); }))
        {
            form.StartPosition = FormStartPosition.Manual;
            form.Location = new Point(-4000, -4000);
            form.ShowInTaskbar = false;
            form.Render();
            form.Show();
            Application.DoEvents();
            using (var picture = new Bitmap(form.Width, form.Height)) { form.DrawToBitmap(picture, new Rectangle(Point.Empty, form.Size)); picture.Save(args[1]); }
            Say(form);
            for (int at = 2; at < args.Length; at++) Press(form, args[at]);
        }
        return 0;
    }

    static void Say(Control one)
    {
        if (one.Text.Length > 0 && !(one is Form)) Console.WriteLine((one is CheckBox ? (((CheckBox)one).Checked ? "[x] " : "[ ] ") : one is Button ? "(button) " : "") + one.Text);
        foreach (Control child in one.Controls) Say(child);
    }

    static bool Press(Control one, string text)
    {
        if (one.Text == text && one is Button) { ((Button)one).PerformClick(); return true; }
        if (one.Text == text && one is CheckBox) { typeof(CheckBox).GetMethod("OnClick", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic).Invoke(one, new object[] { EventArgs.Empty }); return true; }
        foreach (Control child in one.Controls) if (Press(child, text)) return true;
        return false;
    }
}
