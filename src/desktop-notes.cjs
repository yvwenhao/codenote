'use strict';

const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { NotePanel } = require('./panel.cjs');
const { refOf, refKey } = require('./core/workspace.cjs');
const { normalize, hash, linesOf, locate } = require('./core/anchors.cjs');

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
    this.timer = undefined;
    this.painted = undefined;
    this.disposed = false;
    this.documents = new WeakMap();
    this.highlight = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
    this.arrow = vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      after: {
        contentText: '←',
        color: new vscode.ThemeColor('editorInfo.foreground'),
        fontWeight: '600',
        margin: '0 0 0 .42em'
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
    if (vscode.env.uiKind !== vscode.UIKind.Desktop || this.disposed) return false;
    const openingEditor = vscode.window.activeTextEditor;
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
    entry.presentation = presentation;
    entry.editor = openingEditor;
    await entry.panel.open(request);
    this.select(key);
    return true;
  }

  clearDecorations() {
    const editor = this.painted?.editor;
    this.painted = undefined;
    if (!editor || !vscode.window.visibleTextEditors.includes(editor)) return;
    editor.setDecorations(this.highlight, []);
    editor.setDecorations(this.arrow, []);
  }

  schedulePaint() {
    if (this.disposed || this.timer || (!this.active && !this.painted)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.paint();
    }, 45);
  }

  sourceFor(document) {
    let source = this.documents.get(document);
    if (source?.version !== document.version) {
      const text = normalize(document.getText());
      source = { text, revision: hash(text), version: document.version };
      this.documents.set(document, source);
    }
    return source;
  }

  findPlacement(entry) {
    const draft = entry?.panel.main;
    if (!draft) return undefined;
    const note = entry.panel.location(draft);
    const visible = vscode.window.visibleTextEditors;
    const editors = new Set([vscode.window.activeTextEditor, entry.editor, ...visible]);
    const isFile = (editor, candidate) => candidate?.file &&
      path.relative(path.resolve(entry.workspace.root, candidate.file), editor.document.uri.fsPath) === '';
    for (const editor of editors) {
      if (!editor || !visible.includes(editor)) continue;
      const candidates = [entry.presentation, note].filter((candidate) => isFile(editor, candidate));
      if (!candidates.length) continue;
      const source = this.sourceFor(editor.document);
      const verified = candidates.find((candidate) => candidate.range && candidate.sourceRevision === source.revision);
      const fallback = !verified && draft.note?.anchor && isFile(editor, note) ? locate(draft.note.anchor, source.text) : undefined;
      const range = verified?.range ?? fallback?.range;
      if (!range) continue;
      const endpoint = codeTail(source.text, range);
      if (endpoint) return { editor, range, endpoint };
    }
    return undefined;
  }

  paint() {
    if (this.disposed) return;
    const next = this.findPlacement(this.cards.get(this.active));
    if (!next) { this.clearDecorations(); return; }
    const signature = JSON.stringify([next.range, next.endpoint.range]);
    if (this.painted?.editor === next.editor && this.painted.signature === signature) return;
    if (this.painted?.editor !== next.editor) this.clearDecorations();
    next.editor.setDecorations(this.highlight, [editorRange(next.range)]);
    next.editor.setDecorations(this.arrow, [{ range: editorRange(next.endpoint.range), hoverMessage: 'CodeNote 笔记关联位置' }]);
    this.painted = { ...next, signature };
  }

  select(key) {
    if (!this.cards.has(key)) return;
    this.active = key;
    this.paint();
  }

  async close(key) {
    const entry = this.cards.get(key);
    if (!entry) return;
    entry.panel.disposed = true;
    this.cards.delete(key);
    await this.send('close', { key }).catch(() => {});
    if (this.active === key) {
      this.active = undefined;
      if (!this.disposed) this.clearDecorations();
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
    const closing = message?.type === 'request-close';
    if (closing && entry.closeQueued) return;
    if (closing) entry.closeQueued = true;
    entry.panel.queue = entry.panel.queue.then(async () => {
      if (entry.panel.disposed) return;
      if (closing) return this.requestClose(entry);
      if (message?.type === 'open-ref-note') {
        const note = await entry.workspace.get(message);
        return this.controller.openNote(entry.workspace, note);
      }
      await entry.panel.handle(message);
      if (message?.type === 'rebind') entry.presentation = undefined;
      if (['locate', 'rebind', 'save'].includes(message?.type)) this.schedulePaint();
    }).catch((error) => entry.panel.report(error)).finally(() => {
      if (closing) entry.closeQueued = false;
    });
    return entry.panel.queue;
  }

  refresh() {
    const pending = [];
    for (const entry of this.cards.values()) {
      if (!entry.refreshQueued) {
        entry.refreshQueued = true;
        const { panel } = entry;
        panel.queue = panel.queue.then(() => {
          entry.refreshQueued = false;
          return panel.refresh();
        }).catch((error) => panel.report(error)).finally(() => this.schedulePaint());
      }
      pending.push(entry.panel.queue);
    }
    return Promise.all(pending);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.clearDecorations();
    for (const key of this.cards.keys()) void this.close(key);
    this.highlight.dispose();
    this.arrow.dispose();
  }
}

module.exports = { DesktopNotes, codeTail };
