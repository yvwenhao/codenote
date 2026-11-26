'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { normalize, hash, capture, lineRange } = require('../src/core/anchors.cjs');

const wire = [];
const vscode = {
  window: {
    activeTextEditor: undefined,
    visibleTextEditors: [],
    createTextEditorDecorationType: (options) => ({ options, dispose() {} })
  },
  commands: {
    executeCommand: async (...args) => { wire.push(args); }
  },
  ThemeColor: class { constructor(id) { this.id = id; } },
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

test('native arrow stays at the first selected code line tail when the floating window takes focus', () => {
  const desktop = new DesktopNotes({});
  const root = path.resolve('project-for-test');
  const file = 'qspi.c';
  let text = 'void open(void) {\n    fcntl(fd, F_GETFD);  \n    fcntl(fd, F_SETFD);\n}\n';
  const document = { version: 1, getText: () => text, uri: { fsPath: path.join(root, file) } };
  const operations = [];
  const editor = { document, setDecorations: (type, ranges) => operations.push({ type, ranges }) };
  vscode.window.activeTextEditor = undefined;
  vscode.window.visibleTextEditors = [editor];
  wire.length = 0;
  const range = lineRange(text, 2, 3);
  const location = { file, range, sourceRevision: hash(normalize(text)) };
  const anchor = capture(file, text, range);
  const panel = { main: { note: { anchor } }, location: () => location };
  desktop.cards.set('note', { key: 'note', workspace: { root }, editor, panel });
  desktop.select('note');
  assert.equal(operations.length, 2);
  assert.equal(operations[1].type.options.after.contentText, '←');
  assert.equal(operations[1].ranges[0].range.end.line, 1);
  assert.equal(operations[1].ranges[0].range.end.character, text.split('\n')[1].trimEnd().length);

  for (let index = 0; index < 120; index++) desktop.paint();
  assert.equal(operations.length, 2, 'unchanged decorations are not reapplied');
  assert.deepEqual(wire, [], 'painting does not send geometry across extension hosts');

  text = '// moved\n' + text;
  document.version++;
  desktop.paint();
  assert.equal(operations.length, 4);
  assert.equal(operations[3].ranges[0].range.end.line, 2, 'the original code moved one line');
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
