using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace CodeNoteWindows {
    internal sealed class CodeConnector : IDisposable {
        private readonly ConnectorLine line = new ConnectorLine();
        private NoteWindow target;
        private Rectangle client;
        private ArrowMarker.Hit? marker;
        private int generation;
        private int attempts;
        private bool probing;
        private bool observedInPlace;

        public void Reset() {
            generation++;
            marker = null;
            attempts = 2;
            observedInPlace = false;
            line.HideLine();
        }

        public void RequestSearch() {
            if (!probing && attempts == 0 && !marker.HasValue) attempts = 2;
        }

        public async void Tick(NoteWindow selected, IEnumerable<NoteWindow> notes) {
            if (selected != target) {
                target = selected;
                client = Rectangle.Empty;
                Reset();
            }
            if (selected == null || !selected.Visible || !selected.AnchorVisible || selected.OwnerCode == IntPtr.Zero) {
                client = Rectangle.Empty;
                if (marker.HasValue || line.IsShowing) Reset();
                return;
            }
            IntPtr owner = selected.OwnerCode;
            Rectangle snapshot = Native.ClientBounds(owner);
            if (snapshot != client) { client = snapshot; Reset(); }
            if (probing || client.IsEmpty || (attempts == 0 && !marker.HasValue)) return;

            bool search = !marker.HasValue;
            if (search) attempts--;
            var previous = marker;
            int request = generation;
            Color accent = selected.Accent;
            probing = true;
            ArrowMarker.Hit? found = null;
            try {
                found = await Task.Run(() => search ? ArrowMarker.Find(owner, snapshot, accent) :
                    ArrowMarker.StillVisible(owner, snapshot, accent, previous.Value) ? previous : null);
            } catch (ExternalException) { }
            catch (ArgumentException) { }
            finally { probing = false; }
            if (line.IsDisposed || request != generation || target != selected || !selected.Visible) return;
            marker = found;
            if (found.HasValue) attempts = 0;
            if (!search) {
                if (!found.HasValue && observedInPlace) attempts = 1;
                observedInPlace = found.HasValue;
            }
            Relayout(notes);
        }

        public void Relayout(IEnumerable<NoteWindow> notes) {
            if (line.IsDisposed) return;
            Point[] route = null;
            if (marker.HasValue && target != null && target.Visible && target.OwnerCode != IntPtr.Zero) {
                Point tail = marker.Value.Tail;
                if (Native.SameWindow(Native.WindowFromPoint(marker.Value.NotchCenter), target.OwnerCode)) {
                    route = Route(tail, Native.FrameBounds(target.Handle));
                    if (route != null) {
                        foreach (var note in notes) {
                            if (note == target || !note.Visible) continue;
                            if (Obstructs(route, Native.FrameBounds(note.Handle))) { route = null; break; }
                        }
                    }
                }
            }
            if (route != null) line.Connect(route, target.Accent);
            else line.HideLine();
        }

        internal static Point[] Route(Point tail, Rectangle window) {
            const int inset = 12;
            if (window.IsEmpty || window.Contains(tail) || window.Right <= tail.X + inset) return null;
            // Leave the code on its right before turning toward the nearest usable edge.
            var start = new Point(tail.X + 1, tail.Y);
            if (window.Left > start.X + 5) {
                int y = Math.Max(window.Top + inset, Math.Min(tail.Y, window.Bottom - inset));
                if (y == tail.Y) return new[] { start, new Point(window.Left, y) };
                int x = Math.Max(start.X + 3, window.Left - inset);
                return new[] { start, new Point(x, tail.Y), new Point(x, y), new Point(window.Left, y) };
            }
            if (tail.Y >= window.Top && tail.Y < window.Bottom) return null;
            int joinX = Math.Max(window.Left + inset, Math.Min(tail.X + 24, window.Right - inset));
            int joinY = tail.Y < window.Top ? window.Top : window.Bottom - 1;
            return new[] { start, new Point(joinX, tail.Y), new Point(joinX, joinY) };
        }

        private static bool Obstructs(Point[] route, Rectangle bounds) {
            for (int i = 1; i < route.Length; i++) {
                var a = route[i - 1];
                var b = route[i];
                var segment = Rectangle.FromLTRB(Math.Min(a.X, b.X), Math.Min(a.Y, b.Y), Math.Max(a.X, b.X) + 1, Math.Max(a.Y, b.Y) + 1);
                if (bounds.IntersectsWith(segment)) return true;
            }
            return false;
        }

        public void Dispose() { line.Dispose(); }
    }

    internal sealed class ConnectorLine : Form {
        private Point[] points;
        private Color color;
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

        public void Connect(Point[] screen, Color accent) {
            int left = screen[0].X, right = left, top = screen[0].Y, bottom = top;
            foreach (var point in screen) {
                left = Math.Min(left, point.X); right = Math.Max(right, point.X);
                top = Math.Min(top, point.Y); bottom = Math.Max(bottom, point.Y);
            }
            var bounds = Rectangle.FromLTRB(left - 2, top - 2, right + 3, bottom + 3);
            var local = Array.ConvertAll(screen, point => new Point(point.X - bounds.Left, point.Y - bounds.Top));
            bool changed = Bounds != bounds || color != accent || points == null || points.Length != local.Length;
            for (int i = 0; !changed && i < local.Length; i++) changed = points[i] != local[i];
            if (!changed && IsShowing) return;
            points = local;
            color = accent;
            // Showing a second WinForms window can transfer activation from the note.
            IsShowing = Native.PlaceOverlay(Handle, bounds);
            Invalidate();
        }

        public void HideLine() {
            if (!IsShowing) return;
            Native.HideOverlay(Handle);
            IsShowing = false;
        }

        protected override void OnPaint(PaintEventArgs e) {
            base.OnPaint(e);
            if (points == null) return;
            using (var pen = new Pen(color, 2.5f)) e.Graphics.DrawLines(pen, points);
        }
    }

    internal static class ArrowMarker {
        // The notch and shaft match the SVG rendered with VS Code's after-decoration API.
        private const int Notch = 0x1b324a;
        private const int Rgb = 0xffffff;
        private const int SourceCopy = 0x00cc0020;

        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr target, int x, int y, int width, int height, IntPtr source, int sx, int sy, int mode);

        internal struct Hit {
            public readonly Point Tail, NotchCenter, Shaft;
            public Hit(Point tail, Point notch, Point shaft) { Tail = tail; NotchCenter = notch; Shaft = shaft; }
        }

        public static Hit? Find(IntPtr owner, Rectangle client, Color accent) {
            if (owner == IntPtr.Zero || !Native.IsWindow(owner) || Native.IsIconic(owner)) return null;
            var area = Rectangle.Intersect(client, SystemInformation.VirtualScreen);
            if (area.Width < 26 || area.Height < 16 || (long)area.Width * area.Height > 12000000) return null;
            // Inspect pixels in the selected VS Code window only. Nothing is retained except the marker position.
            using (var bitmap = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppRgb)) {
                if (!CopyPixels(owner, client, area, bitmap)) return null;
                return FindIn(bitmap, area.Location, accent, point => Native.SameWindow(Native.WindowFromPoint(point), owner));
            }
        }

        public static bool StillVisible(IntPtr owner, Rectangle client, Color accent, Hit hit) {
            if (!client.Contains(hit.Tail) || !Native.SameWindow(Native.WindowFromPoint(hit.NotchCenter), owner)) return false;
            int width = hit.Shaft.X - hit.NotchCenter.X + 1;
            var area = new Rectangle(hit.NotchCenter, new Size(width, 1));
            using (var bitmap = new Bitmap(width, 1, PixelFormat.Format32bppRgb)) {
                return CopyPixels(owner, client, area, bitmap) && (bitmap.GetPixel(0, 0).ToArgb() & Rgb) == Notch &&
                    (bitmap.GetPixel(width - 1, 0).ToArgb() & Rgb) == (accent.ToArgb() & Rgb);
            }
        }

        private static bool CopyPixels(IntPtr owner, Rectangle client, Rectangle area, Bitmap bitmap) {
            var source = GetDC(owner);
            if (source == IntPtr.Zero) return false;
            try {
                using (var graphics = Graphics.FromImage(bitmap)) {
                    var memory = graphics.GetHdc();
                    try {
                        return BitBlt(memory, 0, 0, area.Width, area.Height, source, area.Left - client.Left, area.Top - client.Top, SourceCopy);
                    } finally { graphics.ReleaseHdc(memory); }
                }
            } finally { ReleaseDC(owner, source); }
        }

        internal static Hit? FindIn(Bitmap bitmap, Point origin, Color accent, Predicate<Point> isVisible) {
            int width = bitmap.Width, height = bitmap.Height;
            var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            var row = new int[width];
            int shaft = accent.ToArgb() & Rgb;
            Func<int, int, int> pixel = (x, y) => Marshal.ReadInt32(data.Scan0, y * data.Stride + x * 4) & Rgb;
            Hit? result = null;
            try {
                for (int y = 1; y < height - 1; y++) {
                    Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, width);
                    for (int x = 2; x < width - 7; x++) {
                        if ((row[x] & Rgb) != Notch || (row[x - 1] & Rgb) != shaft) continue;
                        int end = x + 1;
                        while (end < width && end - x <= 28 && (row[end] & Rgb) == Notch) end++;
                        if (end == width || end - x < 3 || end - x > 28 || (row[end] & Rgb) != shaft) continue;
                        int mid = (x + end) / 2;
                        int above = y, below = y;
                        while (above > 0 && y - above < 10 && pixel(mid, above - 1) == Notch) above--;
                        while (below < height - 1 && below - y < 10 && pixel(mid, below + 1) == Notch) below++;
                        if (above == 0 || below == height - 1 || pixel(mid, above - 1) != shaft || pixel(mid, below + 1) != shaft) continue;
                        int center = (above + below) / 2;
                        int right = end;
                        while (right < width && right - end <= 20 && (row[right] & Rgb) == shaft) right++;
                        if (right - end < 2 || right - end > end - x + 2 || right == width) continue;
                        var tail = new Point(origin.X + right - 1, origin.Y + center);
                        var notch = new Point(origin.X + mid, tail.Y);
                        if (!isVisible(notch)) continue;
                        if (result.HasValue && result.Value.Tail != tail) return null;
                        result = new Hit(tail, notch, new Point(origin.X + end, tail.Y));
                    }
                }
                return result;
            } finally { bitmap.UnlockBits(data); }
        }
    }
}
