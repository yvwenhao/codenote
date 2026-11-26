'use strict';

const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { NotePanel } = require('./panel.cjs');
const { refOf, refKey } = require('./core/workspace.cjs');
const { normalize, hash, linesOf, locate } = require('./core/anchors.cjs');
const { accents } = require('./note-markers.cjs');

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
    this.anchorTimer = undefined;
    this.painted = undefined;
    this.disposed = false;
    this.nextAccent = 0;
    this.documents = new WeakMap();
    this.highlight = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
  }

  async send(operation, payload) {
    return vscode.commands.executeCommand('codenote.windows.' + operation, payload);
  }

  prepare() {
    if (this.prepared || this.disposed || vscode.env.uiKind !== vscode.UIKind.Desktop) return;
    this.prepared = true;
    void this.send('prepare').catch(() => {});
  }

  theme() {
    const kind = vscode.window.activeColorTheme.kind;
    return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
  }

  accentIndex() {
    const taken = new Set([...this.cards.values()].map((entry) => entry.accent));
    for (let count = 0; count < accents.length; count++) {
      const index = this.nextAccent++ % accents.length;
      if (!taken.has(index)) return index;
    }
    return this.nextAccent++ % accents.length;
  }

  arrowType(accent) {
    return vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      after: {
        contentIconPath: vscode.Uri.joinPath(this.controller.context.extensionUri, 'dist', 'markers', accent + '.svg'),
        width: '26px', height: '16px', margin: '0 0 0 .55em'
      }
    });
  }

  async open(workspace, request, presentation) {
    if (vscode.env.uiKind !== vscode.UIKind.Desktop || this.disposed) return false;
    const openingEditor = vscode.window.activeTextEditor;
    const identity = request.note && refKey(refOf(request.note));
    let entry = identity && [...this.cards.values()].find((item) => {
      const note = item.panel.main?.note;
      return item.workspace.root === workspace.root && identity === (note ? refKey(refOf(note)) : item.identity);
    });
    if (entry?.opening) return entry.opening;
    if (!entry) {
      const key = randomUUID();
      const accent = this.accentIndex();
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
      entry = { key, identity, accent, arrow: this.arrowType(accent), workspace, panel: new NotePanel(this.controller.context, workspace, this.controller, surface) };
      this.cards.set(key, entry);
    }
    entry.presentation = presentation;
    entry.editor = openingEditor;
    const title = request.note?.title ?? (request.kind === 'function' ? request.target.name + '()' : path.basename(request.file));
    const sourceTitle = path.basename(openingEditor?.document.uri.fsPath ?? presentation?.file ?? request.note?.source.file ?? request.target?.file ?? request.file);
    entry.opening = this.showCard(entry, request, { key: entry.key, title, sourceTitle, theme: this.theme(), accent: accents[entry.accent] });
    try { return await entry.opening; }
    finally { entry.opening = undefined; }
  }

  async showCard(entry, request, details) {
    let available;
    this.lastOpenError = undefined;
    try { available = await this.send('open', details); }
    catch (error) { this.lastOpenError = error.message; }
    if (available === 'cancelled' || entry.panel.disposed) return true;
    if (!available) {
      this.lastOpenError ??= 'Windows companion returned unavailable';
      if (!entry.panel.main) await this.close(entry.key, false);
      return false;
    }
    const opening = entry.panel.queue.then(() => { if (!entry.panel.disposed) return entry.panel.open(request); });
    entry.panel.queue = opening.catch((error) => entry.panel.report(error));
    await opening;
    this.select(entry.key);
    return true;
  }

  clearDecorations() {
    const editor = this.painted?.editor;
    this.painted = undefined;
    if (!editor || !vscode.window.visibleTextEditors.includes(editor)) return;
    editor.setDecorations(this.highlight, []);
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
    const visible = vscode.window.visibleTextEditors;
    for (const entry of this.cards.values()) {
      const next = this.findPlacement(entry);
      const previous = entry.placement;
      if (previous && previous.editor !== next?.editor && visible.includes(previous.editor)) previous.editor.setDecorations(entry.arrow, []);
      if (next) {
        next.signature = JSON.stringify([next.range, next.endpoint.range]);
        if (previous?.editor !== next.editor || previous.signature !== next.signature) {
          next.editor.setDecorations(entry.arrow, [{ range: editorRange(next.endpoint.range), hoverMessage: 'CodeNote 笔记关联位置' }]);
        } else continue;
      }
      entry.placement = next;
      if (previous || next) this.scheduleAnchor();
    }
    const next = this.cards.get(this.active)?.placement;
    if (!next) { this.clearDecorations(); return; }
    if (this.painted?.editor === next.editor && this.painted.signature === next.signature) return;
    if (this.painted?.editor !== next.editor) this.clearDecorations();
    next.editor.setDecorations(this.highlight, [editorRange(next.range)]);
    this.painted = next;
  }

  scheduleAnchor(editor) {
    if (this.disposed || !this.cards.size || (editor && ![...this.cards.values()].some((entry) => entry.placement?.editor === editor))) return;
    clearTimeout(this.anchorTimer);
    this.anchorTimer = setTimeout(() => {
      if (this.disposed) return;
      for (const entry of this.cards.values()) {
        if (!entry.panel.main) continue;
        const placement = entry.placement;
        const line = placement?.endpoint.line;
        const ranges = placement?.editor.visibleRanges ?? [];
        const visible = ranges.some((range) => line >= range.start.line && line <= range.end.line);
        const signature = visible ? JSON.stringify([placement.signature, ranges.map((range) => [range.start.line, range.end.line])]) : '';
        if (entry.anchorSignature === signature && entry.anchorEditor === placement?.editor) continue;
        entry.anchorSignature = signature;
        entry.anchorEditor = placement?.editor;
        void this.send('anchor', { key: entry.key, visible }).catch(() => { entry.anchorSignature = undefined; });
      }
    }, 110);
  }

  select(key) {
    if (!this.cards.has(key)) return;
    this.active = key;
    this.paint();
    this.scheduleAnchor();
  }

  async close(key, notifyWindow = true) {
    const entry = this.cards.get(key);
    if (!entry) return;
    entry.panel.disposed = true;
    this.cards.delete(key);
    entry.arrow?.dispose();
    if (this.active === key) {
      this.active = undefined;
      if (!this.disposed) this.clearDecorations();
    }
    if (notifyWindow) await this.send('close', { key }).catch(() => {});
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
    clearTimeout(this.anchorTimer);
    this.clearDecorations();
    for (const key of this.cards.keys()) void this.close(key);
    this.highlight.dispose();
  }
}

module.exports = { DesktopNotes, codeTail };
