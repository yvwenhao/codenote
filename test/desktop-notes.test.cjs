'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { normalize, hash, capture, lineRange } = require('../src/core/anchors.cjs');

const wire = [];
const vscode = {
  env: { uiKind: 1 },
  UIKind: { Desktop: 1 },
  window: {
    activeTextEditor: undefined,
    visibleTextEditors: [],
    createTextEditorDecorationType: (options) => ({ options, dispose() {} })
  },
  commands: {
    executeCommand: async (...args) => { wire.push(args); }
  },
  ThemeColor: class { constructor(id) { this.id = id; } },
  Uri: { joinPath: (...parts) => parts.join('/') },
  DecorationRangeBehavior: { ClosedClosed: 1 },
  Range: class {
    constructor(a, b, c, d) { this.start = { line: a, character: b }; this.end = { line: c, character: d }; }
  }
};

const originalLoad = Module._load;
let DesktopNotes;
let NotePanel;
try {
  Module._load = function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
  };
  ({ DesktopNotes } = require('../src/desktop-notes.cjs'));
  ({ NotePanel } = require('../src/panel.cjs'));
} finally {
  Module._load = originalLoad;
}

test('the colored native arrow stays at the code tail and scroll notifications do not repaint it', async () => {
  const desktop = new DesktopNotes({ context: { extensionUri: 'extension' } });
  const root = path.resolve('project-for-test');
  const file = 'qspi.c';
  let text = 'void open(void) {\n    fcntl(fd, F_GETFD);  \n    fcntl(fd, F_SETFD);\n}\n';
  const document = { version: 1, getText: () => text, uri: { fsPath: path.join(root, file) } };
  const operations = [];
  const editor = { document, visibleRanges: [new vscode.Range(0, 0, 3, 1)],
    setDecorations: (type, ranges) => operations.push({ type, ranges }) };
  vscode.window.activeTextEditor = undefined;
  vscode.window.visibleTextEditors = [editor];
  wire.length = 0;
  const range = lineRange(text, 2, 3);
  const location = { file, range, sourceRevision: hash(normalize(text)) };
  const anchor = capture(file, text, range);
  const panel = { main: { note: { anchor } }, location: () => location };
  desktop.cards.set('note', { key: 'note', workspace: { root }, editor, panel, arrow: desktop.arrowType(0) });
  desktop.select('note');
  assert.equal(operations.length, 2);
  assert.match(operations[0].type.options.after.contentIconPath, /markers\/0\.svg$/);
  assert.equal(operations[0].type.options.after.width, '26px');
  assert.equal(operations[0].ranges[0].range.end.line, 1);
  assert.equal(operations[0].ranges[0].range.end.character, text.split('\n')[1].trimEnd().length);

  for (let index = 0; index < 120; index++) desktop.paint();
  assert.equal(operations.length, 2, 'unchanged decorations are not reapplied');
  for (let index = 0; index < 120; index++) desktop.scheduleAnchor(editor);
  await new Promise((resolve) => setTimeout(resolve, 170));
  assert.deepEqual(wire, [['codenote.windows.anchor', { key: 'note', visible: true, windowVisible: true }]], 'a scroll burst sends one visibility update');
  desktop.scheduleAnchor(editor);
  await new Promise((resolve) => setTimeout(resolve, 170));
  assert.equal(wire.length, 1, 'the same visible ranges do not trigger another sample');
  assert.equal(operations.length, 2);

  text = '// moved\n' + text;
  document.version++;
  desktop.paint();
  assert.equal(operations.length, 4);
  assert.equal(operations[2].ranges[0].range.end.line, 2, 'the original code moved one line');
  desktop.cards.clear();
  desktop.dispose();
  vscode.window.visibleTextEditors = [];
});

test('refresh bursts coalesce while a floating note operation is pending', async () => {
  const desktop = new DesktopNotes({});
  let unblock;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  let startRefresh;
  const started = new Promise((resolve) => { startRefresh = resolve; });
  let finishRefresh;
  const refreshing = new Promise((resolve) => { finishRefresh = resolve; });
  let refreshCount = 0;
  const panel = { queue: blocked, async refresh() {
    refreshCount++;
    startRefresh();
    await refreshing;
  } };
  desktop.cards.set('note', { key: 'note', panel });
  const attempts = Array.from({ length: 80 }, () => desktop.refresh());
  unblock();
  await started;
  const changesWhileReading = Array.from({ length: 80 }, () => desktop.refresh());
  assert.equal(refreshCount, 1);
  finishRefresh();
  await Promise.all([...attempts, ...changesWhileReading]);
  assert.equal(refreshCount, 2, 'changes during a snapshot trigger one additional read');
  desktop.cards.clear();
  desktop.dispose();
});

test('the anchor update includes all visible notes even when only one is selected', async () => {
  const desktop = new DesktopNotes({ hideOffscreenNotes: true });
  const editor = { visibleRanges: [new vscode.Range(3, 0, 9, 12)], setDecorations() {} };
  vscode.window.visibleTextEditors = [editor];
  const sent = [];
  desktop.send = async (operation, payload) => sent.push([operation, payload]);
  for (const [key, line] of [['orange', 4], ['blue', 7]]) {
    const range = new vscode.Range(line, 0, line, 12);
    desktop.cards.set(key, { key, panel: { main: {} }, placements: [{ editor, range, endpoint: { range }, signature: key }] });
  }
  desktop.active = 'orange';
  desktop.scheduleAnchor(editor);
  await new Promise((resolve) => setTimeout(resolve, 170));
  assert.deepEqual(sent, [
    ['anchor', { key: 'orange', visible: true, windowVisible: true }],
    ['anchor', { key: 'blue', visible: true, windowVisible: true }]
  ]);
  desktop.active = 'blue';
  editor.visibleRanges = [new vscode.Range(6, 0, 12, 12)];
  desktop.scheduleAnchor(editor);
  await new Promise((resolve) => setTimeout(resolve, 170));
  assert.deepEqual(sent.slice(2), [
    ['anchor', { key: 'orange', visible: false, windowVisible: false }],
    ['anchor', { key: 'blue', visible: true, windowVisible: true }]
  ]);
  desktop.cards.clear();
  desktop.dispose();
  vscode.window.visibleTextEditors = [];
});

test('a float follows the entire selection across split editors, tab changes and a live toggle', () => {
  const controller = { hideOffscreenNotes: true };
  const desktop = new DesktopNotes(controller);
  const root = path.resolve('viewport-workspace');
  const file = 'long.c';
  const text = Array.from({ length: 60 }, (_, i) => 'int value_' + i + ';').join('\n');
  const range = new vscode.Range(5, 0, 13, 0);
  const location = { file, range, sourceRevision: hash(text) };
  const document = { version: 1, getText: () => text, uri: { fsPath: path.join(root, file) } };
  const pane = (first, last) => ({ document, visibleRanges: [new vscode.Range(first, 0, last, 12)], setDecorations() {} });
  const left = pane(2, 6), right = pane(30, 40);
  vscode.window.visibleTextEditors = [left, right];
  vscode.window.activeTextEditor = left;
  const panel = { main: {}, location: () => location };
  const entry = { key: 'long', workspace: { root }, panel };
  desktop.cards.set(entry.key, entry);
  const updates = [];
  desktop.send = async (_, payload) => { updates.push([payload.visible, payload.windowVisible]); };
  desktop.paint();
  assert.deepEqual(updates, [[true, true]]);
  left.visibleRanges = [new vscode.Range(13, 0, 20, 12)];
  right.visibleRanges = [new vscode.Range(12, 0, 15, 12)];
  desktop.syncViewport();
  assert.equal(entry.placement.editor, right);
  assert.deepEqual(updates.at(-1), [false, true], 'the last selected line still shows the note without its arrow');
  right.visibleRanges = [new vscode.Range(0, 0, 4, 12), new vscode.Range(13, 0, 15, 12)];
  desktop.syncViewport();
  assert.deepEqual(updates.at(-1), [false, false], 'a folded gap and a selection ending at column zero have no overlap');
  controller.hideOffscreenNotes = false;
  desktop.syncViewport();
  assert.deepEqual(updates.at(-1), [false, true]);
  controller.hideOffscreenNotes = true;
  desktop.syncViewport();
  assert.deepEqual(updates.at(-1), [false, false]);
  right.visibleRanges = [new vscode.Range(4, 0, 9, 12)];
  desktop.syncViewport();
  assert.equal(entry.placement.editor, right);
  assert.deepEqual(updates.at(-1), [true, true]);
  right.visibleRanges = [];
  desktop.syncViewport();
  assert.deepEqual(updates.at(-1), [false, true], 'an editor awaiting layout does not hide the note');
  right.visibleRanges = [new vscode.Range(4, 0, 9, 12)];
  vscode.window.visibleTextEditors = [];
  desktop.paint();
  assert.deepEqual(updates.at(-1), [false, false], 'switching away from the source hides the open note');
  vscode.window.visibleTextEditors = [left, right];
  desktop.paint();
  assert.deepEqual(updates.at(-1), [true, true]);
  panel.location = () => ({ ...location, range: new vscode.Range(5, 0, 5, 4) });
  right.visibleRanges = [new vscode.Range(5, 4, 8, 12)];
  desktop.paint();
  assert.deepEqual(updates.at(-1), [false, false], 'seeing only the code tail of a wrapped line cannot keep the note open');
  right.visibleRanges = [new vscode.Range(4, 0, 5, 4)];
  desktop.syncViewport();
  assert.deepEqual(updates.at(-1), [false, true], 'the selected part of the wrapped line can be seen without its marker');
  panel.location = () => ({ file, state: 'review' });
  desktop.paint();
  assert.deepEqual(updates.at(-1), [false, true], 'a note with an unresolved source stays available to rebind');
  desktop.cards.clear();
  desktop.dispose();
  vscode.window.visibleTextEditors = [];
  vscode.window.activeTextEditor = undefined;
});

test('the same marker shares a pending window and closing it during startup handles both clicks', async () => {
  const desktop = new DesktopNotes({ context: { extensionUri: 'extension' } });
  desktop.theme = () => 'dark';
  const workspace = { root: path.resolve('project-for-test') };
  const request = { note: { id: 'note', libraryId: 'library', title: 'example', source: { file: 'qspi.c' } } };
  let resolveOpen;
  const events = [];
  desktop.send = (operation, data) => {
    events.push([operation, data.key]);
    if (operation === 'open') return new Promise((resolve) => { resolveOpen = resolve; });
    if (operation === 'close') resolveOpen('cancelled');
    return Promise.resolve(true);
  };
  const first = desktop.open(workspace, request);
  const second = desktop.open(workspace, request);
  assert.equal(desktop.cards.size, 1);
  const key = [...desktop.cards.keys()][0];
  await desktop.message({ key, message: { type: 'request-close' } });
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(events, [['open', key], ['close', key]]);
  assert.equal(desktop.cards.size, 0);
  desktop.dispose();
});

test('an unchanged note snapshot does not send another full window render', async () => {
  const note = { id: 'note', libraryId: 'library', kind: 'range', body: '# same', revision: 'body',
    source: { file: 'qspi.c', state: 'ok', sourceRevision: 'source-revision' } };
  let latest = note;
  const panel = new NotePanel({}, { get: async () => latest }, {}, {});
  panel.main = panel.existing(note);
  let emitted = 0;
  panel.state = async () => { emitted++; };
  for (let index = 0; index < 40; index++) await panel.refresh();
  assert.equal(emitted, 0);
  latest = { ...note, revision: 'new body', body: '# new' };
  await panel.refresh();
  assert.equal(panel.main.body, '# new');
  assert.equal(emitted, 1);
});
