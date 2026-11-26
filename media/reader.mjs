import * as monaco from 'monaco-editor/editor/editor.main.js';

const vscode = acquireVsCodeApi();
const stage = document.getElementById('reader-stage');
const canvas = document.getElementById('reader-editor');
const cardsLayer = document.getElementById('reader-cards');
const connections = document.getElementById('reader-connections');
const status = document.getElementById('edit-status');
const notice = document.getElementById('reader-notice');
const svg = 'http://www.w3.org/2000/svg';
const cards = new Map();
const requests = new Map();

let source;
let model;
let baseText = '';
let pending;
let conflict;
let quiet = false;
let focused;
let markerData = [];
let diagnosticData = [];
let messageId = 0;
let zOrder = 0;
let paintRequested = false;
let noticeTimeout;
const afterSync = [];

let workerUrl;
globalThis.MonacoEnvironment = {
  async getWorker() {
    workerUrl ??= fetch(document.body.dataset.worker).then(async (response) => {
      if (!response.ok) throw new Error('CodeNote editor worker could not be loaded');
      const blob = await response.blob();
      return URL.createObjectURL(new Blob([blob], { type: 'text/javascript' }));
    });
    return new Worker(await workerUrl);
  }
};

function post(type, details = {}) {
  vscode.postMessage({ type, ...details });
}

function theme() {
  const css = getComputedStyle(document.body);
  const colors = {};
  for (const name of ['editor.background', 'editor.foreground', 'editorLineNumber.foreground',
    'editorLineNumber.activeForeground', 'editorCursor.foreground', 'editor.selectionBackground',
    'editor.inactiveSelectionBackground', 'editor.lineHighlightBackground', 'editorIndentGuide.background',
    'editorWhitespace.foreground', 'editor.findMatchBackground', 'editor.findMatchHighlightBackground']) {
    let value = css.getPropertyValue('--vscode-' + name.replaceAll('.', '-')).trim();
    if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4})$/i.test(value)) {
      value = '#' + [...value.slice(1)].map((channel) => channel + channel).join('');
    }
    if (/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) colors[name] = value;
  }
  const base = document.body.classList.contains('vscode-high-contrast-light') ? 'hc-light' :
    document.body.classList.contains('vscode-high-contrast') ? 'hc-black' :
    document.body.classList.contains('vscode-light') ? 'vs' : 'vs-dark';
  monaco.editor.defineTheme('codenote-vscode', { base, inherit: true, rules: [], colors });
  monaco.editor.setTheme('codenote-vscode');
}

theme();
const editor = monaco.editor.create(canvas, {
  model: null, theme: 'codenote-vscode', automaticLayout: true, glyphMargin: true,
  ariaLabel: 'C 源码编辑器', wordWrap: 'off'
});
const marks = editor.createDecorationsCollection();
const activeRange = editor.createDecorationsCollection();

const toNative = (point) => ({ line: point.lineNumber - 1, character: point.column - 1 });
const toPosition = (point) => new monaco.Position(point.line + 1, point.character + 1);
const toRange = ({ start, end }) => monaco.Range.fromPositions(toPosition(start), toPosition(end));

function selection() {
  const selected = editor.getSelection();
  const cursor = editor.getPosition();
  if (!selected || !cursor) return undefined;
  return {
    range: { start: toNative(selected.getStartPosition()), end: toNative(selected.getEndPosition()) },
    position: toNative(cursor),
    topLine: (editor.getVisibleRanges()[0]?.startLineNumber ?? 1) - 1
  };
}

function notify(message, error = false) {
  clearTimeout(noticeTimeout);
  notice.textContent = message;
  notice.hidden = false;
  notice.classList.toggle('error', error);
  noticeTimeout = setTimeout(() => { notice.hidden = true; }, error ? 9500 : 4400);
}

function value() {
  return model?.getValue(monaco.editor.EndOfLinePreference.LF) ?? '';
}

function minimalChange(oldText, nextText) {
  let from = 0;
  while (from < oldText.length && from < nextText.length && oldText[from] === nextText[from]) from++;
  let suffix = 0;
  while (suffix < oldText.length - from && suffix < nextText.length - from &&
    oldText[oldText.length - suffix - 1] === nextText[nextText.length - suffix - 1]) suffix++;
  return { from, to: oldText.length - suffix, text: nextText.slice(from, nextText.length - suffix) };
}

function updateStatus() {
  status.textContent = conflict ? '源码有并行改动 · 当前草稿已保留' :
    pending || source?.dirty || value() !== baseText ? '未保存的源码' : '';
}

function flush() {
  updateStatus();
  if (!model || !source || pending || conflict) return;
  const text = value();
  if (text !== baseText) {
    const id = ++messageId;
    pending = { id, text };
    post('reader-edit', { id, version: source.version, change: minimalChange(baseText, text) });
    return;
  }
  for (const finish of afterSync.splice(0)) finish();
}

function synced(action) {
  if (conflict) {
    notify('源码有并行改动。可先复制当前草稿，再在原生编辑器里对照。', true);
    return;
  }
  afterSync.push(action);
  flush();
}

function applyOptions(options) {
  if (!options) return;
  editor.updateOptions(options);
  if (model) model.updateOptions({ tabSize: options.tabSize ?? 4, insertSpaces: options.insertSpaces !== false });
}

function showRange(range) {
  if (!range || !model) return;
  const target = model.validateRange(toRange(range));
  editor.setSelection(target);
  editor.revealRangeInCenterIfOutsideViewport(target);
}

function updateSource(next) {
  const current = value();
  if (!model) {
    // The Monaco C contribution uses the C++ grammar for C, without changing the saved file.
    const language = monaco.languages.getLanguages().some((item) => item.id === 'c') ? 'c' : 'cpp';
    model = monaco.editor.createModel(next.text, language, monaco.Uri.parse(next.uri));
    editor.setModel(model);
    source = next;
    baseText = next.text;
    applyOptions(next.options);
    if (next.start?.topLine !== undefined) {
      editor.setScrollTop(editor.getTopForLineNumber(Math.max(1, next.start.topLine + 1)));
    }
    if (next.start?.selection) editor.setSelection(model.validateRange(toRange(next.start.selection)));
    document.getElementById('reader-label').textContent = next.file;
    editor.focus();
  } else {
    const localDiffers = current !== baseText;
    if (localDiffers && next.text !== baseText && next.text !== current && next.text !== pending?.text) {
      conflict = true;
      pending = undefined;
      source = next;
      afterSync.length = 0;
      notify('源码有并行改动，当前草稿已保留。', true);
    } else if (!conflict) {
      if (localDiffers && next.text === baseText && pending) pending = undefined;
      if (pending?.text === next.text) pending = undefined;
      if (!localDiffers && current !== next.text) {
        const change = minimalChange(current, next.text);
        const start = model.getPositionAt(change.from);
        const end = model.getPositionAt(change.to);
        quiet = true;
        model.applyEdits([{ range: monaco.Range.fromPositions(start, end), text: change.text }]);
        quiet = false;
      }
      source = next;
      baseText = next.text;
      applyOptions(next.options);
    }
  }
  refreshMarkers();
  refreshDiagnostics();
  schedulePaint();
  flush();
}

function saveSource() {
  synced(() => post('reader-save', { version: source.version }));
}

function noteRequest(kind) {
  const where = selection();
  if (!where) return;
  if (kind === 'range' && editor.getSelection().isEmpty()) {
    notify('先在源码里选中要写笔记的代码。', true);
    return;
  }
  synced(() => post('reader-' + kind, where));
}

editor.onDidChangeModelContent(() => {
  if (!quiet) {
    refreshMarkers();
    schedulePaint();
    flush();
  }
});
editor.addAction({ id: 'codenote-save-source', label: '保存源码', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS], run: saveSource });
editor.addAction({ id: 'codenote-range-note', label: '添加或打开选区笔记', contextMenuGroupId: 'navigation',
  contextMenuOrder: 1.6, run: () => noteRequest('range') });
editor.addAction({ id: 'codenote-function-note', label: '添加或查看函数笔记', contextMenuGroupId: 'navigation',
  contextMenuOrder: 1.7, run: () => noteRequest('function') });
document.getElementById('add-range').addEventListener('click', () => noteRequest('range'));
document.getElementById('add-function').addEventListener('click', () => noteRequest('function'));
document.getElementById('open-native').addEventListener('click', () => {
  const current = selection();
  const open = () => post('reader-native', { selection: current?.range, topLine: current?.topLine });
  if (conflict) open();
  else synced(open);
});

function askLanguage(operation, position, trigger) {
  return new Promise((resolve) => {
    if (!source || !model || conflict) return resolve([]);
    const id = ++messageId;
    const timer = setTimeout(() => { requests.delete(id); resolve([]); }, 8000);
    requests.set(id, (result) => { clearTimeout(timer); resolve(result); });
    synced(() => {
      if (requests.has(id)) post('reader-language', { id, operation, position: toNative(position), trigger });
    });
  });
}

function parseLocations(values) {
  return values.map((item) => ({ uri: monaco.Uri.parse(item.uri), range: toRange(item.range) }));
}

const completionKinds = ['Text', 'Method', 'Function', 'Constructor', 'Field', 'Variable', 'Class', 'Interface',
  'Module', 'Property', 'Unit', 'Value', 'Enum', 'Keyword', 'Snippet', 'Color', 'File', 'Reference',
  'Folder', 'EnumMember', 'Constant', 'Struct', 'Event', 'Operator', 'TypeParameter'];
for (const language of ['c', 'cpp']) {
  monaco.languages.registerDefinitionProvider(language, {
    provideDefinition: async (_model, position) => parseLocations(await askLanguage('definition', position))
  });
  monaco.languages.registerReferenceProvider(language, {
    provideReferences: async (_model, position) => parseLocations(await askLanguage('references', position))
  });
  monaco.languages.registerHoverProvider(language, {
    provideHover: async (_model, position) => ({
      contents: (await askLanguage('hover', position)).map((item) => ({ value: item.value, isTrusted: false }))
    })
  });
  monaco.languages.registerCompletionItemProvider(language, {
    triggerCharacters: ['.', '>', ':'],
    async provideCompletionItems(activeModel, position, context) {
      const word = activeModel.getWordUntilPosition(position);
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      const items = await askLanguage('completion', position, context.triggerCharacter);
      return { suggestions: items.map((item) => ({
        label: item.label,
        insertText: item.insertText ?? item.label,
        detail: item.detail,
        documentation: item.documentation && { value: item.documentation, isTrusted: false },
        kind: monaco.languages.CompletionItemKind[completionKinds[item.kind]] ?? monaco.languages.CompletionItemKind.Text,
        insertTextRules: item.snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
        range
      })) };
    }
  });
}

monaco.editor.registerEditorOpener({
  openCodeEditor(_source, resource, target) {
    if (!target) return false;
    const selected = monaco.Range.isIRange(target) ? { start: toNative({ lineNumber: target.startLineNumber, column: target.startColumn }),
      end: toNative({ lineNumber: target.endLineNumber, column: target.endColumn }) } :
      { start: toNative(target), end: toNative(target) };
    if (resource.toString() === model?.uri.toString()) { showRange(selected); return true; }
    post('reader-goto', { uri: resource.toString(), range: selected });
    return true;
  }
});

function refreshDiagnostics() {
  if (!model) return;
  monaco.editor.setModelMarkers(model, 'vscode', diagnosticData.map((item) => ({
    ...toRange(item.range), message: item.message, source: item.source,
    severity: [monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning,
      monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][item.severity] ?? monaco.MarkerSeverity.Info
  })));
}

function verified(marker) {
  return source && marker && marker.revision === source.revision && !source.dirty && !conflict && value() === baseText;
}

function refreshMarkers() {
  if (!source || !model) return;
  const lines = new Set();
  marks.set(markerData.filter((item) => verified(item)).flatMap((item) => {
    const line = item.range.start.line + 1;
    if (lines.has(line)) return [];
    lines.add(line);
    return [{ range: new monaco.Range(line, 1, line, 1), options: {
      glyphMarginClassName: 'reader-note-glyph',
      glyphMarginHoverMessage: { value: '打开这一行的 CodeNote 笔记' }
    } }];
  }));
}
editor.onMouseDown((event) => {
  if (event.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
  const line = event.target.position?.lineNumber;
  const refs = markerData.filter((item) => verified(item) && item.range.start.line + 1 === line)
    .map(({ libraryId, noteId }) => ({ libraryId, noteId }));
  if (refs.length) post('reader-marker', { refs });
});

function createCard(key) {
  const frame = document.createElement('section');
  frame.className = 'reader-card';
  frame.dataset.card = key;
  frame.tabIndex = -1;
  frame.setAttribute('aria-label', '浮窗笔记');
  const handle = document.createElement('header');
  handle.className = 'reader-card-handle';
  const label = document.createElement('span');
  label.textContent = 'CodeNote';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '关闭';
  close.addEventListener('click', () => post('reader-close', { key }));
  handle.append(label, close);
  const localNotice = document.createElement('div');
  localNotice.className = 'reader-card-notice';
  localNotice.hidden = true;
  localNotice.setAttribute('role', 'status');
  const host = document.createElement('div');
  host.className = 'reader-card-body';
  frame.append(handle, localNotice, host);
  cardsLayer.append(frame);

  const card = { frame, x: 0, y: 0, key, tracked: editor.createDecorationsCollection(),
    surface: globalThis.createCodeNoteSurface(host, localNotice, (message) =>
      post('reader-card', { key, message, selection: selection()?.range })) };
  cards.set(key, card);
  const index = cards.size - 1;
  place(card, stage.clientWidth - frame.offsetWidth - 24 - index * 30, 55 + index * 39);
  frame.addEventListener('pointerdown', () => selectCard(key));
  frame.addEventListener('focusin', () => selectCard(key));
  let drag;
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    handle.setPointerCapture(event.pointerId);
    drag = { offsetX: event.clientX - card.x, offsetY: event.clientY - card.y };
    event.preventDefault();
  });
  handle.addEventListener('pointermove', (event) => {
    if (!drag || !handle.hasPointerCapture(event.pointerId)) return;
    place(card, event.clientX - drag.offsetX, event.clientY - drag.offsetY);
  });
  handle.addEventListener('lostpointercapture', () => { drag = undefined; });
  return card;
}

function place(card, x, y) {
  card.x = Math.max(5, Math.min(x, stage.clientWidth - card.frame.offsetWidth - 5));
  card.y = Math.max(5, Math.min(y, stage.clientHeight - card.frame.offsetHeight - 5));
  card.frame.style.left = card.x + 'px';
  card.frame.style.top = card.y + 'px';
  schedulePaint();
}

function selectCard(key) {
  const card = cards.get(key);
  if (!card) return;
  if (focused !== key) card.frame.style.zIndex = String(++zOrder);
  focused = key;
  for (const item of cards.values()) item.frame.classList.toggle('selected', item.key === key);
  schedulePaint();
}

function noteAnchor(card) {
  const original = card.anchor;
  const anchor = original?.file === source?.file ? original : card.presentation;
  if (!anchor || anchor.file !== source?.file || conflict) {
    if (card.anchorKey) { card.tracked.clear(); card.anchorKey = undefined; }
    return undefined;
  }
  const key = anchor.sourceRevision + ':' + JSON.stringify(anchor.range);
  if (verified({ revision: anchor.sourceRevision })) {
    const range = model.validateRange(toRange(anchor.range));
    if (card.anchorKey !== key || !card.tracked.getRange(0)?.equalsRange(range)) {
      card.anchorKey = key;
      card.anchorText = model.getValueInRange(range);
      card.tracked.set([{ range, options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } }]);
    }
    return range;
  }
  const live = card.anchorKey === key && card.tracked.getRange(0);
  return live && model.getValueInRange(live) === card.anchorText ? live : undefined;
}

function schedulePaint() {
  if (paintRequested) return;
  paintRequested = true;
  requestAnimationFrame(() => {
    paintRequested = false;
    drawArrows();
  });
}

function drawArrows() {
  const shape = [];
  if (!model || !source) return;
  const active = cards.get(focused);
  const activeAnchor = active && noteAnchor(active);
  activeRange.set(activeAnchor ? [{
    range: activeAnchor,
    options: { inlineClassName: 'reader-source-selected', showIfCollapsed: true }
  }] : []);
  for (const card of cards.values()) {
    const range = noteAnchor(card);
    if (!range) continue;
    const text = editor.getScrolledVisiblePosition(range.getStartPosition());
    if (!text || text.top + text.height < 0 || text.top > stage.clientHeight) continue;
    const y = Math.max(4, Math.min(stage.clientHeight - 4, text.top + text.height * .5));
    const end = range.startLineNumber === range.endLineNumber ? editor.getScrolledVisiblePosition(range.getEndPosition()) : undefined;
    const targetX = card.x > text.left && end && end.left < card.x ? end.left + 3 : text.left - 3;
    const x = Math.max(4, Math.min(stage.clientWidth - 4, targetX));
    const width = card.frame.offsetWidth;
    const height = card.frame.offsetHeight;
    const sideX = x <= card.x + width / 2 ? card.x : card.x + width;
    const sideY = Math.max(card.y + 12, Math.min(card.y + height - 12, y));
    const path = document.createElementNS(svg, 'path');
    path.setAttribute('d', 'M ' + sideX + ' ' + sideY + ' C ' + ((sideX + x) / 2) + ' ' + sideY + ' ' +
      ((sideX + x) / 2) + ' ' + y + ' ' + x + ' ' + y);
    path.setAttribute('marker-end', 'url(#note-arrowhead)');
    path.setAttribute('class', card.key === focused ? 'reader-arrow active' : 'reader-arrow');
    shape.push(path);
  }
  connections.replaceChildren(...shape);
}

editor.onDidScrollChange(schedulePaint);
editor.onDidLayoutChange(schedulePaint);
new ResizeObserver(() => {
  for (const card of cards.values()) place(card, card.x, card.y);
  schedulePaint();
}).observe(stage);

window.addEventListener('message', ({ data }) => {
  switch (data.type) {
    case 'reader-source':
      updateSource(data);
      break;
    case 'reader-ack':
      if (pending?.id === data.id) {
        baseText = pending.text;
        pending = undefined;
        source.version = data.version;
        source.dirty = data.dirty;
        flush();
      }
      break;
    case 'reader-options':
      applyOptions(data.options);
      break;
    case 'reader-theme':
      theme();
      break;
    case 'reader-diagnostics':
      diagnosticData = data.diagnostics;
      refreshDiagnostics();
      break;
    case 'reader-markers':
      markerData = data.markers;
      refreshMarkers();
      schedulePaint();
      break;
    case 'reader-notice':
      notify(data.message, data.error);
      break;
    case 'reader-reveal':
      showRange(data.range);
      break;
    case 'reader-result': {
      const resolve = requests.get(data.id);
      requests.delete(data.id);
      resolve?.(data.value);
      break;
    }
    case 'reader-card': {
      const card = cards.get(data.key) ?? createCard(data.key);
      card.presentation = data.presentation;
      if (data.message.type === 'state' && data.message.main) {
        card.anchor = data.message.main.anchor;
        card.frame.setAttribute('aria-label', data.message.main.title + ' · 浮窗笔记');
      }
      card.surface.receive(data.message);
      place(card, card.x, card.y);
      break;
    }
    case 'reader-focus':
      selectCard(data.key);
      break;
    case 'reader-remove':
      cards.get(data.key)?.tracked.clear();
      cards.get(data.key)?.frame.remove();
      cards.delete(data.key);
      if (data.next) selectCard(data.next);
      else { focused = undefined; schedulePaint(); }
      break;
  }
});
post('reader-ready');
