'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { randomUUID, randomBytes } = require('node:crypto');
const { NotePanel } = require('./panel.cjs');
const { cFile, refOf, refKey } = require('./core/workspace.cjs');
const { CodeNoteError, normalize, hash, linesOf, positionAt } = require('./core/anchors.cjs');

const VIEW_TYPE = 'codenote.reader';
const pos = (p) => ({ line: p.line, character: p.character });
const rangeData = (r) => ({ start: pos(r.start), end: pos(r.end) });
const validRange = (range) => range?.start && range?.end;
const nativeRange = (range) => new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);

function selectionFromEditor(editor) {
  return editor ? { selection: rangeData(editor.selection), topLine: editor.visibleRanges[0]?.start.line } : undefined;
}

function actions(workspace, document, position) {
  return { file: path.relative(workspace.root, document.uri.fsPath).split(path.sep).join('/'), position };
}

class ReadingSession {
  constructor(controller, workspace, document, panel, start) {
    this.controller = controller;
    this.workspace = workspace;
    this.document = document;
    this.panel = panel;
    this.lastSelection = start?.selection;
    this.start = start;
    this.cards = new Map();
    this.queue = Promise.resolve();
    this.ready = false;
    this.closed = false;
    this.applying = false;
    this.focusedKey = undefined;
    this.disposables = [];
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(controller.context.extensionUri, 'media'),
        vscode.Uri.joinPath(controller.context.extensionUri, 'dist', 'reader'),
        vscode.Uri.file(workspace.root)
      ]
    };
    panel.webview.html = this.html();
    this.disposables.push(
      panel.webview.onDidReceiveMessage((message) => this.enqueue(() => this.handle(message))),
      vscode.workspace.onDidChangeTextDocument(({ document: changed }) => {
        if (changed.uri.toString() === this.document.uri.toString() && !this.applying && this.ready) {
          this.sendSource();
          if (!changed.isDirty) this.controller.changed();
        }
      }),
      vscode.workspace.onDidSaveTextDocument((saved) => {
        if (saved.uri.toString() === this.document.uri.toString() && this.ready) this.sendSource();
      }),
      vscode.workspace.onDidChangeConfiguration(({ affectsConfiguration }) => {
        if (affectsConfiguration('editor', document.uri)) this.send({ type: 'reader-options', options: this.options() });
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.send({ type: 'reader-theme' })),
      vscode.languages.onDidChangeDiagnostics((event) => {
        if (event.uris.some((uri) => uri.toString() === this.document.uri.toString())) this.sendDiagnostics();
      }),
      panel.onDidDispose(() => {
        this.closed = true;
        for (const disposable of this.disposables) disposable.dispose();
        this.controller.closedReading(this);
      })
    );
  }

  html() {
    const view = this.panel.webview;
    const ext = this.controller.context.extensionUri;
    const uri = (...parts) => String(view.asWebviewUri(vscode.Uri.joinPath(ext, ...parts)));
    const nonce = randomBytes(18).toString('base64');
    return [
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src ' +
        view.cspSource + ' data:; connect-src ' + view.cspSource + '; font-src ' + view.cspSource +
        ' data:; style-src ' + view.cspSource + ' \'unsafe-inline\'; worker-src blob:; script-src \'nonce-' + nonce + '\';">',
      '<link rel="stylesheet" href="' + uri('dist', 'reader', 'reader.css') + '">',
      '<link rel="stylesheet" href="' + uri('media', 'panel.css') + '">',
      '<link rel="stylesheet" href="' + uri('media', 'reader.css') + '">',
      '<title>CodeNote 源码阅读</title></head>',
      '<body data-worker="' + uri('dist', 'reader', 'reader.worker.js') + '">',
      '<header class="reader-bar">',
      '<span id="reader-label" class="reader-file"></span><span id="edit-status" class="muted" role="status"></span>',
      '<div class="reader-actions"><button type="button" id="add-range">选区笔记</button>',
      '<button type="button" id="add-function">函数笔记</button>',
      '<button type="button" id="open-native">原生编辑器</button></div>',
      '</header>',
      '<main id="reader-stage"><div id="reader-editor" aria-label="C 源码"></div>',
      '<svg id="reader-arrows" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs>',
      '<marker id="note-arrowhead" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">',
      '<path d="M 0 1 L 10 5 L 0 9 z" class="reader-arrowhead"/></marker></defs><g id="reader-connections"></g></svg>',
      '<div id="reader-cards" aria-label="浮窗笔记"></div><div id="reader-notice" role="status" hidden></div></main>',
      '<script nonce="' + nonce + '" src="' + uri('media', 'panel.js') + '"></script>',
      '<script nonce="' + nonce + '" src="' + uri('dist', 'reader', 'reader.js') + '"></script></body></html>'
    ].join('\n');
  }

  options() {
    const config = vscode.workspace.getConfiguration('editor', this.document);
    const indentation = config.get('tabSize');
    const options = {};
    for (const key of ['fontFamily', 'fontSize', 'fontWeight', 'fontLigatures', 'lineHeight', 'wordWrap',
      'lineNumbers', 'renderWhitespace', 'smoothScrolling', 'cursorStyle', 'cursorBlinking',
      'scrollBeyondLastLine', 'folding', 'bracketPairColorization', 'formatOnPaste', 'formatOnType']) {
      const value = config.get(key);
      if (value !== undefined) options[key] = value;
    }
    options.tabSize = typeof indentation === 'number' ? indentation : 4;
    options.insertSpaces = config.get('insertSpaces', true) !== false;
    options.minimap = { enabled: config.get('minimap.enabled', true) !== false };
    options.glyphMargin = true;
    options.automaticLayout = true;
    return options;
  }

  enqueue(fn) {
    this.queue = this.queue.then(() => !this.closed && fn()).catch((error) => this.notice(error.message, true));
    return this.queue;
  }

  send(message) {
    if (this.ready && !this.closed) return this.panel.webview.postMessage(message);
  }

  notice(message, error = false) {
    return this.send({ type: 'reader-notice', message, error });
  }

  sendSource() {
    const text = normalize(this.document.getText());
    return this.send({
      type: 'reader-source', uri: this.document.uri.toString(), file: this.file(), text,
      version: this.document.version, revision: hash(text), dirty: this.document.isDirty,
      options: this.options(), start: this.start
    });
  }

  sendDiagnostics() {
    return this.send({ type: 'reader-diagnostics', diagnostics: vscode.languages.getDiagnostics(this.document.uri)
      .slice(0, 600).map((diagnostic) => ({
        range: rangeData(diagnostic.range), message: diagnostic.message,
        severity: diagnostic.severity, source: diagnostic.source
      })) });
  }

  file() {
    return actions(this.workspace, this.document).file;
  }

  async selection(range) {
    if (!validRange(range)) throw new CodeNoteError('NO_SELECTION', '先在源码里选中要关联的代码。');
    const source = await this.workspace.readSource(this.document.uri.fsPath);
    if (source.revision !== hash(normalize(this.document.getText()))) {
      throw new CodeNoteError('UNSAVED_SOURCE', '请先保存源码，再记录源码快照。');
    }
    return { file: source.file, sourceRevision: source.revision, range };
  }

  async addCard(request, presentation) {
    const identity = request.note ? refKey(refOf(request.note)) : undefined;
    let card = [...this.cards.values()].find((item) =>
      identity && item.session.main?.note && refKey(refOf(item.session.main.note)) === identity);
    if (card) {
      if (presentation) card.presentation = presentation;
      await card.session.open(request);
    } else {
      const key = randomUUID();
      card = { key, presentation };
      const surface = {
        webview: {
          asWebviewUri: (uri) => this.panel.webview.asWebviewUri(uri),
          postMessage: (message) => this.sendCard(card, message)
        },
        viewColumn: this.panel.viewColumn,
        reveal: () => {},
        revealSource: (file, range) => this.revealSource(file, range),
        dispose: () => this.removeCard(key)
      };
      card.session = new NotePanel(this.controller.context, this.workspace, this.controller, surface);
      this.cards.set(key, card);
      await card.session.open(request);
    }
    this.focusedKey = card.key;
    await this.send({ type: 'reader-focus', key: card.key });
    return card;
  }

  sendCard(card, message) {
    return this.send({ type: 'reader-card', key: card.key, message, presentation: card.presentation });
  }

  async removeCard(key) {
    const card = this.cards.get(key);
    if (!card) return;
    card.session.disposed = true;
    this.cards.delete(key);
    if (this.focusedKey === key) this.focusedKey = [...this.cards.keys()].at(-1);
    await this.send({ type: 'reader-remove', key, next: this.focusedKey });
  }

  async closeCard(key) {
    const card = this.cards.get(key);
    if (!card) return;
    const drafts = card.session.openDrafts().filter((draft) => card.session.dirty(draft));
    if (drafts.length) {
      const choice = await vscode.window.showWarningMessage('浮窗里还有未保存的笔记。', { modal: true },
        '保存并关闭', '放弃更改', '继续编辑');
      if (choice === '保存并关闭') {
        for (const draft of drafts) if (!await card.session.save(draft)) return;
      } else if (choice !== '放弃更改') return;
    }
    return this.removeCard(key);
  }

  async refresh() {
    if (!this.ready) return;
    for (const card of this.cards.values()) await card.session.refresh();
    await this.sendMarkers();
  }

  async sendMarkers() {
    const { notes } = await this.workspace.list({ file: this.document.uri.fsPath });
    await this.send({
      type: 'reader-markers',
      markers: notes.filter((note) => note.source.range).map((note) => ({
        ...refOf(note), title: note.title, kind: note.kind, range: note.source.range, revision: note.source.sourceRevision
      }))
    });
  }

  async revealSource(file, range) {
    if (file === this.file()) return this.send({ type: 'reader-reveal', range });
    return this.controller.reveal(this.workspace, file, range);
  }

  async native(selection = this.lastSelection, topLine = this.start?.topLine) {
    this.lastSelection = selection;
    const position = validRange(selection) ? this.document.validateRange(nativeRange(selection)) : undefined;
    await vscode.commands.executeCommand('vscode.openWith', this.document.uri, 'default',
      { viewColumn: this.panel.viewColumn, selection: position });
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.toString() !== this.document.uri.toString()) return;
    if (Number.isInteger(topLine) && topLine < editor.document.lineCount) {
      const top = new vscode.Range(topLine, 0, topLine, 0);
      editor.revealRange(top, vscode.TextEditorRevealType.AtTop);
    }
    if (validRange(selection)) {
      const range = editor.document.validateRange(nativeRange(selection));
      editor.selection = new vscode.Selection(range.start, range.end);
    }
  }

  async applySource(message) {
    const old = normalize(this.document.getText());
    const { from, to, text } = message.change ?? {};
    if (this.document.version !== message.version || !Number.isInteger(from) || !Number.isInteger(to) ||
        from < 0 || to < from || to > old.length || typeof text !== 'string') {
      return this.sendSource();
    }
    const result = old.slice(0, from) + text + old.slice(to);
    if (Buffer.byteLength(result) > 8_000_000) return this.sendSource();
    const map = linesOf(old);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(this.document.uri, nativeRange({ start: positionAt(map, from), end: positionAt(map, to) }),
      this.document.eol === vscode.EndOfLine.CRLF ? text.replace(/\n/g, '\r\n') : text);
    this.applying = true;
    let applied;
    try { applied = await vscode.workspace.applyEdit(edit); }
    finally { this.applying = false; }
    if (!applied || normalize(this.document.getText()) !== result) return this.sendSource();
    return this.send({ type: 'reader-ack', id: message.id, version: this.document.version, dirty: this.document.isDirty });
  }

  async chooseMarker(refs) {
    const notes = await this.controller.existingNotesFor(this.workspace, refs);
    const note = notes.length > 1 ? await this.controller.chooseExisting(notes, '打开此行的笔记') : notes[0];
    if (note) await this.addCard({ note });
  }

  async language(message) {
    const p = message.position;
    if (!p || !Number.isInteger(p.line) || !Number.isInteger(p.character)) return [];
    const position = this.document.validatePosition(new vscode.Position(p.line, p.character));
    const doc = this.document.uri;
    if (message.operation === 'definition' || message.operation === 'references') {
      const command = message.operation === 'definition' ? 'vscode.executeDefinitionProvider' : 'vscode.executeReferenceProvider';
      const result = await vscode.commands.executeCommand(command, doc, position) ?? [];
      if (result.length || message.operation === 'references') {
        return result.map((location) => ({
          uri: (location.targetUri ?? location.uri).toString(),
          range: rangeData(location.targetSelectionRange ?? location.range)
        }));
      }
      try {
        const resolved = await this.workspace.resolveFunction(this.file(), { position: pos(position) });
        const item = resolved.resolved && resolved.candidates[0];
        if (item?.schema === 'definition') {
          return [{ uri: vscode.Uri.file(path.join(this.workspace.root, item.file)).toString(), range: item.range }];
        }
      } catch { /* an unavailable definition is represented by an empty result */ }
      return [];
    }
    if (message.operation === 'hover') {
      const result = await vscode.commands.executeCommand('vscode.executeHoverProvider', doc, position) ?? [];
      return result.slice(0, 6).flatMap((hover) => (hover.contents ?? []).map((value) => ({
        value: typeof value === 'string' ? value : value.value
      })).filter((item) => typeof item.value === 'string'));
    }
    if (message.operation === 'completion') {
      const result = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc, position,
        typeof message.trigger === 'string' && message.trigger.length === 1 ? message.trigger : undefined);
      return (result?.items ?? []).slice(0, 150).map((item) => ({
        label: typeof item.label === 'string' ? item.label : item.label.label,
        kind: item.kind,
        insertText: typeof item.insertText === 'string' ? item.insertText : item.insertText?.value,
        snippet: typeof item.insertText === 'object' && typeof item.insertText?.value === 'string',
        detail: item.detail,
        documentation: typeof item.documentation === 'string' ? item.documentation : item.documentation?.value
      }));
    }
    return [];
  }

  async goTo(message) {
    const uri = vscode.Uri.parse(String(message.uri));
    if (!['file', this.document.uri.scheme].includes(uri.scheme)) return;
    const selection = validRange(message.range) ? nativeRange(message.range) : undefined;
    if (uri.toString() === this.document.uri.toString()) return this.send({ type: 'reader-reveal', range: message.range });
    if (cFile(uri.fsPath) && vscode.workspace.getWorkspaceFolder(uri)) {
      return this.controller.openReading(uri, undefined, { selection: message.range, topLine: Math.max(0, message.range.start.line - 4) });
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    return vscode.window.showTextDocument(doc, { selection });
  }

  async handle(message) {
    switch (message.type) {
      case 'reader-ready':
        this.ready = true;
        await this.sendSource();
        this.sendDiagnostics();
        for (const card of this.cards.values()) await card.session.state();
        await this.sendMarkers();
        if (this.focusedKey) await this.send({ type: 'reader-focus', key: this.focusedKey });
        return;
      case 'reader-edit':
        return this.applySource(message);
      case 'reader-save':
        if (message.version !== this.document.version) return this.sendSource();
        await this.document.save();
        return this.sendSource();
      case 'reader-language':
        try { await this.send({ type: 'reader-result', id: message.id, value: await this.language(message) }); }
        catch { await this.send({ type: 'reader-result', id: message.id, value: [] }); }
        return;
      case 'reader-goto':
        return this.goTo(message);
      case 'reader-native':
        return this.native(message.selection, message.topLine);
      case 'reader-close':
        return this.closeCard(message.key);
      case 'reader-marker':
        return this.chooseMarker(message.refs);
      case 'reader-range': {
        const location = await this.selection(message.range);
        const request = await this.controller.rangeRequest(this.workspace, location);
        if (request) await this.addCard(request, location);
        return;
      }
      case 'reader-function': {
        const { file, sourceRevision } = await this.selection(message.range);
        const found = await this.workspace.resolveFunction(file, { position: message.position });
        if (found.here.sourceRevision !== sourceRevision) throw new CodeNoteError('SOURCE_CHANGED', '源码已变化，请重新定位函数。');
        const request = await this.controller.chooseFunction(this.workspace, found);
        if (request) await this.addCard(request, { file, range: found.here.anchorRange, sourceRevision });
        return;
      }
      case 'reader-card': {
        const card = this.cards.get(message.key);
        if (!card) return;
        const operation = message.message;
        if (operation.type === 'open-ref-note') {
          const note = await this.workspace.get(operation);
          if (note.source.file !== this.file()) return this.controller.openNote(this.workspace, note);
          const other = await this.addCard({ note });
          if (operation.line) await other.session.send({ type: 'highlightLine', key: other.session.main.key, line: operation.line });
          return;
        }
        if (operation.type === 'rebind' && !operation.candidate) {
          operation.selection = await this.selection(message.selection);
        }
        await card.session.handle(operation);
        return;
      }
    }
  }
}

module.exports = { VIEW_TYPE, ReadingSession, selectionFromEditor };
