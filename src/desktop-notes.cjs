'use strict';

const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { NotePanel } = require('./panel.cjs');
const { refOf, refKey } = require('./core/workspace.cjs');
const { normalize, hash, linesOf, CodeNoteError } = require('./core/anchors.cjs');

const point = (line, character) => ({ line, character });
const editorRange = (range) => new vscode.Range(
  range.start.line, range.start.character, range.end.line, range.end.character
);

function codeTail(text, selected) {
  const { lines } = linesOf(text);
  const last = Math.min(lines.length - 1, selected.end.line - (selected.end.character === 0 ? 1 : 0));
  for (let line = selected.start.line; line <= last; line++) {
    const content = lines[line];
    const start = line === selected.start.line ? selected.start.character : 0;
    const end = line === selected.end.line ? selected.end.character : content.length;
    if (!content.slice(start, end).trim()) continue;
    const code = content.trimEnd();
    const tail = code.length;
    const lastCharacter = [...code].at(-1);
    return { line, tail, text: code.trimStart(), range: { start: point(line, tail - lastCharacter.length), end: point(line, tail) } };
  }
  return undefined;
}

class DesktopNotes {
  constructor(controller) {
    this.controller = controller;
    this.cards = new Map();
    this.active = undefined;
    this.markVersion = 0;
    this.documents = new WeakMap();
    this.highlight = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
    this.arrow = vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      after: {
        contentText: '←',
        color: new vscode.ThemeColor('editorLink.activeForeground'),
        margin: '0 0 0 .32em'
      }
    });
  }

  async send(operation, payload) {
    return vscode.commands.executeCommand('codenote.windows.' + operation, payload);
  }

  theme() {
    const kind = vscode.window.activeColorTheme.kind;
    return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
  }

  async open(workspace, request, presentation) {
    if (vscode.env.uiKind !== vscode.UIKind.Desktop) return false;
    const identity = request.note && refKey(refOf(request.note));
    const previous = [...this.cards.values()].find((item) =>
      item.workspace.root === workspace.root && identity && item.panel.main?.note && refKey(refOf(item.panel.main.note)) === identity);
    const key = previous?.key ?? randomUUID();
    const title = request.note?.title ?? (request.kind === 'function' ? request.target.name + '()' : path.basename(request.file));
    let available;
    const sourceTitle = path.basename(vscode.window.activeTextEditor?.document.uri.fsPath ?? presentation?.file ?? request.note?.source.file ?? request.target?.file ?? request.file);
    try { available = await this.send('open', { key, title, sourceTitle, theme: this.theme() }); }
    catch (error) { this.lastOpenError = error.message; return false; }
    if (!available) { this.lastOpenError = 'Windows companion returned unavailable'; return false; }

    let entry = previous;
    if (!entry) {
      const surface = {
        webview: { postMessage: (message) => this.send('update', { key, message }) },
        reveal: () => {},
        revealSource: (file, range) => this.controller.reveal(workspace, file, range),
        imageUri: async (file, extension) => {
          const stat = await fs.stat(file);
          if (stat.size > 12_000_000) return undefined;
          const data = await fs.readFile(file);
          return 'data:image/' + (extension === 'jpg' ? 'jpeg' : extension) + ';base64,' + data.toString('base64');
        },
        dispose: () => this.close(key)
      };
      entry = { key, workspace, panel: new NotePanel(this.controller.context, workspace, this.controller, surface) };
      this.cards.set(key, entry);
    }
    if (presentation) entry.presentation = presentation;
    await entry.panel.open(request);
    await this.select(key);
    return true;
  }

  clearDecorations() {
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(this.highlight, []);
      editor.setDecorations(this.arrow, []);
    }
  }

  async paint() {
    const current = this.active && this.cards.get(this.active);
    const generation = ++this.markVersion;
    let target;
    let endpoint;
    if (current?.panel.main) {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const location = current.panel.location(current.panel.main);
        const candidates = [location, current.presentation];
        let source = this.documents.get(editor.document);
        if (source?.version !== editor.document.version) {
          const text = normalize(editor.document.getText());
          source = { text, revision: hash(text), version: editor.document.version };
          this.documents.set(editor.document, source);
        }
        target = candidates.find((candidate) => candidate?.range &&
          path.relative(path.resolve(current.workspace.root, candidate.file), editor.document.uri.fsPath) === '' &&
          candidate.sourceRevision === source.revision);
        if (target) endpoint = codeTail(source.text, target.range);
      }
    }
    if (generation !== this.markVersion) return;
    this.clearDecorations();
    const editor = vscode.window.activeTextEditor;
    if (editor && target && endpoint) {
      editor.setDecorations(this.highlight, [editorRange(target.range)]);
      editor.setDecorations(this.arrow, [{ range: editorRange(endpoint.range), hoverMessage: 'CodeNote 笔记关联位置' }]);
    }
    if (current) {
      await this.send('anchor', { key: current.key, text: endpoint?.text ?? null }).catch(() => {});
    }
  }

  async select(key) {
    if (!this.cards.has(key)) return;
    const previous = this.active;
    this.active = key;
    if (previous && previous !== key) void this.send('anchor', { key: previous, text: null }).catch(() => {});
    await this.paint();
  }

  async close(key) {
    const entry = this.cards.get(key);
    if (!entry) return;
    entry.panel.disposed = true;
    this.cards.delete(key);
    await this.send('close', { key }).catch(() => {});
    if (this.active === key) {
      this.active = undefined;
      this.clearDecorations();
    }
  }

  async requestClose(entry) {
    const open = entry.panel.openDrafts().filter((draft) => entry.panel.dirty(draft));
    if (open.length) {
      const answer = await vscode.window.showWarningMessage('浮窗里还有未保存的笔记。', { modal: true },
        '保存并关闭', '放弃更改', '继续编辑');
      if (answer === '保存并关闭') {
        for (const draft of open) if (!await entry.panel.save(draft)) return;
      } else if (answer !== '放弃更改') return;
    }
    await this.close(entry.key);
  }

  async message(payload) {
    const entry = this.cards.get(payload?.key);
    if (!entry) return;
    const message = payload.message;
    if (message?.type === 'selected') return this.select(entry.key);
    if (message?.type === 'closed') {
      // A local helper that exited unexpectedly may still have an unsaved draft in the extension.
      if (entry.panel.openDrafts().some((draft) => entry.panel.dirty(draft))) {
        const panel = this.controller.panel(entry.workspace);
        for (const [key, draft] of entry.panel.drafts) panel.drafts.set(key, draft);
        for (const [key, draft] of entry.panel.tentative) panel.tentative.set(key, draft);
        panel.main = entry.panel.main;
        panel.child = entry.panel.child;
        await panel.state();
      }
      return this.close(entry.key);
    }
    entry.panel.queue = entry.panel.queue.then(async () => {
      if (message?.type === 'request-close') return this.requestClose(entry);
      if (message?.type === 'open-ref-note') {
        const note = await entry.workspace.get(message);
        return this.controller.openNote(entry.workspace, note);
      }
      await entry.panel.handle(message);
      if (message?.type === 'locate' || message?.type === 'rebind' || message?.type === 'save') await this.paint();
    }).catch((error) => entry.panel.report(error));
    return entry.panel.queue;
  }

  refresh() {
    for (const { panel } of this.cards.values()) {
      panel.queue = panel.queue.then(() => panel.refresh()).catch((error) => panel.report(error));
    }
    return Promise.all([...this.cards.values()].map(({ panel }) => panel.queue)).then(() => this.paint());
  }

  dispose() {
    for (const key of this.cards.keys()) void this.close(key);
    this.highlight.dispose();
    this.arrow.dispose();
  }
}

module.exports = { DesktopNotes, codeTail };
