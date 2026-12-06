// Framely Bridge - stamps framely-bridge.exe with its own name, version and icon.
//
// framely-bridge.exe is a Node.js single-executable application: a copy of
// node.exe with the Bridge injected. Without this step Windows shows Node's
// resources for it - "Node.js JavaScript Runtime", Node's version, Node's
// icon - in Explorer's Properties, Task Manager and SmartScreen prompts.
// This replaces the version resource and the icon with the Bridge's. It runs
// on the plain copy of node.exe, before the Bridge is injected.
//
// Compiled by scripts/bridge/build.mjs with Windows' own csc.exe, like the
// tray; it uses only the Windows resource API (kernel32), nothing installed.
//
//   StampResources.exe <exe> <icon.ico> <version a.b.c> <Key=Value>...
//
// Every Key=Value becomes a string in the version resource (CompanyName,
// FileDescription, ProductName, ...). FileVersion and ProductVersion come
// from <version>. Existing version and icon resources, in every language,
// are removed first, so Node's never show through.

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace Framely.Bridge.Stamp
{
    static class Program
    {
        const int RT_ICON = 3;
        const int RT_GROUP_ICON = 14;
        const int RT_VERSION = 16;
        const ushort LANG_EN_US = 0x0409;
        const ushort CODEPAGE_UNICODE = 0x04B0;
        const uint LOAD_LIBRARY_AS_DATAFILE = 0x2;

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr BeginUpdateResource(string fileName, bool deleteExisting);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool UpdateResource(IntPtr update, IntPtr type, IntPtr name, ushort language, byte[] data, uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool EndUpdateResource(IntPtr update, bool discard);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr LoadLibraryEx(string fileName, IntPtr reserved, uint flags);

        [DllImport("kernel32.dll")]
        static extern bool FreeLibrary(IntPtr module);

        delegate bool EnumNamesProc(IntPtr module, IntPtr type, IntPtr name, IntPtr param);
        delegate bool EnumLangsProc(IntPtr module, IntPtr type, IntPtr name, ushort language, IntPtr param);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool EnumResourceNames(IntPtr module, IntPtr type, EnumNamesProc callback, IntPtr param);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool EnumResourceLanguages(IntPtr module, IntPtr type, IntPtr name, EnumLangsProc callback, IntPtr param);

        static int Main(string[] args)
        {
            if (args.Length < 3)
            {
                Console.Error.WriteLine("usage: StampResources <exe> <icon.ico> <version a.b.c> <Key=Value>...");
                return 2;
            }
            try
            {
                string exe = Path.GetFullPath(args[0]);
                byte[] ico = File.ReadAllBytes(args[1]);
                int[] version = ParseVersion(args[2]);
                var strings = new List<KeyValuePair<string, string>>();
                for (int i = 3; i < args.Length; i++)
                {
                    int eq = args[i].IndexOf('=');
                    if (eq <= 0) throw new ArgumentException("not Key=Value: " + args[i]);
                    strings.Add(new KeyValuePair<string, string>(args[i].Substring(0, eq), args[i].Substring(eq + 1)));
                }
                Stamp(exe, ico, version, strings);
                Console.WriteLine("stamped " + exe + " " + args[2]);
                return 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine("StampResources: " + error.Message);
                return 1;
            }
        }

        static int[] ParseVersion(string text)
        {
            string[] parts = text.Split('.');
            if (parts.Length != 3) throw new ArgumentException("version must be a.b.c: " + text);
            var numbers = new int[4];
            for (int i = 0; i < 3; i++)
            {
                if (!int.TryParse(parts[i], out numbers[i]) || numbers[i] < 0 || numbers[i] > 65535) throw new ArgumentException("version must be a.b.c: " + text);
            }
            return numbers;
        }

        struct Existing
        {
            public int Type;
            public IntPtr Name; // an integer id, or a pointer to a copied name string
            public ushort Language;
        }

        /// The version and icon resources already in the file, in every language (read before the update starts).
        static List<Existing> ListExisting(string exe, List<IntPtr> names)
        {
            var found = new List<Existing>();
            IntPtr module = LoadLibraryEx(exe, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE);
            if (module == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "could not read " + exe);
            try
            {
                foreach (int type in new[] { RT_VERSION, RT_GROUP_ICON, RT_ICON })
                {
                    int currentType = type;
                    EnumResourceNames(module, (IntPtr)currentType, (m, t, name, p) =>
                    {
                        IntPtr kept = name;
                        if (((long)name >> 16) != 0)
                        {
                            // A named resource: the pointer is only valid during the callback.
                            kept = Marshal.StringToHGlobalUni(Marshal.PtrToStringUni(name));
                            names.Add(kept);
                        }
                        EnumResourceLanguages(m, t, name, (m2, t2, n2, language, p2) =>
                        {
                            found.Add(new Existing { Type = currentType, Name = kept, Language = language });
                            return true;
                        }, IntPtr.Zero);
                        return true;
                    }, IntPtr.Zero);
                }
            }
            finally
            {
                FreeLibrary(module);
            }
            return found;
        }

        static void Stamp(string exe, byte[] ico, int[] version, List<KeyValuePair<string, string>> strings)
        {
            var names = new List<IntPtr>();
            try
            {
                List<Existing> existing = ListExisting(exe, names);
                IntPtr update = BeginUpdateResource(exe, false);
                if (update == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "could not open " + exe + " for update");
                bool done = false;
                try
                {
                    foreach (Existing item in existing)
                    {
                        if (!UpdateResource(update, (IntPtr)item.Type, item.Name, item.Language, null, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "could not remove a resource");
                    }
                    Put(update, RT_VERSION, 1, VersionResource(version, strings));
                    AddIcon(update, ico);
                    if (!EndUpdateResource(update, false)) throw new Win32Exception(Marshal.GetLastWin32Error(), "could not write " + exe);
                    done = true;
                }
                finally
                {
                    if (!done) EndUpdateResource(update, true);
                }
            }
            finally
            {
                foreach (IntPtr name in names) Marshal.FreeHGlobal(name);
            }
        }

        static void Put(IntPtr update, int type, int id, byte[] data)
        {
            if (!UpdateResource(update, (IntPtr)type, (IntPtr)id, LANG_EN_US, data, (uint)data.Length)) throw new Win32Exception(Marshal.GetLastWin32Error(), "could not add a resource");
        }

        /// An .ico file becomes one RT_ICON per image and an RT_GROUP_ICON (id 1) that lists them.
        static void AddIcon(IntPtr update, byte[] ico)
        {
            if (ico.Length < 6 || BitConverter.ToUInt16(ico, 0) != 0 || BitConverter.ToUInt16(ico, 2) != 1) throw new ArgumentException("not an .ico file");
            int count = BitConverter.ToUInt16(ico, 4);
            var group = new MemoryStream();
            var writer = new BinaryWriter(group);
            writer.Write((ushort)0);
            writer.Write((ushort)1);
            writer.Write((ushort)count);
            for (int i = 0; i < count; i++)
            {
                int entry = 6 + i * 16;
                int size = BitConverter.ToInt32(ico, entry + 8);
                int offset = BitConverter.ToInt32(ico, entry + 12);
                if (offset < 0 || size <= 0 || offset + size > ico.Length) throw new ArgumentException("a damaged .ico file");
                var image = new byte[size];
                Buffer.BlockCopy(ico, offset, image, 0, size);
                Put(update, RT_ICON, i + 1, image);
                writer.Write(ico, entry, 12); // width, height, colours, reserved, planes, bit count, bytes
                writer.Write((ushort)(i + 1));
            }
            writer.Flush();
            Put(update, RT_GROUP_ICON, 1, group.ToArray());
        }

        // ---- VS_VERSIONINFO (https://learn.microsoft.com/windows/win32/menurc/vs-versioninfo) ----

        static byte[] VersionResource(int[] v, List<KeyValuePair<string, string>> strings)
        {
            string dotted = v[0] + "." + v[1] + "." + v[2] + "." + v[3];
            var all = new List<KeyValuePair<string, string>>(strings);
            all.Add(new KeyValuePair<string, string>("FileVersion", dotted));
            all.Add(new KeyValuePair<string, string>("ProductVersion", v[0] + "." + v[1] + "." + v[2]));

            var fixedInfo = new MemoryStream();
            var w = new BinaryWriter(fixedInfo);
            uint ms = (uint)((v[0] << 16) | v[1]);
            uint ls = (uint)((v[2] << 16) | v[3]);
            w.Write(0xFEEF04BDu); // signature
            w.Write(0x00010000u); // structure version
            w.Write(ms); w.Write(ls); // file version
            w.Write(ms); w.Write(ls); // product version
            w.Write(0x3Fu); // flags mask
            w.Write(0u); // flags
            w.Write(0x00040004u); // VOS_NT_WINDOWS32
            w.Write(1u); // VFT_APP
            w.Write(0u); // subtype
            w.Write(0u); w.Write(0u); // date
            w.Flush();

            var table = new List<byte[]>();
            foreach (var pair in all) table.Add(Block(pair.Key, Text(pair.Value), (ushort)(pair.Value.Length + 1), 1));
            string tableKey = LANG_EN_US.ToString("X4") + CODEPAGE_UNICODE.ToString("X4");
            byte[] stringFileInfo = Block("StringFileInfo", new byte[0], 0, 1, Block(tableKey, new byte[0], 0, 1, table.ToArray()));
            byte[] translation = new byte[4];
            BitConverter.GetBytes(LANG_EN_US).CopyTo(translation, 0);
            BitConverter.GetBytes(CODEPAGE_UNICODE).CopyTo(translation, 2);
            byte[] varFileInfo = Block("VarFileInfo", new byte[0], 0, 1, Block("Translation", translation, 4, 0));
            byte[] fixedBytes = fixedInfo.ToArray();
            return Block("VS_VERSION_INFO", fixedBytes, (ushort)fixedBytes.Length, 0, stringFileInfo, varFileInfo);
        }

        static byte[] Text(string value)
        {
            return Encoding.Unicode.GetBytes(value + "\0");
        }

        /// One version-resource block: length, value length, type, key, padding, value, then each child on a 32-bit boundary.
        static byte[] Block(string key, byte[] value, ushort valueLength, ushort type, params byte[][] children)
        {
            var stream = new MemoryStream();
            var w = new BinaryWriter(stream);
            w.Write((ushort)0);
            w.Write(valueLength);
            w.Write(type);
            w.Write(Text(key));
            Align(w);
            w.Write(value);
            foreach (byte[] child in children)
            {
                Align(w);
                w.Write(child);
            }
            w.Flush();
            byte[] bytes = stream.ToArray();
            BitConverter.GetBytes((ushort)bytes.Length).CopyTo(bytes, 0);
            return bytes;
        }

        static void Align(BinaryWriter w)
        {
            while (w.BaseStream.Position % 4 != 0) w.Write((byte)0);
        }
    }
}
