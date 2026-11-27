using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;

namespace CodeNoteWindows {
    internal static class ConnectorTests {
        private static void Require(bool condition, string message) {
            if (!condition) throw new InvalidOperationException(message);
        }

        private static void DrawMarker(Graphics graphics, Point tail, Color color) {
            using (var fill = new SolidBrush(color)) graphics.FillRectangle(fill, tail.X - 15, tail.Y - 2, 16, 6);
            using (var notch = new SolidBrush(Color.FromArgb(27, 50, 74))) graphics.FillRectangle(notch, tail.X - 10, tail.Y, 7, 2);
        }

        private static void CheckRoute(Point[] route, Point tail, Rectangle destination, Rectangle obstacle) {
            Require(route != null, "A route should be available around the other window.");
            Require(route[0] == new Point(tail.X + 1, tail.Y), "The connector should start at the arrow tail.");
            var end = route[route.Length - 1];
            Require(end.X == destination.Left && end.Y >= destination.Top && end.Y < destination.Bottom,
                "The connector should reach the intended window edge.");
            for (int i = 1; i < route.Length; i++) {
                Require(!obstacle.IntersectsWith(ConnectorStroke.Segment(route[i - 1], route[i])),
                    "The connector must pass outside the other window.");
            }
        }

        private static void CheckViewportVisibility() {
            using (var note = new NoteWindow(null, "", false))
            using (var other = new NoteWindow(null, "", false)) {
                note.Bounds = new Rectangle(220, 140, 470, 330);
                note.Show();
                other.Show();
                var handle = note.Handle;
                var bounds = Native.Bounds(handle);
                Native.SetViewportVisibility(handle, IntPtr.Zero, false);
                Require(!note.IsDisplayed && other.IsDisplayed, "Only the offscreen note should be hidden.");
                Native.SetViewportVisibility(handle, IntPtr.Zero, true);
                Require(note.IsDisplayed && handle == note.Handle && Native.Bounds(handle) == bounds,
                    "Restoring a note must preserve its real window, position and size.");
            }
        }

        [STAThread]
        private static void Main(string[] args) {
            if (args.Length == 1 && args[0] == "--editor") { WindowStackingTests.RunEditor(); return; }
            var orange = Color.FromArgb(233, 138, 82);
            var blue = Color.FromArgb(53, 166, 207);
            var orangeTail = new Point(681, 277);
            var blueTail = new Point(973, 369);
            int warm = ArrowMarker.RgbOf(orange), cool = ArrowMarker.RgbOf(blue);
            var accents = new HashSet<int> { warm, cool };
            using (var bitmap = new Bitmap(1250, 520, PixelFormat.Format32bppRgb)) {
                using (var graphics = Graphics.FromImage(bitmap)) {
                    graphics.Clear(Color.FromArgb(18, 19, 20));
                    DrawMarker(graphics, orangeTail, orange);
                    DrawMarker(graphics, blueTail, blue);
                    using (var lead = new SolidBrush(blue)) graphics.FillRectangle(lead, blueTail.X + 1, blueTail.Y - 1, 208, 3);
                }
                var found = ArrowMarker.FindIn(bitmap, Point.Empty, accents, point => true, true);
                Require(found.Count == 2 && found[warm].Tail == orangeTail && found[cool].Tail == blueTail,
                    "A single sample should identify both arrows by color.");
                using (var graphics = Graphics.FromImage(bitmap)) DrawMarker(graphics, new Point(690, 459), orange);
                var ambiguous = ArrowMarker.FindIn(bitmap, Point.Empty, accents, point => true, true);
                Require(!ambiguous.ContainsKey(warm) && ambiguous.ContainsKey(cool), "One ambiguous color must not hide the other connector.");
            }

            var upper = Rectangle.FromLTRB(1228, 49, 1722, 501);
            var lower = Rectangle.FromLTRB(1235, 517, 1687, 944);
            CheckRoute(CodeConnector.Route(blueTail, upper, new[] { lower }), blueTail, upper, lower);
            CheckRoute(CodeConnector.Route(orangeTail, lower, new[] { upper }), orangeTail, lower, upper);

            // The old fixed elbow runs through this shifted upper window.
            upper.Offset(-90, 0);
            var detour = CodeConnector.Route(orangeTail, lower, new[] { upper });
            CheckRoute(detour, orangeTail, lower, upper);
            Require(detour[1].X == upper.Left - 5, "The turn should stay beside the blocking window when that lane is clear.");
            Require(CodeConnector.Route(new Point(1300, 600), lower, new[] { upper }) == null,
                "An arrow covered by its own window cannot have a connector.");
            Console.WriteLine("Two note colors and the staggered window routes passed.");
            CheckViewportVisibility();
            Console.WriteLine("Viewport hiding and restoring retained the same native window and bounds.");
            try { WindowStackingTests.Run(); }
            catch (Exception error) { Console.Error.WriteLine(error.Message); Environment.ExitCode = 1; }
        }
    }
}
