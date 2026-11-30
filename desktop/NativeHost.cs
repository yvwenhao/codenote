using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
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
        private readonly System.Windows.Forms.Timer prepareTimeout = new System.Windows.Forms.Timer { Interval = 20000 };
        private readonly CodeConnector connector = new CodeConnector();
        private Task<CoreWebView2Environment> environment;
        private NoteWindow prepared;
        private NoteWindow current;
        private bool quitting;

        public FloatHost(string assets, string profile, SynchronizationContext dispatcher, uint codeProcess) {
            this.assets = assets;
            this.profile = profile;
            this.dispatcher = dispatcher;
            this.codeProcesses = Native.CodeAncestors(codeProcess);
            timer.Tick += Tick;
            prepareTimeout.Tick += delegate { ReleasePrepared(); };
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
            if (action == "prepare") { await Prepare(); return; }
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
                if (current == note) current = null;
                connector.Relayout(notes.Values);
                note.CloseCommitted();
                if (notes.Count == 0) timer.Stop();
            } else if (action == "anchor") {
                object visible;
                note.AnchorVisible = message.TryGetValue("visible", out visible) && visible is bool && (bool)visible;
                object windowVisible;
                if (message.TryGetValue("windowVisible", out windowVisible) && windowVisible is bool)
                    Native.SetViewportVisibility(note.Handle, note.OwnerCode, (bool)windowVisible);
                if (note.AnchorVisible) connector.RequestSearch();
                else connector.Relayout(notes.Values);
            } else if (action == "update") {
                object value;
                if (message.TryGetValue("message", out value)) note.Post(json.Serialize(value));
            }
        }

        private Task<CoreWebView2Environment> EnvironmentForNotes() {
            if (environment == null || environment.IsFaulted || environment.IsCanceled) {
                environment = CoreWebView2Environment.CreateAsync(null, profile);
            }
            return environment;
        }

        private async Task Prepare() {
            if (prepared != null || notes.Count > 0) return;
            var window = new NoteWindow(this, assets, false);
            prepared = window;
            prepareTimeout.Start();
            try { await window.LoadApp(EnvironmentForNotes()); }
            catch { if (prepared == window) ReleasePrepared(); }
        }

        private void ReleasePrepared() {
            prepareTimeout.Stop();
            var window = prepared;
            prepared = null;
            if (window != null) window.CloseCommitted();
        }

        internal static void ShowNote(NoteWindow window) {
            if (!window.Visible) window.Show();
            if (window.OwnerCode != IntPtr.Zero) Native.SetEditorOwner(window.Handle, window.OwnerCode);
            Native.ShowAndRaise(window.Handle);
        }

        private async Task Open(string key, string title, string theme, string sourceTitle, string accent) {
            NoteWindow previous;
            if (notes.TryGetValue(key, out previous)) {
                current = previous;
                ShowNote(previous);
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
            NoteWindow window;
            if (prepared != null && target != IntPtr.Zero) {
                prepareTimeout.Stop();
                window = prepared;
                prepared = null;
            } else {
                ReleasePrepared();
                window = new NoteWindow(this, assets, target == IntPtr.Zero);
            }
            window.Assign(key, title ?? "笔记", theme, accent, target, notes.Count);
            window.LocationChanged += NoteLayoutChanged;
            window.SizeChanged += NoteLayoutChanged;
            notes.Add(key, window);
            timer.Start();
            current = window;
            try {
                ShowNote(window);
                await window.LoadApp(EnvironmentForNotes());
                if (window.IsDisposed) return;
                Write(new { type = "ready", key = key });
            } catch (Exception error) {
                if (!notes.Remove(key)) return;
                if (notes.Count == 0) timer.Stop();
                if (current == window) current = null;
                connector.Relayout(notes.Values);
                window.CloseCommitted();
                Write(new { type = "open-error", key = key, error = error.Message });
            }
        }

        public void ActivateNote(NoteWindow selected) {
            if (current == selected) return;
            current = selected;
            Message(selected.Key, new { type = "selected" });
        }

        private void NoteLayoutChanged(object sender, EventArgs e) {
            connector.RequestSearch();
            connector.Relayout(notes.Values);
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
            if (activeGroup != IntPtr.Zero && Native.IsIconic(activeGroup)) activeGroup = IntPtr.Zero;
            foreach (var note in notes.Values) {
                if (note.OwnerCode != IntPtr.Zero && !Native.IsWindow(note.OwnerCode)) note.Detach();
                if (note.OwnerCode == IntPtr.Zero && activeCode != IntPtr.Zero) note.Attach(activeCode);
                if (activeGroup != IntPtr.Zero && note.OwnerCode == activeGroup) note.Follow(Native.Bounds(activeGroup));
            }
            connector.Tick(activeGroup, notes.Values);
        }

        private void Quit() {
            if (quitting) return;
            quitting = true;
            timer.Stop();
            ReleasePrepared();
            prepareTimeout.Dispose();
            connector.Dispose();
            foreach (var note in notes.Values) note.CloseCommitted();
            notes.Clear();
            ExitThread();
        }
    }

    internal sealed class NoteWindow : Form {
        private readonly FloatHost host;
        private readonly string assets;
        private readonly Label loading = new Label {
            Dock = DockStyle.Fill, Text = "正在载入笔记…", TextAlign = ContentAlignment.MiddleCenter,
            Font = new Font("Microsoft YaHei UI", 9.5f)
        };
        private WebView2 view;
        private string theme = "dark";
        private string caption = "CodeNote";
        private Font captionFont;
        private int dpi = 96;
        private bool active;
        private Task app;
        private Rectangle editorBounds;
        private bool closing;
        private bool askedToClose;
        public string Key { get; private set; }
        public IntPtr OwnerCode { get; private set; }
        public Color Accent { get; private set; }
        public bool IsDisplayed { get { return IsHandleCreated && Native.IsWindowVisible(Handle); } }
        public bool AnchorVisible;
        public bool Ready;

        public NoteWindow(FloatHost host, string assets, bool showInTaskbar) {
            this.host = host;
            this.assets = assets;
            Text = "CodeNote";
            ShowInTaskbar = showInTaskbar;
            FormBorderStyle = FormBorderStyle.SizableToolWindow;
            ControlBox = false;
            MinimizeBox = false;
            MaximizeBox = false;
            StartPosition = FormStartPosition.Manual;
            MinimumSize = new Size(290, 200);
            Size = new Size(510, 460);
            DoubleBuffered = true;
            ResizeRedraw = true;
            Controls.Add(loading);
            Accent = Native.NoteAccent(null);
            ApplyMetrics();
            ApplyColors();
            Activated += delegate { if (Key != null) host.ActivateNote(this); };
            loading.DoubleClick += delegate { RequestClose(); };
            DoubleClick += delegate { RequestClose(); };
        }

        public void Assign(string key, string title, string theme, string accent, IntPtr owner, int index) {
            this.theme = theme == "light" ? "light" : "dark";
            Key = key;
            OwnerCode = owner;
            Accent = Native.NoteAccent(accent);
            editorBounds = Native.Bounds(owner);
            SetCaption(title);
            ApplyColors();
            if (IsHandleCreated) Native.StyleWindow(Handle, this.theme == "dark", Accent);
            SendTheme();
            var work = (owner == IntPtr.Zero ? Screen.FromPoint(Cursor.Position) : Screen.FromHandle(owner)).WorkingArea;
            if (editorBounds.IsEmpty) editorBounds = work;
            var x = Math.Max(work.Left, Math.Min(work.Right - Width, editorBounds.Right - Width - 28 - index * 24));
            var y = Math.Max(work.Top, Math.Min(work.Bottom - Height, editorBounds.Top + 72 + index * 38));
            Location = new Point(x, y);
        }

        // The window keeps its sizable tool-window styles; NoteWindow draws the title bar and border itself.
        private int Scaled(int value) { return (int)Math.Round(value * dpi / 96.0); }
        private int TitleHeight { get { return Scaled(30); } }
        private int ResizeBand { get { return Scaled(5); } }
        private Color Surface { get { return theme == "light" ? Color.White : Color.FromArgb(28, 29, 32); } }
        private Color TitleText { get { return theme == "light" ? Color.FromArgb(17, 21, 26) : Color.FromArgb(236, 238, 241); } }
        private Color MutedText { get { return theme == "light" ? Color.FromArgb(89, 97, 107) : Color.FromArgb(156, 163, 172); } }
        private Color TitleBar {
            get { return Native.Blend(Accent, Surface, theme == "light" ? (active ? 0.16 : 0.1) : (active ? 0.24 : 0.15)); }
        }

        private void SetCaption(string title) {
            title = (title ?? "").Trim();
            if (title.Length == 0) return;
            if (title.Length > 200) title = title.Substring(0, 200);
            caption = title;
            Text = "CodeNote · " + title;
            if (IsHandleCreated) Invalidate(new Rectangle(0, 0, ClientSize.Width, TitleHeight));
        }

        private void ApplyMetrics() {
            Padding = new Padding(ResizeBand, TitleHeight, ResizeBand, ResizeBand);
            if (captionFont != null) captionFont.Dispose();
            captionFont = new Font("Microsoft YaHei UI", 12f * dpi / 96f, FontStyle.Bold, GraphicsUnit.Pixel);
            Invalidate();
        }

        private void ApplyColors() {
            BackColor = Surface;
            // Matches --cn-bg and --cn-muted in window.css so the page appears without a flash.
            loading.BackColor = Surface;
            if (view != null) view.DefaultBackgroundColor = Surface;
            loading.ForeColor = MutedText;
            Invalidate();
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override void OnHandleCreated(EventArgs e) {
            base.OnHandleCreated(e);
            if (OwnerCode != IntPtr.Zero) Native.SetEditorOwner(Handle, OwnerCode);
            dpi = Native.WindowDpi(Handle);
            ApplyMetrics();
            Native.StyleWindow(Handle, theme == "dark", Accent);
            Native.UseDrawnFrame(Handle);
        }

        protected override void OnActivated(EventArgs e) {
            base.OnActivated(e);
            active = true;
            Invalidate(new Rectangle(0, 0, ClientSize.Width, TitleHeight));
        }

        protected override void OnDeactivate(EventArgs e) {
            base.OnDeactivate(e);
            active = false;
            Invalidate(new Rectangle(0, 0, ClientSize.Width, TitleHeight));
        }

        protected override void OnPaint(PaintEventArgs e) {
            base.OnPaint(e);
            var g = e.Graphics;
            int width = ClientSize.Width, height = ClientSize.Height, title = TitleHeight;
            using (var bar = new SolidBrush(TitleBar)) g.FillRectangle(bar, 0, 0, width, title);
            int mark = Scaled(8), left = Scaled(13);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var dot = new SolidBrush(Accent)) g.FillEllipse(dot, left, (title - mark) / 2f, mark, mark);
            g.SmoothingMode = SmoothingMode.None;
            int text = left + mark + Scaled(9);
            TextRenderer.DrawText(g, caption, captionFont, new Rectangle(text, 0, Math.Max(0, width - text - Scaled(14)), title),
                active ? TitleText : MutedText, TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine |
                TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
            using (var border = new Pen(Accent)) g.DrawRectangle(border, 0, 0, width - 1, height - 1);
        }

        private int HitTest(Point point) {
            int width = ClientSize.Width, height = ClientSize.Height, band = ResizeBand, corner = Scaled(14), top = Scaled(4);
            bool left = point.X < band, right = point.X >= width - band, upper = point.Y < top, bottom = point.Y >= height - band;
            bool nearLeft = point.X < corner, nearRight = point.X >= width - corner;
            bool nearTop = point.Y < corner, nearBottom = point.Y >= height - corner;
            if ((upper && nearLeft) || (left && nearTop)) return 13;       // HTTOPLEFT
            if ((upper && nearRight) || (right && nearTop)) return 14;     // HTTOPRIGHT
            if ((bottom && nearLeft) || (left && nearBottom)) return 16;   // HTBOTTOMLEFT
            if ((bottom && nearRight) || (right && nearBottom)) return 17; // HTBOTTOMRIGHT
            if (left) return 10;
            if (right) return 11;
            if (upper) return 12;
            if (bottom) return 15;
            return point.Y < TitleHeight ? 2 : 1;                          // HTCAPTION or HTCLIENT
        }

        public Task LoadApp(Task<CoreWebView2Environment> environment) {
            return app ?? (app = InitializeApp(environment));
        }

        private async Task InitializeApp(Task<CoreWebView2Environment> environment) {
            var shared = await environment;
            if (IsDisposed) return;
            view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = loading.BackColor };
            Controls.Add(view);
            loading.BringToFront();
            var viewHandle = view.Handle;
            if (viewHandle == IntPtr.Zero) throw new InvalidOperationException("浮窗窗口无法初始化。");
            await view.EnsureCoreWebView2Async(shared);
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
                else if (Key == null) return;
                else if (type as string == "rendered") loading.Hide();
                else if (type as string == "request-close") RequestClose();
                else if (type as string == "selected") host.ActivateNote(this);
                else if (type as string == "title") SetCaption(message.TryGetValue("title", out type) ? type as string : null);
                else host.Message(Key, message);
            };
            core.Navigate("https://codenote.local/note.html");
            if (await Task.WhenAny(loaded.Task, Task.Delay(7000)) != loaded.Task) throw new TimeoutException("浮窗未能载入。");
            if (IsDisposed) return;
            Ready = true;
            SendTheme();
        }

        private void SendTheme() {
            Post("{\"type\":\"theme\",\"theme\":\"" + theme + "\",\"accent\":\"" +
                string.Format("#{0:x2}{1:x2}{2:x2}", Accent.R, Accent.G, Accent.B) + "\"}");
        }

        public void Post(string message) {
            if (Ready && !IsDisposed && view.CoreWebView2 != null) view.CoreWebView2.PostWebMessageAsJson(message);
        }

        public void Attach(IntPtr owner) {
            OwnerCode = owner;
            editorBounds = Native.Bounds(owner);
            if (IsHandleCreated) Native.SetEditorOwner(Handle, owner);
        }

        public void Detach() {
            OwnerCode = IntPtr.Zero;
            editorBounds = Rectangle.Empty;
            if (IsHandleCreated) Native.SetEditorOwner(Handle, IntPtr.Zero);
        }

        public void Follow(Rectangle bounds) {
            if (bounds.IsEmpty) return;
            if (!editorBounds.IsEmpty && editorBounds.Location != bounds.Location) {
                Location = new Point(Left + bounds.Left - editorBounds.Left, Top + bounds.Top - editorBounds.Top);
            }
            editorBounds = bounds;
        }

        private void RequestClose() {
            if (Key == null || closing || askedToClose) return;
            askedToClose = true;
            host.Message(Key, new { type = "request-close" });
            var wait = new System.Windows.Forms.Timer { Interval = 750 };
            wait.Tick += delegate { askedToClose = false; wait.Stop(); wait.Dispose(); };
            wait.Start();
        }

        protected override void WndProc(ref Message message) {
            const int ncCalcSize = 0x0083, ncHitTest = 0x0084, ncActivate = 0x0086, dpiChanged = 0x02e0;
            if (message.Msg == ncCalcSize) {
                // The whole window is client area so the drawn title bar and border replace the system frame.
                message.Result = IntPtr.Zero;
                return;
            }
            if (message.Msg == ncHitTest) {
                long point = message.LParam.ToInt64();
                message.Result = new IntPtr(HitTest(PointToClient(new Point(unchecked((short)point), unchecked((short)(point >> 16))))));
                return;
            }
            if (message.Msg == ncActivate) message.LParam = new IntPtr(-1);
            if (message.Msg == dpiChanged) {
                dpi = (int)(message.WParam.ToInt64() & 0xffff);
                ApplyMetrics();
            }
            const int showWindow = 0x0018, parentClosing = 1, parentOpening = 3;
            if (message.Msg == showWindow && OwnerCode != IntPtr.Zero &&
                (message.LParam == new IntPtr(parentClosing) || message.LParam == new IntPtr(parentOpening))) {
                // Minimize/restore notifications must not override the editor's viewport decision.
                message.Result = IntPtr.Zero;
                return;
            }
            const int frameDoubleClick = 0x00a3, captionArea = 2;
            if (message.Msg == frameDoubleClick) {
                // Only the title bar closes; a double-click on an edge would otherwise stretch the note to full height.
                if (message.WParam == new IntPtr(captionArea)) RequestClose();
                message.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref message);
        }

        protected override void OnFormClosing(FormClosingEventArgs e) {
            if (!closing) { e.Cancel = true; RequestClose(); }
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing) {
            if (disposing && captionFont != null) captionFont.Dispose();
            base.Dispose(disposing);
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
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
        private static extern IntPtr SetWindowLongPtr(IntPtr hwnd, int index, IntPtr value);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint id);
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RectNative rect);
        [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hwnd, out RectNative rect);
        [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hwnd, ref Point origin);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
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
            return SetWindowPos(hwnd, IntPtr.Zero, bounds.X, bounds.Y, bounds.Width, bounds.Height, noActivate | show | noOwnerZOrder);
        }

        public static void SetEditorOwner(IntPtr hwnd, IntPtr editor) {
            const uint getOwner = 4;
            const int ownerIndex = -8; // GWLP_HWNDPARENT sets the owner on a top-level window.
            if (GetWindow(hwnd, getOwner) != editor) SetWindowLongPtr(hwnd, ownerIndex, editor);
        }

        public static void ShowAndRaise(IntPtr hwnd) {
            const uint noSize = 0x1, noMove = 0x2, noActivate = 0x10, show = 0x40, noOwnerZOrder = 0x0200;
            SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, noSize | noMove | noActivate | noOwnerZOrder | show);
        }

        public static void SetViewportVisibility(IntPtr hwnd, IntPtr editor, bool visible) {
            if (IsWindowVisible(hwnd) == visible) return;
            const uint noSize = 0x1, noMove = 0x2, noZOrder = 0x4, noActivate = 0x10;
            const uint show = 0x40, hide = 0x80, noOwnerZOrder = 0x0200;
            uint flags = noSize | noMove | noActivate | noOwnerZOrder | (visible ? show : hide);
            // A background restore must keep the note behind any app covering the editor.
            if (!visible || !SameWindow(Foreground(), editor)) flags |= noZOrder;
            SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, flags);
        }

        public static void HideOverlay(IntPtr hwnd) { ShowWindow(hwnd, 0); }

        public static Color Blend(Color top, Color bottom, double amount) {
            return Color.FromArgb((int)Math.Round(bottom.R + (top.R - bottom.R) * amount),
                (int)Math.Round(bottom.G + (top.G - bottom.G) * amount), (int)Math.Round(bottom.B + (top.B - bottom.B) * amount));
        }

        public static Color NoteAccent(string value) {
            int rgb;
            if (value != null && value.Length == 7 && value[0] == '#' &&
                int.TryParse(value.Substring(1), System.Globalization.NumberStyles.AllowHexSpecifier, null, out rgb)) {
                return Color.FromArgb(unchecked((int)0xff000000) | rgb);
            }
            return Color.FromArgb(53, 166, 207);
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Margins { public int Left, Right, Top, Bottom; }
        [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
        [DllImport("dwmapi.dll")] private static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd, ref Margins margins);
        [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hwnd);

        public static int WindowDpi(IntPtr hwnd) {
            try { var value = (int)GetDpiForWindow(hwnd); return value > 0 ? value : 96; }
            catch (EntryPointNotFoundException) { return 96; }
        }

        public static void UseDrawnFrame(IntPtr hwnd) {
            // Extending the frame by one pixel keeps the DWM shadow after the caption is removed.
            var margins = new Margins { Bottom = 1 };
            DwmExtendFrameIntoClientArea(hwnd, ref margins);
            int round = 2; // Rounded corners on Windows 11; Windows 10 ignores the attribute.
            DwmSetWindowAttribute(hwnd, 33, ref round, sizeof(int));
            const uint noSize = 0x1, noMove = 0x2, noZOrder = 0x4, noActivate = 0x10, frameChanged = 0x20, noOwnerZOrder = 0x0200;
            SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, noSize | noMove | noZOrder | noActivate | frameChanged | noOwnerZOrder);
        }
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RectNative value, int size);

        public static void StyleWindow(IntPtr hwnd, bool dark, Color color) {
            var enabled = dark ? 1 : 0;
            DwmSetWindowAttribute(hwnd, 20, ref enabled, sizeof(int));
            int border = ColorTranslator.ToWin32(color);
            DwmSetWindowAttribute(hwnd, 34, ref border, sizeof(int));
        }
    }
}
