using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace CodeNoteWindows {
    internal static class Program {
        [STAThread]
        private static void Main(string[] args) {
            uint codeProcess;
            if (args.Length != 6 || args[0] != "--assets" || args[2] != "--profile" || args[4] != "--code-process" ||
                !uint.TryParse(args[5], out codeProcess) || codeProcess == 0) return;
            string assets = Path.GetFullPath(args[1]);
            string profile = Path.GetFullPath(args[3]);
            if (!File.Exists(Path.Combine(assets, "note.html"))) return;
            Directory.CreateDirectory(profile);
            var encoding = new UTF8Encoding(false);
            Console.SetIn(new StreamReader(Console.OpenStandardInput(), encoding));
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), encoding) { AutoFlush = true });
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var context = new WindowsFormsSynchronizationContext();
            SynchronizationContext.SetSynchronizationContext(context);
            Application.Run(new FloatHost(assets, profile, context, codeProcess));
        }
    }

    internal sealed class FloatHost : ApplicationContext {
        private readonly string assets;
        private readonly string profile;
        private readonly SynchronizationContext dispatcher;
        private readonly HashSet<uint> codeProcesses;
        private readonly Dictionary<string, NoteWindow> notes = new Dictionary<string, NoteWindow>();
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 48 * 1024 * 1024 };
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 250 };
        private readonly CodeConnector connector = new CodeConnector();
        private NoteWindow current;
        private bool quitting;

        public FloatHost(string assets, string profile, SynchronizationContext dispatcher, uint codeProcess) {
            this.assets = assets;
            this.profile = profile;
            this.dispatcher = dispatcher;
            this.codeProcesses = Native.CodeAncestors(codeProcess);
            timer.Tick += Tick;
            var input = new Thread(ReadInput);
            input.IsBackground = true;
            input.Start();
        }

        private void ReadInput() {
            string line;
            while ((line = Console.ReadLine()) != null) {
                string copy = line;
                dispatcher.Post(delegate(object unused) { Receive(copy); }, null);
            }
            dispatcher.Post(delegate(object unused) { Quit(); }, null);
        }

        private static string GetString(Dictionary<string, object> message, string field) {
            object value;
            return message.TryGetValue(field, out value) ? value as string : null;
        }

        public void Write(object payload) {
            Console.WriteLine(json.Serialize(payload));
            Console.Out.Flush();
        }

        public void Message(string key, object message) {
            Write(new { type = "message", key = key, message = message });
        }

        private async void Receive(string line) {
            if (quitting) return;
            Dictionary<string, object> message;
            try { message = json.Deserialize<Dictionary<string, object>>(line); }
            catch { return; }
            string action = GetString(message, "type");
            string key = GetString(message, "key");
            if (action == "quit") { Quit(); return; }
            Guid id;
            if (!Guid.TryParse(key, out id)) return;

            if (action == "open") {
                await Open(key, GetString(message, "title"), GetString(message, "theme"), GetString(message, "sourceTitle"), GetString(message, "accent"));
                return;
            }
            NoteWindow note;
            if (!notes.TryGetValue(key, out note)) return;
            if (action == "close") {
                notes.Remove(key);
                if (current == note) { current = null; connector.Reset(); }
                note.CloseCommitted();
                if (notes.Count == 0) timer.Stop();
            } else if (action == "anchor") {
                object visible;
                note.AnchorVisible = message.TryGetValue("visible", out visible) && visible is bool && (bool)visible;
                if (current == note) {
                    if (note.AnchorVisible) connector.RequestSearch();
                    else connector.Reset();
                }
            } else if (action == "update") {
                object value;
                if (message.TryGetValue("message", out value)) note.Post(json.Serialize(value));
            }
        }

        private async Task Open(string key, string title, string theme, string sourceTitle, string accent) {
            NoteWindow previous;
            if (notes.TryGetValue(key, out previous)) {
                if (current != previous) connector.Reset();
                current = previous;
                if (previous.Ready) Write(new { type = "ready", key = key });
                return;
            }
            IntPtr target = Native.CodeWindow(Native.Foreground(), codeProcesses);
            if (target == IntPtr.Zero) {
                IntPtr foreground = Native.Foreground();
                foreach (var note in notes.Values) {
                    if (Native.SameWindow(foreground, note.Handle)) { target = note.OwnerCode; break; }
                }
            }
            if (target == IntPtr.Zero) {
                // The command may arrive while its VS Code window has temporarily lost focus.
                // A single existing owner identifies the same window; multiple owners are ambiguous.
                var owners = new HashSet<IntPtr>();
                foreach (var note in notes.Values) if (Native.IsWindow(note.OwnerCode)) owners.Add(note.OwnerCode);
                if (owners.Count == 1) foreach (var owner in owners) target = owner;
            }
            if (target == IntPtr.Zero) target = Native.FindCodeWindow(codeProcesses, sourceTitle);
            var window = new NoteWindow(this, key, title ?? "笔记", theme ?? "dark", accent, target, assets, profile, notes.Count);
            window.LocationChanged += NoteLayoutChanged;
            window.SizeChanged += NoteLayoutChanged;
            notes.Add(key, window);
            timer.Start();
            connector.Reset();
            current = window;
            try {
                await window.LoadApp();
                if (window.IsDisposed) return;
                if (target == IntPtr.Zero || ForegroundGroup(target)) window.Show();
                Write(new { type = "ready", key = key });
            } catch (Exception error) {
                notes.Remove(key);
                if (notes.Count == 0) timer.Stop();
                if (current == window) current = null;
                window.CloseCommitted();
                Write(new { type = "open-error", key = key, error = error.Message });
            }
        }

        public void ActivateNote(NoteWindow selected) {
            if (current == selected) return;
            connector.Reset();
            current = selected;
            Message(selected.Key, new { type = "selected" });
        }

        private void NoteLayoutChanged(object sender, EventArgs e) {
            if (sender == current && current.AnchorVisible) connector.RequestSearch();
            connector.Relayout(notes.Values);
        }

        private bool ForegroundGroup(IntPtr hwnd) {
            IntPtr foreground = Native.Foreground();
            if (Native.SameWindow(foreground, hwnd)) return true;
            foreach (var note in notes.Values) {
                if (note.OwnerCode == hwnd && note.IsHandleCreated && Native.SameWindow(foreground, note.Handle)) return true;
            }
            return false;
        }

        private void Tick(object sender, EventArgs e) {
            if (quitting || notes.Count == 0) return;
            IntPtr foreground = Native.Root(Native.Foreground());
            IntPtr activeCode = Native.CodeWindow(foreground, codeProcesses);
            IntPtr activeGroup = activeCode;
            if (activeGroup == IntPtr.Zero) {
                foreach (var note in notes.Values) {
                    if (!note.IsHandleCreated || !Native.SameWindow(foreground, note.Handle)) continue;
                    activeGroup = note.OwnerCode;
                    break;
                }
            }
            foreach (var note in notes.Values) {
                if (note.OwnerCode != IntPtr.Zero && !Native.IsWindow(note.OwnerCode)) note.Detach();
                if (note.OwnerCode == IntPtr.Zero && activeCode != IntPtr.Zero) note.Attach(activeCode);
                bool attached = note.OwnerCode != IntPtr.Zero;
                bool display = note.Ready && (!attached || (activeGroup == note.OwnerCode && !Native.IsIconic(note.OwnerCode)));
                if (display && attached) note.Follow(Native.Bounds(note.OwnerCode));
                if (display && !note.Visible) note.Show();
                else if (!display && note.Visible) note.Hide();
            }
            connector.Tick(current, notes.Values);
        }

        private void Quit() {
            if (quitting) return;
            quitting = true;
            timer.Stop();
            connector.Dispose();
            foreach (var note in notes.Values) note.CloseCommitted();
            notes.Clear();
            ExitThread();
        }
    }

    internal sealed class NoteWindow : Form {
        private readonly FloatHost host;
        private readonly string assets;
        private readonly string theme;
        private readonly string profile;
        private readonly WebView2 view = new WebView2();
        private Rectangle editorBounds;
        private bool closing;
        private bool askedToClose;
        public readonly string Key;
        public IntPtr OwnerCode { get; private set; }
        public readonly Color Accent;
        public bool AnchorVisible;
        public bool Ready;

        public NoteWindow(FloatHost host, string key, string title, string theme, string accent, IntPtr owner, string assets, string profile, int index) {
            this.host = host;
            this.assets = assets;
            this.profile = profile;
            this.theme = theme == "light" ? "light" : "dark";
            Key = key;
            OwnerCode = owner;
            Accent = Native.NoteAccent(accent);
            editorBounds = Native.Bounds(owner);
            Text = "CodeNote · " + title;
            TopMost = owner != IntPtr.Zero;
            ShowInTaskbar = owner == IntPtr.Zero;
            FormBorderStyle = FormBorderStyle.SizableToolWindow;
            MinimizeBox = false;
            MaximizeBox = false;
            StartPosition = FormStartPosition.Manual;
            MinimumSize = new Size(290, 200);
            Size = new Size(510, 460);
            BackColor = Accent;
            Padding = new Padding(2);
            view.DefaultBackgroundColor = this.theme == "light" ? Color.White : Color.FromArgb(32, 33, 35);
            var work = (owner == IntPtr.Zero ? Screen.FromPoint(Cursor.Position) : Screen.FromHandle(owner)).WorkingArea;
            if (editorBounds.IsEmpty) editorBounds = work;
            var x = Math.Max(work.Left, Math.Min(work.Right - Width, editorBounds.Right - Width - 28 - index * 24));
            var y = Math.Max(work.Top, Math.Min(work.Bottom - Height, editorBounds.Top + 72 + index * 38));
            Location = new Point(x, y);
            view.Dock = DockStyle.Fill;
            Controls.Add(view);
            Activated += delegate { host.ActivateNote(this); };
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override void OnHandleCreated(EventArgs e) {
            base.OnHandleCreated(e);
            Native.StyleWindow(Handle, theme == "dark", Accent);
        }

        public async Task LoadApp() {
            var viewHandle = view.Handle;
            if (viewHandle == IntPtr.Zero) throw new InvalidOperationException("浮窗窗口无法初始化。");
            var environment = await CoreWebView2Environment.CreateAsync(null, profile);
            await view.EnsureCoreWebView2Async(environment);
            if (IsDisposed) return;
            var core = view.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultScriptDialogsEnabled = false;
            core.SetVirtualHostNameToFolderMapping("codenote.local", assets, CoreWebView2HostResourceAccessKind.DenyCors);
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e) {
                if (e.Uri != "https://codenote.local/note.html") e.Cancel = true;
            };
            core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; };
            var loaded = new TaskCompletionSource<bool>();
            core.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e) {
                if (e.Source != "https://codenote.local/note.html") return;
                var decoder = new JavaScriptSerializer { MaxJsonLength = 48 * 1024 * 1024 };
                Dictionary<string, object> message;
                try { message = decoder.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson); }
                catch { return; }
                object type;
                if (!message.TryGetValue("type", out type)) return;
                if (type as string == "ready") loaded.TrySetResult(true);
                else if (type as string == "selected") host.ActivateNote(this);
                else host.Message(Key, message);
            };
            core.Navigate("https://codenote.local/note.html");
            if (await Task.WhenAny(loaded.Task, Task.Delay(7000)) != loaded.Task) throw new TimeoutException("浮窗未能载入。");
            Ready = true;
            core.PostWebMessageAsJson("{\"type\":\"theme\",\"theme\":\"" + theme + "\"}");
        }

        public void Post(string message) {
            if (Ready && !IsDisposed && view.CoreWebView2 != null) view.CoreWebView2.PostWebMessageAsJson(message);
        }

        public void Attach(IntPtr owner) {
            OwnerCode = owner;
            editorBounds = Native.Bounds(owner);
            TopMost = true;
        }

        public void Detach() {
            OwnerCode = IntPtr.Zero;
            editorBounds = Rectangle.Empty;
            TopMost = false;
        }

        public void Follow(Rectangle bounds) {
            if (bounds.IsEmpty) return;
            if (!editorBounds.IsEmpty && editorBounds.Location != bounds.Location) {
                Location = new Point(Left + bounds.Left - editorBounds.Left, Top + bounds.Top - editorBounds.Top);
            }
            editorBounds = bounds;
        }

        protected override void OnFormClosing(FormClosingEventArgs e) {
            if (!closing) {
                e.Cancel = true;
                if (!askedToClose) {
                    askedToClose = true;
                    host.Message(Key, new { type = "request-close" });
                    var wait = new System.Windows.Forms.Timer { Interval = 750 };
                    wait.Tick += delegate { askedToClose = false; wait.Stop(); wait.Dispose(); };
                    wait.Start();
                }
            }
            base.OnFormClosing(e);
        }

        public void CloseCommitted() {
            closing = true;
            Close();
        }
    }

    internal static class Native {
        [StructLayout(LayoutKind.Sequential)]
        private struct RectNative { public int left, top, right, bottom; }
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint id);
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RectNative rect);
        [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hwnd, out RectNative rect);
        [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hwnd, ref Point origin);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int limit);
        private delegate bool EnumWindowProc(IntPtr hwnd, IntPtr parameter);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr parameter);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry {
            public uint size, usage, process;
            public UIntPtr heap;
            public uint module, threads, parent;
            public int basePriority;
            public uint flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string executable;
        }
        [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint process);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

        public static HashSet<uint> CodeAncestors(uint hostProcess) {
            var matches = new HashSet<uint>();
            var entries = new Dictionary<uint, ProcessEntry>();
            IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
            if (snapshot == new IntPtr(-1)) { matches.Add(hostProcess); return matches; }
            try {
                var item = new ProcessEntry { size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
                if (Process32FirstW(snapshot, ref item)) {
                    do { entries[item.process] = item; } while (Process32NextW(snapshot, ref item));
                }
            } finally { CloseHandle(snapshot); }
            uint at = hostProcess;
            for (int depth = 0; depth < 8 && at != 0; depth++) {
                ProcessEntry item;
                if (!entries.TryGetValue(at, out item)) break;
                bool code = string.Equals(item.executable, "Code.exe", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(item.executable, "Code - Insiders.exe", StringComparison.OrdinalIgnoreCase);
                if (code) matches.Add(at);
                else if (matches.Count > 0) break;
                if (item.parent == at) break;
                at = item.parent;
            }
            return matches;
        }

        public static IntPtr Foreground() { return GetForegroundWindow(); }

        public static IntPtr Root(IntPtr hwnd) {
            if (hwnd == IntPtr.Zero) return hwnd;
            IntPtr root = GetAncestor(hwnd, 2);
            return root == IntPtr.Zero ? hwnd : root;
        }

        public static bool SameWindow(IntPtr a, IntPtr b) { return a != IntPtr.Zero && b != IntPtr.Zero && Root(a) == Root(b); }

        public static IntPtr CodeWindow(IntPtr hwnd, HashSet<uint> expectedProcesses) {
            hwnd = Root(hwnd);
            if (hwnd == IntPtr.Zero) return hwnd;
            uint id;
            GetWindowThreadProcessId(hwnd, out id);
            if (!expectedProcesses.Contains(id)) return IntPtr.Zero;
            try {
                using (var process = Process.GetProcessById((int)id)) {
                    if (string.Equals(process.ProcessName, "Code", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(process.ProcessName, "Code - Insiders", StringComparison.OrdinalIgnoreCase)) return hwnd;
                }
            } catch { }
            return IntPtr.Zero;
        }

        public static IntPtr FindCodeWindow(HashSet<uint> processIds, string sourceTitle) {
            var all = new List<IntPtr>();
            var named = new List<IntPtr>();
            EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
                if (!IsWindowVisible(hwnd) || CodeWindow(hwnd, processIds) != hwnd) return true;
                var name = new StringBuilder(512);
                if (GetWindowText(hwnd, name, name.Capacity) <= 0 || Bounds(hwnd).Width < 280) return true;
                all.Add(hwnd);
                if (!string.IsNullOrEmpty(sourceTitle) && name.ToString().IndexOf(sourceTitle, StringComparison.OrdinalIgnoreCase) >= 0) named.Add(hwnd);
                return true;
            }, IntPtr.Zero);
            if (named.Count == 1) return named[0];
            return all.Count == 1 ? all[0] : IntPtr.Zero;
        }

        public static Rectangle Bounds(IntPtr hwnd) {
            RectNative rect;
            return GetWindowRect(hwnd, out rect) ? Rectangle.FromLTRB(rect.left, rect.top, rect.right, rect.bottom) : Rectangle.Empty;
        }

        public static Rectangle ClientBounds(IntPtr hwnd) {
            RectNative rect;
            var origin = Point.Empty;
            if (!GetClientRect(hwnd, out rect) || !ClientToScreen(hwnd, ref origin)) return Rectangle.Empty;
            return new Rectangle(origin.X, origin.Y, rect.right, rect.bottom);
        }

        public static Rectangle FrameBounds(IntPtr hwnd) {
            RectNative frame;
            return DwmGetWindowAttribute(hwnd, 9, out frame, Marshal.SizeOf(typeof(RectNative))) == 0
                ? Rectangle.FromLTRB(frame.left, frame.top, frame.right, frame.bottom) : Bounds(hwnd);
        }

        public static bool PlaceOverlay(IntPtr hwnd, Rectangle bounds) {
            const uint noActivate = 0x10, show = 0x40, noOwnerZOrder = 0x0200;
            return SetWindowPos(hwnd, new IntPtr(-1), bounds.X, bounds.Y, bounds.Width, bounds.Height, noActivate | show | noOwnerZOrder);
        }

        public static void HideOverlay(IntPtr hwnd) { ShowWindow(hwnd, 0); }

        public static Color NoteAccent(string value) {
            int rgb;
            if (value != null && value.Length == 7 && value[0] == '#' &&
                int.TryParse(value.Substring(1), System.Globalization.NumberStyles.AllowHexSpecifier, null, out rgb)) {
                return Color.FromArgb(unchecked((int)0xff000000) | rgb);
            }
            return Color.FromArgb(53, 166, 207);
        }

        [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RectNative value, int size);

        public static void StyleWindow(IntPtr hwnd, bool dark, Color color) {
            var enabled = dark ? 1 : 0;
            DwmSetWindowAttribute(hwnd, 20, ref enabled, sizeof(int));
            int border = ColorTranslator.ToWin32(color);
            DwmSetWindowAttribute(hwnd, 34, ref border, sizeof(int));
        }
    }
}
