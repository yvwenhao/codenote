using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace CodeNoteWindows {
    internal static class WindowStackingTests {
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr handle, uint command);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong(IntPtr handle, int index);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr handle, IntPtr after, int x, int y, int w, int h, uint flags);

        private sealed class FixtureWindow : Form {
            protected override bool ShowWithoutActivation { get { return true; } }
        }

        // A separate UI process restacks its own editor while the note remains open.
        public static void RunEditor() {
            using (var editor = new FixtureWindow { Text = "CodeNote stacking test editor",
                StartPosition = FormStartPosition.Manual, Bounds = new Rectangle(100, 100, 720, 480) }) {
                editor.Shown += delegate {
                    Console.WriteLine(editor.Handle.ToInt64());
                    ThreadPool.QueueUserWorkItem(delegate {
                        string line;
                        while ((line = Console.ReadLine()) != null) {
                            string command = line;
                            editor.Invoke((Action)delegate {
                                if (command.StartsWith("below ")) {
                                    var cover = new IntPtr(long.Parse(command.Substring(6)));
                                    SetWindowPos(editor.Handle, cover, 0, 0, 0, 0, 0x13); // no resize, move or activation
                                }
                                else if (command == "minimize") editor.WindowState = FormWindowState.Minimized;
                                else if (command == "restore") editor.WindowState = FormWindowState.Normal;
                            });
                            Console.WriteLine("ok");
                        }
                        editor.BeginInvoke((Action)editor.Close);
                    });
                };
                Application.Run(editor);
            }
        }

        private static string ReadLine(Process child) {
            var read = child.StandardOutput.ReadLineAsync();
            var clock = Stopwatch.StartNew();
            while (!read.IsCompleted && clock.ElapsedMilliseconds < 8000) {
                Application.DoEvents();
                Thread.Sleep(5);
            }
            if (!read.IsCompleted) throw new TimeoutException("No response from the test editor.");
            return read.GetAwaiter().GetResult();
        }

        private static void Command(Process child, string command) {
            child.StandardInput.WriteLine(command);
            if (ReadLine(child) != "ok") throw new InvalidOperationException("Test editor failed to " + command);
        }

        private static bool IsAbove(IntPtr window, IntPtr other) {
            for (var above = GetWindow(other, 3); above != IntPtr.Zero; above = GetWindow(above, 3))
                if (above == window) return true;
            return false;
        }

        private static void Require(bool condition, string failure) {
            if (!condition) throw new InvalidOperationException(failure);
        }

        public static void Run() {
            var info = new ProcessStartInfo(Application.ExecutablePath, "--editor") {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
            };
            using (var child = Process.Start(info)) {
                try {
                    var editor = new IntPtr(long.Parse(ReadLine(child)));
                    using (var note = new NoteWindow(null, "", false))
                    using (var connector = new ConnectorLine())
                    using (var cover = new FixtureWindow()) {
                        note.Attach(editor);
                        note.Bounds = new Rectangle(280, 180, 420, 310);
                        FloatHost.ShowNote(note);
                        var handle = note.Handle;
                        var bounds = Native.Bounds(handle);
                        connector.Connect(new[] { new ConnectorStroke(Color.DeepSkyBlue,
                            new[] { new Point(bounds.Left - 60, bounds.Top + 30), new Point(bounds.Left, bounds.Top + 30) }) }, editor);
                        cover.Bounds = bounds;
                        cover.Show();
                        Native.ShowAndRaise(cover.Handle);
                        Require(IsAbove(cover.Handle, handle) && IsAbove(cover.Handle, connector.Handle),
                            "Another window must be able to cover the note and connector.");
                        Command(child, "below " + cover.Handle.ToInt64());
                        cover.Hide();
                        Require(note.IsDisplayed && IsAbove(handle, editor),
                            "The editor covered its open note after raising itself.");
                        Require(GetWindow(handle, 4) == editor, "The native note must belong to the external editor.");
                        Require(GetWindow(connector.Handle, 4) == editor && IsAbove(connector.Handle, editor),
                            "The connector must stay above the same external editor.");
                        connector.Connect(new ConnectorStroke[0], editor);
                        Require((GetWindowLong(handle, -20) & 8) == 0, "The note must use the ordinary window band.");
                        Command(child, "minimize");
                        Require(note.IsDisplayed, "Minimizing the editor hid a visible note.");
                        Native.SetViewportVisibility(handle, editor, false);
                        Command(child, "restore");
                        Require(!note.IsDisplayed, "Restoring the editor exposed an offscreen selection.");
                        FloatHost.ShowNote(note);
                        Require(note.IsDisplayed && IsAbove(handle, editor) && Native.Bounds(handle) == bounds,
                            "Clicking the marker must reveal the same note at its previous position.");
                    }
                    Console.WriteLine("Cross-process note and connector stacking, other-app coverage, minimize and marker reopening passed.");
                } finally {
                    child.StandardInput.Close();
                    if (!child.WaitForExit(3000)) child.Kill();
                }
            }
        }
    }
}
