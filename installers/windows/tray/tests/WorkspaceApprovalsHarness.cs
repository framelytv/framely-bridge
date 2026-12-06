// A command-line harness around the tray's WorkspaceApprovals (FramelyBridgeTray.cs), compiled together with it by
// tests/bridgeWorkspaces.test.ts (csc /main:WorkspaceApprovalsHarness) so the tray's own revocation code is what the
// test runs - not a copy of it. Never shipped: the release build compiles FramelyBridgeTray.cs alone.
//
//   harness.exe list <workspaces.json>          the approved ids, one per line
//   harness.exe revoke <workspaces.json> <id>   removes one; exit 0 when written

using System;
using Framely.Bridge.Tray;

static class WorkspaceApprovalsHarness
{
    static int Main(string[] args)
    {
        if (args.Length >= 2 && args[0] == "list")
        {
            foreach (var entry in WorkspaceApprovals.Read(args[1])) Console.WriteLine(Json.Str(entry, "id"));
            return 0;
        }
        if (args.Length >= 3 && args[0] == "revoke") return WorkspaceApprovals.Revoke(args[1], args[2]) ? 0 : 1;
        Console.Error.WriteLine("usage: list <file> | revoke <file> <id>");
        return 2;
    }
}
