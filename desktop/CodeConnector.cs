using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace CodeNoteWindows {
    internal sealed class CodeConnector : IDisposable {
        private readonly ConnectorLine line = new ConnectorLine();
        private readonly Dictionary<int, string> targets = new Dictionary<int, string>();
        private readonly HashSet<int> confirmed = new HashSet<int>();
        private Dictionary<int, ArrowMarker.Hit> markers = new Dictionary<int, ArrowMarker.Hit>();
        private IntPtr owner;
        private Rectangle client;
        private int generation;
        private int attempts;
        private bool probing;
        private DateTime nextSearch;

        private void StartSearch() {
            attempts = 3;
            nextSearch = DateTime.UtcNow;
        }

        public void RequestSearch() {
            if (!probing && attempts == 0 && markers.Count < targets.Count) StartSearch();
        }

        public async void Tick(IntPtr activeOwner, IEnumerable<NoteWindow> notes) {
            var matching = notes.Where(note => activeOwner != IntPtr.Zero && note.OwnerCode == activeOwner && note.IsDisplayed && note.AnchorVisible)
                .GroupBy(note => ArrowMarker.RgbOf(note.Accent)).Where(group => group.Count() == 1)
                .ToDictionary(group => group.Key, group => group.Single().Key);
            Rectangle snapshot = matching.Count == 0 ? Rectangle.Empty : Native.ClientBounds(activeOwner);
            bool moved = activeOwner != owner || snapshot != client;
            if (moved || matching.Count != targets.Count || matching.Any(item => !HasTarget(item.Key, item.Value))) {
                generation++;
                foreach (int rgb in markers.Keys.ToArray()) {
                    string key;
                    if (moved || !matching.TryGetValue(rgb, out key) || !HasTarget(rgb, key)) markers.Remove(rgb);
                }
                targets.Clear();
                foreach (var item in matching) targets.Add(item.Key, item.Value);
                owner = activeOwner;
                client = snapshot;
                confirmed.Clear();
                StartSearch();
                Relayout(notes);
            }
            if (probing || client.IsEmpty || targets.Count == 0) return;

            bool search = attempts > 0 && DateTime.UtcNow >= nextSearch;
            if (!search && markers.Count == 0) return;
            if (search) {
                attempts--;
                nextSearch = DateTime.UtcNow.AddMilliseconds(attempts == 2 ? 400 : 900);
            }
            var known = new Dictionary<int, ArrowMarker.Hit>(markers);
            var wanted = new HashSet<int>(targets.Keys);
            int request = generation;
            probing = true;
            Dictionary<int, ArrowMarker.Hit> found = null;
            try {
                found = await Task.Run(() => {
                    var valid = known.Where(item => ArrowMarker.StillVisible(activeOwner, snapshot, item.Key, item.Value))
                        .ToDictionary(item => item.Key, item => item.Value);
                    if (search) {
                        wanted.ExceptWith(valid.Keys);
                        if (wanted.Count > 0) {
                            foreach (var item in ArrowMarker.Find(activeOwner, snapshot, wanted)) valid.Add(item.Key, item.Value);
                        }
                    }
                    return valid;
                });
            } catch (ExternalException) { }
            catch (ArgumentException) { }
            finally { probing = false; }
            if (line.IsDisposed || request != generation) return;
            markers = found ?? new Dictionary<int, ArrowMarker.Hit>();
            if (markers.Count == targets.Count) attempts = 0;
            if (search) {
                confirmed.RemoveWhere(color => !markers.ContainsKey(color) || !known.ContainsKey(color) || markers[color].Tail != known[color].Tail);
            } else {
                if (attempts == 0 && confirmed.Any(color => !markers.ContainsKey(color))) StartSearch();
                confirmed.Clear();
                confirmed.UnionWith(markers.Keys);
            }
            Relayout(notes);
        }

        private bool HasTarget(int rgb, string key) {
            string existing;
            return targets.TryGetValue(rgb, out existing) && existing == key;
        }

        public void Relayout(IEnumerable<NoteWindow> notes) {
            if (line.IsDisposed) return;
            var visible = notes.Where(note => note.IsDisplayed && note.OwnerCode == owner)
                .Select(note => new { Note = note, Bounds = Native.FrameBounds(note.Handle) }).ToArray();
            var strokes = new List<ConnectorStroke>();
            foreach (var window in visible) {
                int rgb = ArrowMarker.RgbOf(window.Note.Accent);
                ArrowMarker.Hit marker;
                if (!window.Note.AnchorVisible || !HasTarget(rgb, window.Note.Key) || !markers.TryGetValue(rgb, out marker) ||
                    !Native.SameWindow(Native.WindowFromPoint(marker.NotchCenter), owner)) continue;
                var obstacles = visible.Where(other => other != window).Select(other => other.Bounds)
                    .Concat(markers.Where(other => other.Key != rgb).Select(other => other.Value.Bounds));
                var route = Route(marker.Tail, window.Bounds, obstacles);
                if (route != null) strokes.Add(new ConnectorStroke(window.Note.Accent, route));
            }
            line.Connect(strokes, owner);
        }

        internal static Point[] Route(Point tail, Rectangle window, IEnumerable<Rectangle> obstacles) {
            const int inset = 12, clearance = 4;
            if (window.IsEmpty || window.Contains(tail) || window.Right <= tail.X + inset) return null;
            var start = new Point(tail.X + 1, tail.Y);
            var blockers = obstacles.Where(bounds => !bounds.IsEmpty).Select(bounds => Rectangle.Inflate(bounds, clearance, clearance)).ToArray();
            Point[] best = null;
            int bestLength = int.MaxValue;
            if (window.Left > start.X) {
                int top = window.Top + inset, bottom = window.Bottom - inset;
                int nearest = Math.Max(top, Math.Min(tail.Y, bottom));
                if (nearest == tail.Y) TestRoute(new[] { start, new Point(window.Left, nearest) }, blockers, ref best, ref bestLength);
                if (best != null) return best;

                var turns = new HashSet<int> { Math.Max(start.X + 1, window.Left - inset), start.X + 1 };
                var heights = new HashSet<int> { nearest, top, bottom };
                foreach (var blocker in blockers) {
                    turns.Add(blocker.Left - 1);
                    turns.Add(blocker.Right);
                    if (blocker.Top > top && blocker.Top <= bottom) heights.Add(blocker.Top - 1);
                    if (blocker.Bottom >= top && blocker.Bottom <= bottom) heights.Add(blocker.Bottom);
                }
                var lanes = turns.Where(x => x > start.X && x < window.Left).OrderByDescending(x => x).ToArray();
                foreach (int y in heights) {
                    foreach (int x in lanes) {
                        TestRoute(new[] { start, new Point(x, tail.Y), new Point(x, y), new Point(window.Left, y) }, blockers, ref best, ref bestLength);
                    }
                }
                if (best != null) return best;
            }
            if (tail.Y >= window.Top && tail.Y < window.Bottom) return null;
            int edgeY = tail.Y < window.Top ? window.Top : window.Bottom - 1;
            int left = Math.Max(start.X + 3, window.Left + inset), right = window.Right - inset;
            var joins = new HashSet<int> { left, right, Math.Max(left, Math.Min(tail.X + 24, right)) };
            foreach (var blocker in blockers) { joins.Add(blocker.Left - 1); joins.Add(blocker.Right); }
            foreach (int x in joins.Where(x => x >= left && x <= right)) {
                TestRoute(new[] { start, new Point(x, tail.Y), new Point(x, edgeY) }, blockers, ref best, ref bestLength);
            }
            return best;
        }

        private static void TestRoute(Point[] route, Rectangle[] blockers, ref Point[] best, ref int bestLength) {
            int length = 0;
            for (int i = 1; i < route.Length; i++) {
                var a = route[i - 1];
                var b = route[i];
                length += Math.Abs(a.X - b.X) + Math.Abs(a.Y - b.Y);
                var segment = ConnectorStroke.Segment(a, b);
                if (blockers.Any(bounds => bounds.IntersectsWith(segment))) return;
            }
            if (length >= bestLength) return;
            best = route;
            bestLength = length;
        }

        public void Dispose() { line.Dispose(); }
    }

    internal sealed class ConnectorStroke {
        public readonly Color Color;
        public readonly Point[] Points;

        public ConnectorStroke(Color color, Point[] points) { Color = color; Points = points; }

        public static Rectangle Segment(Point a, Point b) {
            return Rectangle.FromLTRB(Math.Min(a.X, b.X), Math.Min(a.Y, b.Y), Math.Max(a.X, b.X) + 1, Math.Max(a.Y, b.Y) + 1);
        }
    }

    internal sealed class ConnectorLine : Form {
        private ConnectorStroke[] strokes = new ConnectorStroke[0];
        public bool IsShowing { get; private set; }

        public ConnectorLine() {
            Text = "CodeNote connector";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            BackColor = TransparencyKey = Color.Fuchsia;
            DoubleBuffered = true;
        }

        protected override CreateParams CreateParams {
            get {
                var parameters = base.CreateParams;
                parameters.ExStyle |= 0x00000020 | 0x08000000 | 0x00000080; // transparent, no activate, tool window
                return parameters;
            }
        }

        protected override void WndProc(ref Message message) {
            if (message.Msg == 0x84) { message.Result = new IntPtr(-1); return; } // HTTRANSPARENT
            if (message.Msg == 0x21) { message.Result = new IntPtr(3); return; } // MA_NOACTIVATE
            base.WndProc(ref message);
        }

        public void Connect(IList<ConnectorStroke> screen, IntPtr editor) {
            if (screen.Count == 0) {
                if (IsShowing) {
                    Native.HideOverlay(Handle);
                    Native.SetEditorOwner(Handle, IntPtr.Zero);
                    IsShowing = false;
                }
                return;
            }
            Native.SetEditorOwner(Handle, editor);
            var points = screen.SelectMany(stroke => stroke.Points).ToArray();
            var bounds = Rectangle.FromLTRB(points.Min(point => point.X) - 2, points.Min(point => point.Y) - 2,
                points.Max(point => point.X) + 3, points.Max(point => point.Y) + 3);
            var local = screen.Select(stroke => new ConnectorStroke(stroke.Color,
                Array.ConvertAll(stroke.Points, point => new Point(point.X - bounds.Left, point.Y - bounds.Top)))).ToArray();
            if (IsShowing && Bounds == bounds && local.Length == strokes.Length && local.Zip(strokes,
                (left, right) => left.Color == right.Color && left.Points.SequenceEqual(right.Points)).All(equal => equal)) return;
            var region = new Region();
            region.MakeEmpty();
            foreach (var stroke in local) {
                for (int i = 1; i < stroke.Points.Length; i++) {
                    region.Union(Rectangle.Inflate(ConnectorStroke.Segment(stroke.Points[i - 1], stroke.Points[i]), 2, 2));
                }
            }
            strokes = local;
            var previous = Region;
            Region = region;
            if (previous != null) previous.Dispose();
            // Showing a second WinForms window can transfer activation from the note.
            IsShowing = Native.PlaceOverlay(Handle, bounds);
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e) {
            base.OnPaint(e);
            foreach (var stroke in strokes) {
                using (var pen = new Pen(stroke.Color, 2.5f)) e.Graphics.DrawLines(pen, stroke.Points);
            }
        }
    }

    internal static class ArrowMarker {
        // The notch and shaft match the SVG rendered with VS Code's after-decoration API.
        private const int Notch = 0x1b324a;
        private const int Rgb = 0xffffff;
        private const int SourceCopy = 0x00cc0020;
        private const int CaptureLayeredWindows = 0x40000000;

        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr target, int x, int y, int width, int height, IntPtr source, int sx, int sy, int mode);

        internal struct Hit {
            public readonly Point Tail, NotchCenter, Shaft;
            public readonly Rectangle Bounds;
            public readonly bool Composed;
            public Hit(Point tail, Point notch, Point shaft, Rectangle bounds, bool composed) {
                Tail = tail; NotchCenter = notch; Shaft = shaft; Bounds = bounds; Composed = composed;
            }
        }

        public static int RgbOf(Color color) { return color.ToArgb() & Rgb; }

        public static Dictionary<int, Hit> Find(IntPtr owner, Rectangle client, HashSet<int> accents) {
            var found = new Dictionary<int, Hit>();
            if (owner == IntPtr.Zero || !Native.IsWindow(owner) || Native.IsIconic(owner)) return found;
            var area = Rectangle.Intersect(client, SystemInformation.VirtualScreen);
            if (area.Width < 26 || area.Height < 16 || (long)area.Width * area.Height > 12000000) return found;
            // Look at the composed editor region first so GPU-rendered code and its arrows are included.
            // Only a matching marker over the VS Code window is accepted; the bitmap stays local and is discarded.
            Predicate<Point> isVisible = point => Native.SameWindow(Native.WindowFromPoint(point), owner);
            using (var bitmap = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppRgb)) {
                var ambiguous = new HashSet<int>();
                if (CopyPixels(IntPtr.Zero, Point.Empty, area, bitmap)) found = FindIn(bitmap, area.Location, accents, isVisible, true, ambiguous);
                if (found.Count == accents.Count || !CopyPixels(owner, client.Location, area, bitmap)) return found;
                var missing = new HashSet<int>(accents.Where(color => !found.ContainsKey(color) && !ambiguous.Contains(color)));
                foreach (var item in FindIn(bitmap, area.Location, missing, isVisible, false)) found.Add(item.Key, item.Value);
                return found;
            }
        }

        public static bool StillVisible(IntPtr owner, Rectangle client, int accent, Hit hit) {
            if (!client.Contains(hit.Tail) || !Native.SameWindow(Native.WindowFromPoint(hit.NotchCenter), owner)) return false;
            int width = hit.Shaft.X - hit.NotchCenter.X + 1;
            var area = new Rectangle(hit.NotchCenter, new Size(width, 1));
            using (var bitmap = new Bitmap(width, 1, PixelFormat.Format32bppRgb)) {
                return CopyPixels(hit.Composed ? IntPtr.Zero : owner, hit.Composed ? Point.Empty : client.Location, area, bitmap) &&
                    RgbOf(bitmap.GetPixel(0, 0)) == Notch && RgbOf(bitmap.GetPixel(width - 1, 0)) == accent;
            }
        }

        private static bool CopyPixels(IntPtr window, Point origin, Rectangle area, Bitmap bitmap) {
            var source = GetDC(window);
            if (source == IntPtr.Zero) return false;
            try {
                using (var graphics = Graphics.FromImage(bitmap)) {
                    var memory = graphics.GetHdc();
                    try {
                        int mode = window == IntPtr.Zero ? SourceCopy | CaptureLayeredWindows : SourceCopy;
                        return BitBlt(memory, 0, 0, area.Width, area.Height, source, area.Left - origin.X, area.Top - origin.Y, mode);
                    } finally { graphics.ReleaseHdc(memory); }
                }
            } finally { ReleaseDC(window, source); }
        }

        internal static Dictionary<int, Hit> FindIn(Bitmap bitmap, Point origin, ISet<int> accents, Predicate<Point> isVisible, bool composed, ISet<int> ambiguous = null) {
            int width = bitmap.Width, height = bitmap.Height;
            var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            var row = new int[width];
            Func<int, int, int> pixel = (x, y) => Marshal.ReadInt32(data.Scan0, y * data.Stride + x * 4) & Rgb;
            var result = new Dictionary<int, Hit>();
            if (ambiguous == null) ambiguous = new HashSet<int>();
            try {
                for (int y = 1; y < height - 1; y++) {
                    Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, width);
                    for (int x = 2; x < width - 7; x++) {
                        if ((row[x] & Rgb) != Notch) continue;
                        int shaft = row[x - 1] & Rgb;
                        if (!accents.Contains(shaft) || ambiguous.Contains(shaft)) continue;
                        int end = x + 1;
                        while (end < width && end - x <= 28 && (row[end] & Rgb) == Notch) end++;
                        if (end == width || end - x < 3 || end - x > 28 || (row[end] & Rgb) != shaft) continue;
                        int mid = (x + end) / 2;
                        int above = y, below = y;
                        while (above > 0 && y - above < 10 && pixel(mid, above - 1) == Notch) above--;
                        while (below < height - 1 && below - y < 10 && pixel(mid, below + 1) == Notch) below++;
                        if (above == 0 || below == height - 1 || pixel(mid, above - 1) != shaft || pixel(mid, below + 1) != shaft) continue;
                        int top = above - 1, bottom = below + 1;
                        while (top > 0 && above - top < 12 && pixel(mid, top - 1) == shaft) top--;
                        while (bottom < height - 1 && bottom - below < 12 && pixel(mid, bottom + 1) == shaft) bottom++;
                        int center = (above + below) / 2;
                        int right = end;
                        // The line can extend the middle of the shaft without changing its top and bottom edges.
                        while (right < width && right - end <= 20 && pixel(right, top) == shaft && pixel(right, bottom) == shaft) right++;
                        if (right - end < 2 || right - end > end - x + 2 || right == width) continue;
                        var tail = new Point(origin.X + right - 1, origin.Y + center);
                        var notch = new Point(origin.X + mid, tail.Y);
                        if (!isVisible(notch)) continue;
                        Hit previous;
                        if (result.TryGetValue(shaft, out previous) && previous.Tail != tail) {
                            result.Remove(shaft);
                            ambiguous.Add(shaft);
                            continue;
                        }
                        int size = end - x;
                        var bounds = Rectangle.FromLTRB(tail.X - size * 4, tail.Y - size, tail.X + 1, tail.Y + size + 1);
                        result[shaft] = new Hit(tail, notch, new Point(origin.X + end, tail.Y), bounds, composed);
                    }
                }
                return result;
            } finally { bitmap.UnlockBits(data); }
        }
    }
}
