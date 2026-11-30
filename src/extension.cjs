'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Workspace, cFile, refOf, refKey } = require('./core/workspace.cjs');
const { CodeNoteError, hash, normalize, offsetAt, linesOf } = require('./core/anchors.cjs');
const { relative, within, isInside } = require('./core/storage.cjs');
const { definitionTarget, occurrenceView } = require('./core/c-source.cjs');
const { NotePanel } = require('./panel.cjs');
const { DesktopNotes } = require('./desktop-notes.cjs');

const plainPosition = (position) => ({ line: position.line, character: position.character });
const plainRange = (range) => ({ start: plainPosition(range.start), end: plainPosition(range.end) });
const editorRange = (range) => new vscode.Range(
  range.start.line, range.start.character, range.end.line, range.end.character
);
const needsReview = (note) => ['review', 'missing'].includes(note.source.state);
const libraryName = (root) => root === '.' ? '工作区库' : root;

function lineSpan(range) {
  if (!range) return '';
  const start = range.start.line + 1;
  const end = range.end.line + (range.end.character === 0 && range.end.line > range.start.line ? 0 : 1);
  return end > start ? start + '–' + end : String(start);
}

class Controller {
  constructor(context) {
    this.context = context;
    this.workspaces = new Map();
    this.panels = new Map();
    this.desktop = new DesktopNotes(this);
    this.lastEditors = new Map();
    this.virtual = new Map();
    this.events = new vscode.EventEmitter();
    this.treeEvents = new vscode.EventEmitter();
    this.modeEvents = new vscode.EventEmitter();
    this.focusReading = context.workspaceState.get('focusReading', false);
    this.hideOffscreenNotes = context.workspaceState.get('hideOffscreenNotes', true);
    this.timer = undefined;

    const commands = {
      init: (uri) => this.init(uri),
      range: () => this.openRange(),
      'desktop.message': (payload) => this.desktop.message(payload),
      function: () => this.openFunction(),
      browse: () => vscode.commands.executeCommand('codenote.notes.focus'),
      review: () => this.pickNote('review'),
      focusReading: () => this.setFocusReading(true),
      editingMode: () => this.setFocusReading(false),
      toggleHideOffscreenNotes: () => this.toggleHideOffscreenNotes(),
      open: (folder, ref, markerUri) => this.openRef(folder, ref, markerUri),
      refresh: () => this.changed(true)
    };
    for (const [name, handler] of Object.entries(commands)) {
      context.subscriptions.push(vscode.commands.registerCommand('codenote.' + name, async (...args) => {
        try { return await handler(...args); }
        catch (error) {
          void vscode.window.showErrorMessage('CodeNote · ' + error.message);
          return undefined;
        }
      }));
    }
    context.subscriptions.push(
      this.events, this.treeEvents, this.modeEvents,
      vscode.workspace.registerTextDocumentContentProvider('codenote-diff', {
        provideTextDocumentContent: (uri) => this.virtual.get(uri.path)?.text ?? ''
      }),
      vscode.window.registerTreeDataProvider('codenote.notes', {
        onDidChangeTreeData: this.treeEvents.event,
        getChildren: (item) => this.treeChildren(item),
        getTreeItem: (item) => item
      }),
      vscode.window.registerTreeDataProvider('codenote.mode', {
        onDidChangeTreeData: this.modeEvents.event,
        getChildren: () => this.modeItems(),
        getTreeItem: (item) => item
      }),
      vscode.languages.registerCodeLensProvider([{ pattern: '**/*.c' }, { pattern: '**/*.h' }], {
        onDidChangeCodeLenses: this.events.event,
        provideCodeLenses: (document, token) => this.codeLenses(document, token)
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.recordEditor(editor);
        this.desktop.schedulePaint();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.desktop.schedulePaint()),
      vscode.window.onDidChangeTextEditorVisibleRanges(({ textEditor }) => this.desktop.scheduleAnchor(textEditor)),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (this.desktop.cards.size && vscode.window.visibleTextEditors.some((editor) => editor.document === document)) this.desktop.schedulePaint();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.changed(true)),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (cFile(doc.uri.fsPath) || /[\\/]\.code_note[\\/]/.test(doc.uri.fsPath)) this.changed();
      }),
      { dispose: () => {
        clearTimeout(this.timer);
        for (const panel of this.panels.values()) panel.dispose();
        this.desktop.dispose();
      } }
    );
    for (const pattern of ['**/*.{c,h}', '**/.code_note/**']) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      context.subscriptions.push(watcher, watcher.onDidChange(() => this.changed()),
        watcher.onDidCreate(() => this.changed(true)), watcher.onDidDelete(() => this.changed(true)));
    }
    this.recordEditor(vscode.window.activeTextEditor);
  }

  modeItems() {
    const modes = [
      ['编辑模式', false, 'codenote.editingMode', '浮窗显示工具栏，可以在阅读和 Markdown 编辑之间切换。'],
      ['专注阅读模式', true, 'codenote.focusReading', '所有浮窗只显示渲染后的正文。切回编辑模式会恢复各窗口原来的状态和草稿。']
    ].map(([label, reading, command, tooltip]) => {
      const item = new vscode.TreeItem(label);
      const selected = reading === this.focusReading;
      item.description = selected ? '当前' : undefined;
      item.iconPath = selected ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('textLink.foreground')) :
        new vscode.ThemeIcon('circle-large-outline');
      item.tooltip = tooltip;
      item.command = { title: label, command };
      return item;
    });
    const toggle = new vscode.TreeItem('选区滚出时隐藏浮窗');
    toggle.description = this.hideOffscreenNotes ? '已开启' : '已关闭';
    toggle.iconPath = new vscode.ThemeIcon(this.hideOffscreenNotes ? 'eye' : 'eye-closed');
    toggle.tooltip = '点击切换。选区完全滚出时隐藏笔记，滚回任意一行即在原位置显示。';
    toggle.command = { title: toggle.label, command: 'codenote.toggleHideOffscreenNotes' };
    return [...modes, toggle];
  }

  async toggleHideOffscreenNotes() {
    this.hideOffscreenNotes = !this.hideOffscreenNotes;
    this.modeEvents.fire();
    this.desktop.syncViewport();
    await this.context.workspaceState.update('hideOffscreenNotes', this.hideOffscreenNotes);
  }

  async setFocusReading(reading) {
    if (this.focusReading === reading) return;
    this.focusReading = reading;
    this.modeEvents.fire();
    const panels = [...this.panels.values(), ...Array.from(this.desktop.cards.values(), (entry) => entry.panel)];
    await Promise.all([
      this.context.workspaceState.update('focusReading', reading),
      ...panels.map((panel) => panel.updatePresentation())
    ]);
  }

  recordEditor(editor) {
    if (!editor || !cFile(editor.document.uri.fsPath)) return;
    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (folder) this.lastEditors.set(folder.uri.toString(), editor);
  }

  async workspaceFor(uri) {
    const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new CodeNoteError('NO_WORKSPACE', '请先打开包含 C 工程的目录。');
    let workspace = this.workspaces.get(folder.uri.toString());
    if (!workspace) {
      workspace = await Workspace.open(folder.uri.fsPath);
      this.workspaces.set(folder.uri.toString(), workspace);
    }
    return { folder, workspace };
  }

  relative(workspace, file) {
    return relative(workspace.root, file);
  }

  async currentSelection(workspace, editor = vscode.window.activeTextEditor) {
    if (!editor || !cFile(editor.document.uri.fsPath) || !isInside(workspace.root, editor.document.uri.fsPath)) {
      const sameWorkspace = [...this.workspaces.entries()].find(([, entry]) => entry.root === workspace.root);
      editor = sameWorkspace && this.lastEditors.get(sameWorkspace[0]);
    }
    if (!editor || editor.selection.isEmpty) throw new CodeNoteError('NO_SELECTION', '先在左侧 C 源码里选中要关联的代码。');
    const source = await workspace.readSource(editor.document.uri.fsPath);
    if (hash(normalize(editor.document.getText())) !== source.revision) {
      throw new CodeNoteError('UNSAVED_SOURCE', '请先保存源码，再记录对应的快照。');
    }
    return { file: source.file, range: plainRange(editor.selection), sourceRevision: source.revision };
  }

  panel(workspace) {
    const key = workspace.root;
    let panel = this.panels.get(key);
    if (!panel) {
      panel = new NotePanel(this.context, workspace, this);
      this.panels.set(key, panel);
    }
    return panel;
  }

  closedPanel(root) {
    this.panels.delete(root);
  }

  async init(uri) {
    const { workspace, folder } = await this.workspaceFor(uri);
    const library = await workspace.init(uri?.fsPath ?? folder.uri.fsPath);
    this.changed(true);
    void vscode.window.showInformationMessage((library.created ? '已初始化 ' : '笔记库已存在于 ') + library.path);
    return library;
  }

  async openInWindow(workspace, request, presentation) {
    if (await this.desktop.open(workspace, request, presentation)) return;
    await this.panel(workspace).open(request);
  }

  async openNote(workspace, note, markerUri) {
    const { file, range } = note.source;
    const editor = vscode.window.activeTextEditor;
    const markerIsVisible = range && markerUri && editor?.document.uri.toString() === markerUri.toString() &&
      path.relative(within(workspace.root, file), editor.document.uri.fsPath) === '' &&
      editor.visibleRanges.some((visible) => visible.contains(new vscode.Position(range.start.line, range.start.character)));
    if (range && !markerIsVisible) await this.reveal(workspace, file, range);
    return this.openInWindow(workspace, { note });
  }

  async rangeRequest(workspace, selection) {
    const existing = await workspace.exactRange(selection.file, selection.range);
    if (!existing.length) return { kind: 'range', ...selection };
    const note = existing.length === 1 ? existing[0] : await this.chooseExisting(existing, '打开这个选区的笔记');
    return note && { note };
  }

  async openRange() {
    const editor = vscode.window.activeTextEditor;
    const { workspace } = await this.workspaceFor(editor?.document.uri);
    const selection = await this.currentSelection(workspace, editor);
    const request = await this.rangeRequest(workspace, selection);
    if (request) return this.openInWindow(workspace, request, selection);
  }

  async openFunction() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) throw new CodeNoteError('NO_EDITOR', '先在 C 编辑器里选中函数名。');
    const { workspace } = await this.workspaceFor(editor.document.uri);
    const source = await workspace.readSource(editor.document.uri.fsPath);
    if (hash(normalize(editor.document.getText())) !== source.revision) {
      throw new CodeNoteError('UNSAVED_SOURCE', '请先保存源码，再关联函数笔记。');
    }
    let selection = { position: plainPosition(editor.selection.active) };
    if (!editor.selection.isEmpty) {
      const map = linesOf(source.text);
      const start = offsetAt(map, plainPosition(editor.selection.start));
      const end = offsetAt(map, plainPosition(editor.selection.end));
      const { parsed } = await workspace.parsedSource(source.file, source);
      const withinSelection = parsed.occurrences.filter((item) => item.start >= start && item.end <= end);
      const definitions = withinSelection.filter((item) => item.kind === 'definition');
      const matching = definitions.length ? definitions : withinSelection;
      if (matching.length === 1) selection = { position: occurrenceView(source, matching[0]).range.start };
    }
    const found = await workspace.resolveFunction(source.file, selection);
    const request = await this.chooseFunction(workspace, found);
    if (request) return this.openInWindow(workspace, request,
      { file: found.here.file, range: found.here.anchorRange, sourceRevision: found.here.sourceRevision });
  }

  async chooseExisting(notes, title) {
    if (!notes.length) return undefined;
    const items = notes.map((note) => ({
      label: (needsReview(note) ? '$(warning) ' : note.kind === 'function' ? '$(symbol-function) ' : '$(note) ') + note.title,
      description: libraryName(note.library.root),
      detail: note.source.file + (note.source.range ? ' · 第 ' + lineSpan(note.source.range) + ' 行' : ''), note
    }));
    return (await vscode.window.showQuickPick(items, { title, matchOnDetail: true }))?.note;
  }

  async pickLibrary(workspace, file, title = '选择函数笔记库') {
    const normalized = within(workspace.root, file);
    const nearest = relative(workspace.root, await workspace.nearestRoot(file));
    const { libraries } = await workspace.listLibraries();
    const available = new Set([nearest, '.', ...libraries.filter((library) => isInside(within(workspace.root, library.root), normalized))
      .map((library) => library.root)]);
    const items = [...available].map((directory) => ({
      label: '$(library) ' + (directory === '.' ? '工作区根目录' : directory),
      description: directory === nearest ? '最近的库' : '',
      detail: path.join(workspace.root, directory, '.code_note'), directory
    }));
    return (await vscode.window.showQuickPick(items, { title }))?.directory;
  }

  async existingNotesFor(workspace, refs) {
    const notes = [];
    for (const ref of refs) {
      try { notes.push(await workspace.get(ref)); }
      catch (error) { if (error.code !== 'LIBRARY_UNAVAILABLE' && error.code !== 'NOTE_NOT_FOUND') throw error; }
    }
    return notes;
  }

  async chooseFunction(workspace, found) {
    const existing = await this.existingNotesFor(workspace, found.existing);
    if (found.resolved && existing.length === 1) return { note: existing[0] };
    let target;
    if (found.resolved && found.candidates.length === 1 && !existing.length) {
      target = found.candidates[0];
    } else {
      const choices = [
        ...existing.map((note) => ({ label: '$(references) 使用已有 · ' + note.title, detail: note.source.file + ' · ' + libraryName(note.library.root), note })),
        ...found.candidates.map((candidate) => ({
          label: candidate.schema === 'manual' ? '$(add) 手动为 ' + candidate.name + '() 建笔记' : '$(symbol-function) 使用 ' + candidate.name + '() 的这个定义',
          detail: candidate.file + ':' + (candidate.range.start.line + 1), target: candidate
        }))
      ];
      const selected = await vscode.window.showQuickPick(choices, {
        title: '选择 ' + found.here.name + '() 的目标', matchOnDetail: true,
        placeHolder: 'C 工程含有多个候选时，请确认要关联的实现。'
      });
      if (!selected) return undefined;
      if (selected.note) {
        await workspace.bindFunction({ here: found.here, ref: refOf(selected.note) });
        this.changed();
        return { note: selected.note };
      }
      target = selected.target;
    }
    if (!target) return undefined;
    return this.newFunction(workspace, target, found.here, !found.resolved || target.schema === 'manual');
  }

  async newFunction(workspace, target, here, bind = false) {
    const duplicates = await workspace.existingForTarget(target);
    if (duplicates.length === 1) return { note: await workspace.get(refOf(duplicates[0].note)) };
    if (duplicates.length > 1) {
      const existing = await this.existingNotesFor(workspace, duplicates.map(({ note }) => refOf(note)));
      const note = await this.chooseExisting(existing, '选择同一个函数的已有笔记');
      return note && { note };
    }
    let libraryRoot;
    if (target.schema !== 'definition') {
      libraryRoot = await this.pickLibrary(workspace, target.file);
      if (libraryRoot === undefined) return undefined;
    }
    return { kind: 'function', target, here, bind, libraryRoot };
  }

  async pickReference(workspace, location) {
    const functions = await workspace.functionsInRange(location);
    if (!functions.length) {
      void vscode.window.showInformationMessage('这篇笔记的选区中没有函数。');
      return undefined;
    }
    const items = functions.map((item) => ({
      label: '$(symbol-function) ' + item.name + '()',
      description: item.count > 1 ? '选区内 ' + item.count + ' 次调用' :
        { definition: '定义', declaration: '声明', call: '调用' }[item.kind],
      detail: item.file + ':' + (item.range.start.line + 1),
      item
    }));
    const chosen = await vscode.window.showQuickPick(items, {
      title: '插入选区中的函数引用', placeHolder: '按函数名筛选当前选区', matchOnDetail: true
    });
    if (!chosen) return undefined;
    const { file, range, sourceRevision } = chosen.item;
    await workspace.requireSource(file, sourceRevision);
    const found = await workspace.resolveFunction(file, { position: range.start });
    if (found.here.sourceRevision !== sourceRevision) {
      throw new CodeNoteError('SOURCE_CHANGED', '选区源码刚发生变化，请重新选择函数。');
    }
    return this.chooseFunction(workspace, found);
  }

  async openRef(folderUri, ref, markerUri) {
    const { workspace } = await this.workspaceFor(folderUri);
    const note = await workspace.get(ref);
    await this.openNote(workspace, note, markerUri);
    return note;
  }

  async pickNote(status) {
    const { workspace } = await this.workspaceFor(vscode.window.activeTextEditor?.document.uri);
    const { notes } = await workspace.list({ status });
    if (!notes.length) {
      void vscode.window.showInformationMessage(status === 'review' ? '没有待复核的笔记。' : '这个工作区还没有笔记。');
      return;
    }
    const note = await this.chooseExisting(notes, '打开待复核笔记');
    if (note) await this.openNote(workspace, note);
  }

  async pickReviewCandidate(workspace, draft, panel) {
    const source = draft.note?.source;
    if (!source?.candidates.length) return;
    const picked = await vscode.window.showQuickPick(source.candidates.map((item) => ({
      label: '$(location) ' + source.file + ':' + (item.range.start.line + 1), detail: item.text.split('\n')[0], item
    })), { title: '选择原代码现在的位置' });
    if (!picked) return;
    const old = source.candidate;
    source.candidate = picked.item;
    try {
      await panel.reviewSource(draft, picked.item);
      const answer = await vscode.window.showInformationMessage('将笔记关联到这个候选位置？', { modal: true }, '确认关联');
      if (answer === '确认关联') await panel.rebind(draft, true);
    } finally { source.candidate = old; }
  }

  async selectedText(workspace, location) {
    if (!location.range) return '';
    const current = await workspace.readSource(location.file);
    const map = linesOf(current.text);
    return current.text.slice(offsetAt(map, location.range.start), offsetAt(map, location.range.end));
  }

  async reveal(workspace, file, range) {
    const source = await workspace.readSource(file);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(within(workspace.root, source.file)));
    const target = editorRange(range);
    const active = vscode.window.activeTextEditor;
    const editor = await vscode.window.showTextDocument(document, {
      viewColumn: active?.viewColumn ?? vscode.ViewColumn.Active, selection: target, preserveFocus: true
    });
    editor.selection = new vscode.Selection(target.start, target.end);
    editor.revealRange(target, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    this.recordEditor(editor);
    return editor;
  }

  async diff(left, right, title, suffix) {
    const id = randomUUID();
    const a = vscode.Uri.from({ scheme: 'codenote-diff', path: '/' + id + '/old' + suffix });
    const b = vscode.Uri.from({ scheme: 'codenote-diff', path: '/' + id + '/current' + suffix });
    this.virtual.set(a.path, { text: left });
    this.virtual.set(b.path, { text: right });
    while (this.virtual.size > 160) this.virtual.delete(this.virtual.keys().next().value);
    await vscode.commands.executeCommand('vscode.diff', a, b, 'CodeNote · ' + title);
  }

  async codeLenses(document, token) {
    if (!cFile(document.uri.fsPath) || document.isDirty) return [];
    try {
      const { folder, workspace } = await this.workspaceFor(document.uri);
      const { notes } = await workspace.list({ file: document.uri.fsPath });
      if (token?.isCancellationRequested) return [];
      const lenses = notes.filter((note) => note.source.range).map((note) => new vscode.CodeLens(editorRange(note.source.range), {
        title: (note.kind === 'function' ? '$(symbol-function) ' : '$(note) ') + note.title + ' · ' + libraryName(note.library.root),
        tooltip: '打开 CodeNote ' + (note.kind === 'function' ? '函数笔记' : '选区笔记') + ' · 第 ' + lineSpan(note.source.range) + ' 行',
        command: 'codenote.open', arguments: [folder.uri, refOf(note), document.uri]
      }));
      if (lenses.length) this.desktop.prepare();
      return lenses;
    } catch { return []; }
  }

  async treeChildren(item) {
    if (item?.children) return item.children;
    try {
      const result = [];
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const { workspace } = await this.workspaceFor(folder.uri);
        const { libraries } = await workspace.listLibraries();
        const { notes, issues } = await workspace.list();
        for (const library of libraries) {
          result.push(this.libraryNode(folder, workspace, library, notes.filter((note) => note.libraryId === library.id)));
        }
        for (const issue of issues.slice(0, 10)) {
          const node = new vscode.TreeItem(issue.message);
          node.description = issue.path || issue.noteId;
          node.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
          result.push(node);
        }
      }
      return result;
    } catch (error) {
      const node = new vscode.TreeItem(error.message);
      node.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('list.errorForeground'));
      return [node];
    }
  }

  libraryNode(folder, workspace, library, notes) {
    const scope = folder.uri.toString() + '|' + library.id;
    const node = new vscode.TreeItem(library.root === '.' ? folder.name : library.root, vscode.TreeItemCollapsibleState.Expanded);
    const pending = notes.filter(needsReview).length;
    node.id = 'library|' + scope;
    node.description = notes.length + ' 篇' + (pending ? ' · ' + pending + ' 待复核' : '');
    node.tooltip = library.path || path.join(workspace.root, library.root, '.code_note');
    node.iconPath = new vscode.ThemeIcon('library');
    const files = new Map();
    for (const note of notes) {
      const file = note.source.file ?? '';
      if (!files.has(file)) files.set(file, []);
      files.get(file).push(note);
    }
    node.children = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([file, entries]) => {
      const normalized = file.replaceAll('\\', '/');
      const fileNode = new vscode.TreeItem(path.posix.basename(normalized) || file, vscode.TreeItemCollapsibleState.Expanded);
      const directory = path.posix.dirname(normalized);
      fileNode.id = 'file|' + scope + '|' + file;
      fileNode.description = (directory === '.' ? '' : directory + ' · ') + entries.length + ' 篇';
      fileNode.tooltip = file;
      fileNode.iconPath = vscode.ThemeIcon.File;
      try { fileNode.resourceUri = vscode.Uri.file(within(workspace.root, file)); }
      catch { fileNode.iconPath = new vscode.ThemeIcon('file-code'); }
      const line = (note) => (note.source.range ?? note.anchor?.range)?.start.line ?? Number.MAX_SAFE_INTEGER;
      fileNode.children = entries.sort((a, b) => line(a) - line(b) || a.title.localeCompare(b.title))
        .map((note) => this.noteNode(folder, note));
      return fileNode;
    });
    return node;
  }

  noteNode(folder, note) {
    const pending = needsReview(note);
    const range = note.source.range ?? note.anchor?.range;
    const child = new vscode.TreeItem(note.title, vscode.TreeItemCollapsibleState.None);
    child.id = 'note|' + folder.uri.toString() + '|' + refKey(refOf(note));
    child.description = (pending ? '待复核' + (range ? ' · ' : '') : '') + (range ? '第 ' + lineSpan(range) + ' 行' : '');
    child.iconPath = pending ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground')) :
      note.kind === 'function' ? new vscode.ThemeIcon('symbol-function', new vscode.ThemeColor('symbolIcon.functionForeground')) :
        new vscode.ThemeIcon('note');
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown('**');
    tooltip.appendText(note.title);
    tooltip.appendMarkdown('**\n\n' + (note.kind === 'function' ? '$(symbol-function) 函数笔记' : '$(note) 选区笔记') + ' · ');
    tooltip.appendText(libraryName(note.library.root));
    tooltip.appendMarkdown('\n\n$(file) ');
    tooltip.appendText(note.source.file + (range ? ' · 第 ' + lineSpan(range) + ' 行' : ''));
    if (pending) {
      tooltip.appendMarkdown('\n\n$(warning) ');
      tooltip.appendText('待复核 · ' + (note.source.reason || '源码位置需要确认'));
    }
    child.tooltip = tooltip;
    child.contextValue = note.kind === 'function' ? 'codenote.functionNote' : 'codenote.rangeNote';
    child.command = { command: 'codenote.open', title: '打开笔记', arguments: [folder.uri, refOf(note)] };
    return child;
  }

  changed(invalidate = false) {
    if (invalidate) for (const workspace of this.workspaces.values()) workspace.invalidate();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.events.fire();
      this.treeEvents.fire();
      for (const panel of this.panels.values()) {
        panel.queue = panel.queue.then(() => panel.refresh()).catch((error) => panel.report(error));
      }
      if (this.desktop.cards.size) void this.desktop.refresh().catch((error) => vscode.window.showErrorMessage(error.message));
    }, 180);
  }
}

function activate(context) {
  const controller = new Controller(context);
  return { controller };
}

module.exports = { activate };
