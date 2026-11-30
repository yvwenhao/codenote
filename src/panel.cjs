'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { randomUUID, randomBytes } = require('node:crypto');
const { CodeNoteError } = require('./core/anchors.cjs');
const { refOf, refKey, functionLink } = require('./core/workspace.cjs');
const { functionReference, makeAsset, assetPath } = require('./core/storage.cjs');

const { assetPattern, draftPattern, parseMarkdown, renderMarkdown } = require('./markdown.cjs');

function sameSnapshot(left, right) {
  return left && right && left.revision === right.revision &&
    left.source.file === right.source.file && left.source.state === right.source.state &&
    left.source.sourceRevision === right.source.sourceRevision;
}

class NotePanel {
  constructor(context, workspace, controller, surface) {
    this.workspace = workspace;
    this.controller = controller;
    this.drafts = new Map();
    this.tentative = new Map();
    this.main = undefined;
    this.child = undefined;
    this.confirmation = undefined;
    this.disposed = false;
    this.queue = Promise.resolve();
    if (surface) {
      this.panel = surface;
      return;
    }
    this.panel = vscode.window.createWebviewPanel('codenote.editor', 'CodeNote',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media'), vscode.Uri.file(workspace.root)]
      });
    this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.svg');
    this.panel.webview.html = this.html(context.extensionUri);
    this.panel.webview.onDidReceiveMessage((message) => {
      this.queue = this.queue.then(() => this.handle(message)).catch((error) => this.report(error));
    });
    this.panel.onDidDispose(() => {
      this.disposed = true;
      controller.closedPanel(workspace.root);
    });
  }

  html(extensionUri) {
    const nonce = randomBytes(18).toString('base64');
    const webview = this.panel.webview;
    const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'panel.css'));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'panel.js'));
    return [
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src ' + webview.cspSource + ' data:; style-src ' +
        webview.cspSource + '; script-src \'nonce-' + nonce + '\';">',
      '<link rel="stylesheet" href="' + style + '"><title>CodeNote</title></head>',
      '<body><main id="notebook"><div id="notice" role="status" hidden></div><div id="workspace"></div></main>',
      '<script nonce="' + nonce + '" src="' + script + '"></script></body></html>'
    ].join('\n');
  }

  send(message) {
    if (!this.disposed) return this.panel.webview.postMessage(message);
  }

  report(error) {
    return this.send({ type: 'notice', message: error.message || String(error), error: true });
  }

  remember(draft) {
    this.drafts.set(draft.key, draft);
    return draft;
  }

  existing(note) {
    const previous = [...this.drafts.values()].find((entry) => entry.note && refKey(refOf(entry.note)) === refKey(refOf(note)));
    if (previous) {
      if (!this.dirty(previous)) this.adopt(previous, note);
      return previous;
    }
    return this.remember({
      key: randomUUID(), kind: note.kind, note, body: note.body, base: note.body,
      mode: note.empty ? 'edit' : 'read', assets: new Map()
    });
  }

  fresh(request) {
    const draft = this.remember({
      key: randomUUID(), kind: request.kind, request, body: '', base: '', mode: 'edit', assets: new Map()
    });
    if (request.kind === 'function') this.tentative.set(draft.key, draft);
    return draft;
  }

  adopt(draft, note, useBody = true) {
    draft.note = note;
    draft.base = note.body;
    if (useBody) draft.body = note.body;
    draft.request = undefined;
    draft.conflict = undefined;
    draft.sourceConflict = undefined;
  }

  dirty(draft) {
    return draft.body !== draft.base;
  }

  openDrafts() {
    return [this.main, ...(this.main?.attached ?? [])].filter(Boolean);
  }

  async open(request) {
    const next = request.note ? this.existing(request.note) : this.fresh(request);
    if (this.main?.key !== next.key) {
      const pending = this.openDrafts().filter((draft) => draft.key !== next.key && this.dirty(draft));
      if (pending.length) {
        const choice = await vscode.window.showWarningMessage('当前笔记有未保存的改动。', { modal: true }, '保存并切换', '继续编辑');
        if (choice !== '保存并切换') return;
        for (const draft of pending) {
          if (!await this.save(draft)) return;
        }
      }
      this.child = undefined;
      this.confirmation = undefined;
      this.main = next;
    }
    this.panel.title = 'CodeNote · ' + this.title(next);
    this.panel.reveal(this.panel.viewColumn, false);
    await this.state();
  }

  title(draft) {
    if (draft.kind === 'function') return (draft.note?.symbol.name ?? draft.request.target.name) + '()';
    const heading = draft.body.match(/^\s*#\s+(.+)/)?.[1]?.trim();
    return heading || draft.note?.title || path.basename(draft.request.file) + ' · 第 ' + (draft.request.range.start.line + 1) + ' 行';
  }

  location(draft) {
    if (draft.note) return draft.note.source;
    const item = draft.kind === 'function' ? draft.request.target : draft.request;
    return { file: item.file, range: item.range, state: 'ok', sourceRevision: item.sourceRevision };
  }

  async render(draft) {
    const images = new Map();
    const { tokens, images: sources } = parseMarkdown(draft.body);
    for (const src of sources) {
      const match = assetPattern.exec(src || '');
      if (!match) continue;
      const [, name, extension] = match;
      const staged = draft.assets.get(name);
      if (staged) {
        images.set(src, 'data:image/' + (extension === 'jpg' ? 'jpeg' : extension) + ';base64,' + staged.data.toString('base64'));
      } else if (draft.note) {
        const library = await this.workspace.libraryById(draft.note.libraryId);
        const file = await assetPath(library, name);
        if (file) {
          const image = this.panel.imageUri ? await this.panel.imageUri(file, extension) : this.panel.webview.asWebviewUri(vscode.Uri.file(file)).toString();
          if (image) images.set(src, image);
        }
      }
    }
    return renderMarkdown(tokens, images);
  }

  async description(draft, focusReading) {
    const location = this.location(draft);
    const range = location.range ?? location.candidate?.range ?? draft.note?.anchor.range;
    const library = draft.note?.library.root ??
      draft.request.libraryRoot ??
      this.controller.relative(this.workspace, await this.workspace.nearestRoot(location.file));
    return {
      key: draft.key, kind: draft.kind, title: this.title(draft), body: draft.body, mode: draft.mode,
      editVersion: draft.editVersion ?? 0,
      html: focusReading || draft.mode === 'read' ? await this.render(draft) : '',
      library, file: location.file,
      anchor: location.range && { file: location.file, range: location.range, sourceRevision: location.sourceRevision },
      line: range ? range.start.line + 1 : undefined,
      // A selection that stops at column 0 does not include that last line.
      endLine: range ? range.end.line + (range.end.character === 0 && range.end.line > range.start.line ? 0 : 1) : undefined,
      review: ['review', 'missing'].includes(location.state) ? location.reason : undefined,
      candidates: location.candidates?.length || 0,
      confirmable: Boolean(location.candidate?.text.trim()),
      conflict: draft.conflict && { reason: draft.conflict.reason, latest: draft.conflict.latest.body },
      sourceConflict: draft.sourceConflict,
      empty: draft.note?.empty,
      stored: Boolean(draft.note),
      dirty: this.dirty(draft)
    };
  }

  async state() {
    if (this.disposed || !this.main) return;
    const focusReading = Boolean(this.controller.focusReading);
    const main = await this.description(this.main, focusReading);
    const child = this.child && (this.child.draft ? { marker: this.child.marker, note: await this.description(this.child.draft, focusReading) } :
      { marker: this.child.marker, unavailable: this.child.unavailable });
    return this.send({ type: 'state', main, child, confirmation: this.confirmation, focusReading });
  }

  updatePresentation() {
    this.queue = this.queue.then(() => this.state()).catch((error) => this.report(error));
    return this.queue;
  }

  async openReference(href, marker) {
    if (!this.main) return;
    if (this.child?.marker === marker && this.child.href === href) {
      this.child = undefined;
      return this.state();
    }
    let draft;
    try {
      const persisted = functionReference(href);
      if (persisted) draft = this.existing(await this.workspace.get(persisted));
      else {
        const temporary = draftPattern.exec(href);
        if (temporary) draft = this.tentative.get(temporary[1]);
      }
    } catch (error) {
      if (error.code === 'LIBRARY_UNAVAILABLE' || error.code === 'NOTE_NOT_FOUND') {
        this.child = { marker, href, unavailable: error.message };
        return this.send({ type: 'unavailable', marker, message: error.message });
      }
      throw error;
    }
    if (!draft) throw new CodeNoteError('BAD_REFERENCE', '找不到这条函数引用。');
    (this.main.attached ??= new Set()).add(draft);
    this.child = { marker, href, draft };
    await this.state();
  }

  resolveTemporaryLink(draft) {
    const temporary = 'codenote:draft/' + draft.key;
    const permanent = 'codenote:fn/' + draft.note.libraryId + '/' + draft.note.id;
    for (const entry of this.drafts.values()) entry.body = entry.body.replaceAll(temporary, permanent);
    if (this.child?.href === temporary) this.child.href = permanent;
    this.send({ type: 'replaceLink', temporary, permanent });
  }

  async saveNew(draft) {
    const assets = [...draft.assets.values()];
    const request = draft.request;
    if (draft.kind === 'range') {
      await this.workspace.requireSource(request.file, request.sourceRevision);
      for (const match of draft.body.matchAll(/codenote:draft\/([0-9a-f-]{36})/g)) {
        const pending = this.tentative.get(match[1]);
        if (!pending) throw new CodeNoteError('BAD_REFERENCE', '有一处未完成的函数引用，请重新选择。');
        if (!pending.note) {
          const picked = pending.request;
          const stored = await this.workspace.ensureFunction(picked.target, { libraryRoot: picked.libraryRoot });
          this.adopt(pending, stored, false);
          if (picked.bind) await this.workspace.bindFunction({ here: picked.here, ref: refOf(stored) });
        }
        this.resolveTemporaryLink(pending);
      }
      return this.workspace.createRange({ ...request, body: draft.body, assets });
    }
    const note = await this.workspace.ensureFunction(request.target, { libraryRoot: request.libraryRoot, body: draft.body, assets });
    if (request.bind) await this.workspace.bindFunction({ here: request.here, ref: refOf(note) });
    return note;
  }

  async save(draft, merged = false) {
    if (!draft.body.trim()) {
      await this.report(new Error('请先写下笔记正文。'));
      return false;
    }
    try {
      const base = merged ? draft.conflict?.latest : draft.note;
      if (draft.sourceConflict) {
        await this.report(new Error('请先复核源码或重新关联，再保存。'));
        return false;
      }
      if (draft.conflict && !merged) {
        await this.showConflict(draft);
        return false;
      }
      if (draft.kind === 'range' && draft.note) await this.saveReferences(draft);
      const saved = base ? await this.workspace.update(refOf(base), {
        expectedRevision: base.revision,
        expectedSourceRevision: base.source.sourceRevision ?? null,
        body: draft.body,
        assets: [...draft.assets.values()]
      }) : await this.saveNew(draft);
      this.adopt(draft, saved);
      if (draft.kind === 'function') this.resolveTemporaryLink(draft);
      draft.assets.clear();
      this.controller.changed();
      this.send({ type: 'notice', message: '已保存到' + (saved.library.root === '.' ? '工作区库' : ' ' + saved.library.root) });
      await this.state();
      return true;
    } catch (error) {
      if (error.code === 'NOTE_CHANGED' && error.details?.latest) {
        draft.conflict = { latest: error.details.latest, reason: '磁盘版本已经更新，草稿可以在并排对比后手动合并。' };
        await this.state();
        await this.showConflict(draft);
      } else if (error.code === 'SOURCE_CHANGED') {
        if (error.details?.latest && draft.note?.revision === error.details.latest.revision) {
          draft.note = error.details.latest;
        }
        draft.sourceConflict = error.message;
        await this.state();
      } else {
        await this.report(error);
      }
      return false;
    }
  }

  async saveReferences(draft) {
    for (const match of draft.body.matchAll(/codenote:draft\/([0-9a-f-]{36})/g)) {
      const pending = this.tentative.get(match[1]);
      if (!pending) throw new CodeNoteError('BAD_REFERENCE', '有一处未完成的函数引用，请重新选择。');
      if (!pending.note) {
        const request = pending.request;
        const note = await this.workspace.ensureFunction(request.target, { libraryRoot: request.libraryRoot });
        this.adopt(pending, note, false);
        if (request.bind) await this.workspace.bindFunction({ here: request.here, ref: refOf(note) });
      }
      this.resolveTemporaryLink(pending);
    }
  }

  async showConflict(draft) {
    if (!draft.conflict?.latest) return;
    await this.controller.diff(draft.conflict.latest.body, draft.body, '笔记冲突 · 磁盘最新版 ↔ 当前草稿', '.md');
  }

  async verifyLocation(draft) {
    if (!draft.note) {
      const location = this.location(draft);
      await this.workspace.requireSource(location.file, location.sourceRevision);
      return location;
    }
    const latest = await this.workspace.get(refOf(draft.note));
    if (latest.revision !== draft.note.revision && this.dirty(draft)) {
      draft.conflict = { latest, reason: '笔记关联或正文已更新，当前草稿可以并排对比后手动合并。' };
      return latest.source;
    }
    if (this.dirty(draft)) draft.note = latest;
    else this.adopt(draft, latest);
    return draft.note.source;
  }

  async reviewSource(draft, explicitCandidate) {
    if (!explicitCandidate) await this.verifyLocation(draft);
    const note = draft.note;
    if (!note) return;
    const current = explicitCandidate?.text ?? note.source.candidate?.text ?? await this.controller.selectedText(this.workspace, note.source);
    await this.controller.diff(note.anchor.text, current ?? '', '源码快照 ↔ 当前候选 · ' + note.source.file, '.c');
  }

  async rebind(draft, candidate, selected) {
    const note = draft.note;
    if (!note && !draft.request) return;
    const selection = candidate && note?.source.candidate ? {
      file: note.source.file,
      range: note.source.candidate.range,
      sourceRevision: note.source.sourceRevision
    } : selected ?? await this.controller.currentSelection(this.workspace);
    if (!selection) return;
    if (note) {
      const saved = await this.workspace.rebind(refOf(note), { ...selection, expectedRevision: note.revision });
      this.adopt(draft, saved, false);
    } else if (draft.kind === 'range') {
      Object.assign(draft.request, selection);
      draft.sourceConflict = undefined;
    } else {
      throw new CodeNoteError('BAD_REBIND', '请从源码上的函数位置重新打开并选择目标。');
    }
    this.controller.changed();
    await this.state();
  }

  async insertReference(draft) {
    if (draft.kind !== 'range') return;
    const location = await this.verifyLocation(draft);
    const selected = await this.controller.pickReference(this.workspace, location);
    if (!selected) return;
    let link;
    if (selected.note) link = functionLink(selected.note);
    else {
      const pending = this.fresh(selected);
      (draft.attached ??= new Set()).add(pending);
      link = '[' + selected.target.name + '()](codenote:draft/' + pending.key + ')';
    }
    await this.send({ type: 'insert', key: draft.key, value: link });
  }

  async showDeletion(draft) {
    if (!draft.note || draft.note.empty) return;
    const report = draft.kind === 'function' ? await this.workspace.referenceReport(refOf(draft.note)) : {};
    this.confirmation = {
      key: draft.key, kind: draft.kind, title: this.title(draft), revision: draft.note.revision,
      hasDraft: this.dirty(draft), ...report
    };
    await this.state();
  }

  async deleteConfirmed(draft) {
    const confirmation = this.confirmation;
    if (!confirmation || confirmation.key !== draft.key || !draft.note) return;
    if (draft.kind === 'range') {
      const pending = [...(draft.attached ?? [])].filter((item) => item !== draft && this.dirty(item));
      if (pending.length) {
        const action = await vscode.window.showWarningMessage('这篇选区笔记里有未保存的函数笔记。',
          { modal: true }, '保存函数笔记后删除选区', '继续编辑');
        if (action !== '保存函数笔记后删除选区') return;
        for (const item of pending) if (!await this.save(item)) return;
      }
      await this.workspace.deleteRange(refOf(draft.note), { expectedRevision: confirmation.revision });
      this.confirmation = undefined;
      this.controller.changed();
      return this.rangeDeleted(draft);
    }
    const saved = await this.workspace.deleteFunction(refOf(draft.note), {
      expectedRevision: confirmation.revision, fingerprint: confirmation.fingerprint
    });
    this.adopt(draft, saved);
    draft.mode = 'read';
    this.confirmation = undefined;
    this.controller.changed();
    await this.state();
  }

  async rangeDeleted(draft) {
    this.drafts.delete(draft.key);
    if (this.main === draft) this.dispose();
    else await this.state();
  }

  async refresh() {
    if (this.disposed || !this.main) return;
    let updated = false;
    for (const draft of this.openDrafts()) {
      if (!draft.note) continue;
      try {
        const latest = await this.workspace.get(refOf(draft.note));
        const same = sameSnapshot(draft.note, latest);
        if (!this.dirty(draft)) {
          if (!same || draft.conflict || draft.sourceConflict) { this.adopt(draft, latest); updated = true; }
        } else if (latest.revision !== draft.note.revision) {
          if (!sameSnapshot(draft.conflict?.latest, latest)) {
            draft.conflict = { latest, reason: '磁盘版本已变化，当前草稿可以并排对比后手动合并。' };
            updated = true;
          }
        } else {
          if (draft.conflict) { draft.conflict = undefined; updated = true; }
          if (!same) {
            draft.note = latest;
            draft.sourceConflict = ['review', 'missing'].includes(latest.source.state) ? '关联源码变了，请复核当前位置。' : undefined;
            updated = true;
          } else if (draft.sourceConflict && ['ok', 'moved'].includes(latest.source.state)) {
            draft.sourceConflict = undefined;
            updated = true;
          }
        }
      } catch (error) {
        if (error.code !== 'LIBRARY_UNAVAILABLE' && error.code !== 'NOTE_NOT_FOUND') throw error;
        if (draft.sourceConflict !== error.message) { draft.sourceConflict = error.message; updated = true; }
      }
    }
    if (updated) await this.state();
  }

  async handle(message) {
    if (message.type === 'ready') return this.state();
    if (message.type === 'external') {
      const href = String(message.href);
      if (/^https?:\/\//i.test(href)) await vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }
    if (message.type === 'reference') return this.openReference(String(message.href), String(message.marker));
    if (message.type === 'collapse') {
      this.child = undefined;
      return this.state();
    }
    if (message.type === 'open-ref-note') {
      const ref = { libraryId: String(message.libraryId), noteId: String(message.noteId) };
      const note = await this.workspace.get(ref);
      await this.open({ note });
      if (message.line) await this.send({ type: 'highlightLine', key: this.main.key, line: Number(message.line) });
      return;
    }
    const draft = this.drafts.get(message.key);
    if (!draft) return;
    switch (message.type) {
      case 'edit':
        if (typeof message.body !== 'string') return;
        draft.body = message.body;
        if (Number.isSafeInteger(message.editVersion)) draft.editVersion = message.editVersion;
        if (this.controller.focusReading) return this.state();
        return;
      case 'mode':
        draft.mode = message.mode === 'read' ? 'read' : 'edit';
        if (draft === this.main && draft.mode === 'edit') this.child = undefined;
        return this.state();
      case 'save':
        return this.save(draft);
      case 'saveMerged':
        return this.save(draft, true);
      case 'diff-note':
        return this.showConflict(draft);
      case 'diff-source':
        return this.reviewSource(draft);
      case 'rebind':
        return this.rebind(draft, message.candidate, message.selection);
      case 'pick-candidate':
        return this.controller.pickReviewCandidate(this.workspace, draft, this);
      case 'locate': {
        const { range, file, candidate } = await this.verifyLocation(draft);
        await this.state();
        if (!range && !candidate) throw new CodeNoteError('NEEDS_REVIEW', '请查看差异或选择新的源码位置。');
        if (this.panel.revealSource) return this.panel.revealSource(file, range ?? candidate.range);
        return this.controller.reveal(this.workspace, file, range ?? candidate.range);
      }
      case 'insert-reference':
        return this.insertReference(draft);
      case 'paste-image': {
        if (typeof message.data !== 'string' || message.data.length > 16_000_000) throw new CodeNoteError('INVALID_ASSET', '图片超过 12 MB。');
        const asset = makeAsset(Buffer.from(message.data, 'base64'));
        draft.assets.set(asset.name, asset);
        return this.send({ type: 'insert', key: draft.key, value: '\n\n![截图](' + asset.relativePath + ')\n\n' });
      }
      case 'delete':
        return this.showDeletion(draft);
      case 'delete-confirm':
        return this.deleteConfirmed(draft);
      case 'cancel':
        this.confirmation = undefined;
        return this.state();
      case 'move':
        if (draft.note && !this.dirty(draft)) {
          const directory = await this.controller.pickLibrary(this.workspace, draft.note.source.file, '迁移到笔记库');
          if (directory !== undefined) {
            const moved = await this.workspace.moveNote(refOf(draft.note), { directory, expectedRevision: draft.note.revision });
            this.adopt(draft, moved);
            this.controller.changed();
            return this.state();
          }
        }
        return;
    }
  }

  dispose() {
    this.panel.dispose();
  }
}

module.exports = { NotePanel };
