/* CodeNote Webview client. I/O and Markdown rendering run in the extension host. */
(() => {
  'use strict';
  function createSurface(host, notice, send) {
  const positions = new Map();
  const insertedAt = new Map();
  const editors = new Map();
  const drafts = new Map();
  const savedBodies = new Map();
  const histories = new Map();
  const viewScroll = new Map();
  let state;
  let suspendedFocus;
  let unavailable;
  let pendingHighlight;
  let noticeTimer;

  function element(tag, text, className) {
    const result = document.createElement(tag);
    if (text !== undefined) result.textContent = text;
    if (className) result.className = className;
    return result;
  }

  function post(type, details = {}) {
    send({ type, ...details });
  }

  function button(label, action, className) {
    const control = element('button', label, className);
    control.type = 'button';
    control.addEventListener('click', action);
    return control;
  }

  function action(draft, label, type, extra, className) {
    return button(label, () => post(type, { key: draft.key, ...extra }), className);
  }

  function notify(message, error) {
    clearTimeout(noticeTimer);
    notice.textContent = message;
    notice.hidden = false;
    notice.classList.toggle('error', Boolean(error));
    noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 11000 : 4200);
  }

  function cursor(field, key) {
    if (field) positions.set(key, { start: field.selectionStart, end: field.selectionEnd, scroll: field.scrollTop });
  }

  function update(draft, value) {
    draft.body = value;
    draft.dirty = value !== savedBodies.get(draft.key);
    draft.editVersion = (draft.editVersion ?? 0) + 1;
    post('edit', { key: draft.key, body: value, editVersion: draft.editVersion });
    const marker = editors.get(draft.key)?.closest('section')?.querySelector('.save-state');
    if (marker) marker.textContent = draft.dirty ? '未保存' : '';
  }

  function snapshot(field, body = field.value) {
    return { body, start: field.selectionStart, end: field.selectionEnd, scroll: field.scrollTop };
  }

  function keep(stack, entry) {
    stack.push(entry);
    let length = stack.reduce((total, item) => total + item.body.length, 0);
    while (stack.length > 1 && (stack.length > 64 || length > 4_000_000)) length -= stack.shift().body.length;
  }

  function edited(draft, field, before, type) {
    if (field.value === before.body) return;
    let history = histories.get(draft.key);
    if (!history) histories.set(draft.key, history = { undo: [], redo: [] });
    const now = Date.now();
    const consecutive = history.group?.type === type && now - history.group.time < 700;
    const typing = ['insertText', 'deleteContentBackward', 'deleteContentForward'].includes(type);
    const group = consecutive && (type === 'insertCompositionText' ||
      (typing && before.start === before.end && before.start === history.group.caret));
    if (!group) keep(history.undo, before);
    history.redo.length = 0;
    history.group = { type, time: now, caret: field.selectionEnd };
    cursor(field, draft.key);
    update(draft, field.value);
  }

  function restore(draft, field, redo) {
    const history = histories.get(draft.key);
    const previous = history?.[redo ? 'redo' : 'undo'].pop();
    if (!previous) return;
    keep(history[redo ? 'undo' : 'redo'], snapshot(field));
    history.group = undefined;
    field.value = previous.body;
    field.setSelectionRange(previous.start, previous.end);
    field.scrollTop = previous.scroll;
    cursor(field, draft.key);
    update(draft, field.value);
  }

  function encode(blob) {
    return blob.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 16384) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
      }
      return btoa(binary);
    });
  }

  function fieldFor(draft) {
    const label = element('label', draft.kind === 'range' ? '选区笔记正文' : '函数笔记正文', 'field');
    const field = element('textarea');
    field.value = draft.body;
    field.spellcheck = false;
    field.dataset.key = draft.key;
    field.maxLength = 2_000_000;
    field.rows = draft.kind === 'range' ? 12 : 8;
    field.placeholder = draft.kind === 'range' ? '写下这几行在这里做了什么' : '写下函数用法、参数和示例';
    for (const event of ['select', 'click', 'keyup', 'blur']) field.addEventListener(event, () => cursor(field, draft.key));
    let before;
    field.addEventListener('beforeinput', (event) => {
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        event.preventDefault();
        restore(draft, field, event.inputType === 'historyRedo');
        return;
      }
      before = snapshot(field);
    });
    field.addEventListener('input', (event) => {
      edited(draft, field, before ?? snapshot(field, draft.body), event.inputType);
      before = undefined;
    });
    field.addEventListener('keydown', (event) => {
      if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.isComposing) return;
      const key = event.key.toLowerCase();
      if (!['s', 'z', 'y'].includes(key)) return;
      event.preventDefault();
      if (key === 's') post('save', { key: draft.key });
      else restore(draft, field, key === 'y' || event.shiftKey);
    });
    field.addEventListener('paste', async (event) => {
      const item = Array.from(event.clipboardData?.items ?? []).find((entry) => entry.kind === 'file' && entry.type.startsWith('image/'));
      const image = item?.getAsFile();
      if (!image) return;
      event.preventDefault();
      if (image.size > 12_000_000) { notify('截图超过 12 MB。', true); return; }
      cursor(field, draft.key);
      insertedAt.set(draft.key, positions.get(draft.key));
      post('paste-image', { key: draft.key, data: await encode(image) });
    });
    label.append(field);
    editors.set(draft.key, field);
    return label;
  }

  function conflictView(draft) {
    const conflict = element('div', undefined, 'callout conflict');
    conflict.append(element('p', draft.conflict.reason));
    const sides = element('div', undefined, 'comparison');
    for (const [title, text] of [['磁盘最新版', draft.conflict.latest], ['当前草稿', draft.body]]) {
      const side = element('div', undefined, 'comparison-side');
      side.append(element('h3', title), element('pre', text));
      sides.append(side);
    }
    conflict.append(sides);
    const actions = element('div', undefined, 'actions');
    actions.append(action(draft, '打开差异', 'diff-note'));
    if (draft.mode === 'edit') actions.append(action(draft, '保存手动合并结果', 'saveMerged', {}, 'primary'));
    else actions.append(action(draft, '编辑合并结果', 'mode', { mode: 'edit' }, 'primary'));
    conflict.append(actions);
    return conflict;
  }

  function reviewView(draft) {
    const box = element('div', undefined, 'callout');
    box.append(element('p', draft.sourceConflict || '待复核 · ' + draft.review));
    const actions = element('div', undefined, 'actions');
    if (draft.stored) actions.append(action(draft, '查看源码差异', 'diff-source'));
    if (draft.confirmable) actions.append(action(draft, '确认候选位置', 'rebind', { candidate: true }));
    if (draft.candidates) actions.append(action(draft, '选择候选', 'pick-candidate'));
    actions.append(action(draft, '用当前源码选区重新关联', 'rebind'));
    box.append(actions);
    return box;
  }

  function preview(draft, reading) {
    const article = element('article', undefined, 'markdown');
    article.dataset.previewKey = draft.key;
    if (draft.html && draft.body.trim()) article.innerHTML = draft.html;
    else if (!reading) {
      article.append(element('p', draft.kind === 'function' ? '暂无函数笔记。' : '还没有笔记正文。', 'muted'));
      article.append(action(draft, '开始写', 'mode', { mode: 'edit' }, 'secondary'));
    }
    return article;
  }

  function drawEditor(draft, inline = false) {
    const section = element('section', undefined, inline ? 'inline-note' : 'document');
    section.dataset.key = draft.key;
    if (state.focusReading) {
      section.append(preview(draft, true));
      return section;
    }
    const heading = element('header', undefined, 'heading');
    const meta = element('div', undefined, 'metadata');
    meta.append(element('span', draft.kind === 'range' ? '选区笔记' : '函数笔记', 'scope ' + draft.kind),
      element('span', draft.library === '.' ? '工作区库' : draft.library, 'muted'));
    heading.append(meta, element(inline ? 'h3' : 'h1', draft.title));
    const location = draft.file + (draft.line ? ':' + draft.line + (draft.endLine > draft.line ? '–' + draft.endLine : '') : '');
    heading.append(action(draft, location, 'locate', {}, 'location'));
    if (inline) heading.append(button('收起', () => post('collapse'), 'collapse'));
    section.append(heading);

    const toolbar = element('div', undefined, 'toolbar');
    const modes = element('div', undefined, 'actions');
    for (const [label, mode] of [['阅读', 'read'], ['Markdown 编辑', 'edit']]) {
      const control = action(draft, label, 'mode', { mode }, 'mode');
      control.setAttribute('aria-pressed', String(draft.mode === mode));
      modes.append(control);
    }
    if (draft.kind === 'range' && draft.mode === 'edit') {
      modes.append(button('插入函数引用', () => {
        cursor(editors.get(draft.key), draft.key);
        insertedAt.set(draft.key, positions.get(draft.key));
        post('insert-reference', { key: draft.key });
      }, 'secondary'));
    }
    const controls = element('div', undefined, 'actions');
    const status = element('span', draft.dirty ? '未保存' : '', 'save-state muted');
    status.setAttribute('aria-live', 'polite');
    controls.append(status);
    if (draft.mode === 'edit' || draft.dirty) controls.append(action(draft, '保存', 'save', {}, 'primary'));
    if (draft.stored && !draft.empty) controls.append(action(draft, '删除笔记', 'delete', {}, 'danger'));
    toolbar.append(modes, controls);
    section.append(toolbar);
    if (draft.conflict) section.append(conflictView(draft));
    if (draft.sourceConflict || draft.review) section.append(reviewView(draft));
    section.append(draft.mode === 'edit' ? fieldFor(draft) : preview(draft, false));
    if (draft.stored && !draft.dirty && !draft.empty) {
      const manage = element('details', undefined, 'management');
      manage.append(element('summary', '管理笔记'));
      const actions = element('div', undefined, 'actions');
      actions.append(action(draft, '迁移到其他笔记库', 'move'));
      manage.append(actions);
      section.append(manage);
    }
    return section;
  }

  function deletionView(report) {
    const box = element('aside', undefined, 'callout deletion');
    box.setAttribute('role', 'dialog');
    const functionNote = report.kind === 'function';
    box.setAttribute('aria-label', functionNote ? '删除函数笔记前检查引用' : '删除选区笔记');
    box.append(element('h2', functionNote ? '删除函数笔记' : '删除选区笔记'));
    box.append(element('p', report.title));
    if (report.hasDraft) box.append(element('p', '当前有未保存的正文，确认删除会一起移除。', 'muted'));
    if (functionNote) {
      box.append(element('p', '已检查的笔记库 · ' + (report.libraries.map((library) => library.root).join('、') || '无')));
      box.append(element('p', report.references.length ? '点击可查看引用位置。' : '在本次检查范围内没有发现正文引用。'));
      if (report.issues.length) box.append(element('p', '部分库或文件无法读取。', 'muted'));
    } else box.append(element('p', '删除这篇笔记及其选区关联。'));
    const links = element('div', undefined, 'reference-list');
    for (const ref of report.references ?? []) {
      links.append(button(ref.title + ' · ' + ref.file + ' · 正文 ' + ref.line + ' 行', () => post('open-ref-note', ref)));
    }
    const actions = element('div', undefined, 'actions');
    actions.append(button('确认删除', () => post('delete-confirm', { key: report.key }), 'danger'),
      button('取消', () => post('cancel', { key: report.key })));
    box.append(links, actions);
    return box;
  }

  function inlineSection(main, marker, panel) {
    const entry = main.querySelector('[data-marker="' + marker + '"]');
    if (!entry) return;
    entry.setAttribute('aria-expanded', 'true');
    const after = entry.closest('table') || entry.closest('p, h1, h2, h3, h4, h5, h6');
    if (after) after.after(panel);
    else (entry.closest('li') || entry.parentElement).append(panel);
  }

  function highlight() {
    if (!pendingHighlight) return;
    const field = editors.get(pendingHighlight.key);
    const record = drafts.get(pendingHighlight.key);
    if (field) {
      const lines = field.value.split('\n');
      const index = Math.min(lines.length - 1, Math.max(0, pendingHighlight.line - 1));
      const start = lines.slice(0, index).reduce((sum, line) => sum + line.length + 1, 0);
      field.focus();
      field.setSelectionRange(start, start + lines[index].length);
      pendingHighlight = undefined;
    } else if (record) {
      const article = host.querySelector('[data-preview-key="' + pendingHighlight.key + '"]');
      const candidate = article?.querySelector('[data-reference][data-line="' + pendingHighlight.line + '"]');
      candidate?.focus();
      (candidate ?? article)?.scrollIntoView({ block: 'nearest' });
      pendingHighlight = undefined;
    }
  }

  function draw() {
    if (!state?.main) return;
    const nextView = state.main.key + (state.focusReading ? ':focus' : ':standard');
    const previousView = host.dataset.view;
    let focus = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement.dataset.key : undefined;
    if (previousView) viewScroll.set(previousView, host.scrollTop);
    if (state.focusReading && focus) suspendedFocus = focus;
    if (!state.focusReading && previousView?.endsWith(':focus')) {
      focus = suspendedFocus;
      suspendedFocus = undefined;
    }
    const confirmation = state.focusReading ? undefined : state.confirmation;
    const showConfirmation = confirmation && host.dataset.confirmationKey !== confirmation.key;
    for (const [key, field] of editors) {
      cursor(field, key);
      const history = histories.get(key);
      if (history) history.group = undefined;
    }
    editors.clear();
    const main = drawEditor(state.main);
    if (state.child?.note) inlineSection(main, state.child.marker, drawEditor(state.child.note, true));
    if (state.child?.unavailable) unavailable = { marker: state.child.marker, message: state.child.unavailable };
    if (unavailable && !state.focusReading) {
      const missing = element('div', undefined, 'callout inline-note');
      missing.append(element('p', unavailable.message), button('收起', () => post('collapse')));
      inlineSection(main, unavailable.marker, missing);
    }
    host.replaceChildren(main);
    host.dataset.view = nextView;
    host.dataset.focusReading = String(Boolean(state.focusReading));
    if (state.focusReading) notice.hidden = true;
    host.dataset.confirmationKey = confirmation?.key ?? '';
    if (confirmation) host.prepend(deletionView(confirmation));
    host.scrollTop = showConfirmation ? 0 : viewScroll.get(nextView) ?? 0;
    for (const [key, field] of editors) {
      const position = positions.get(key);
      if (position) {
        field.setSelectionRange(position.start, position.end);
        field.scrollTop = position.scroll;
      }
    }
    const newField = focus && editors.get(focus);
    if (newField) newField.focus({ preventScroll: true });
    highlight();
  }

  function insert(key, value) {
    const draft = drafts.get(key);
    if (!draft) return;
    const field = editors.get(key);
    const at = Math.min((field?.value ?? draft.body).length, insertedAt.get(key)?.end ?? positions.get(key)?.end ?? draft.body.length);
    insertedAt.delete(key);
    if (field) {
      const before = snapshot(field);
      field.setRangeText(value, at, at, 'end');
      field.focus();
      edited(draft, field, before, 'insertReference');
    } else {
      const history = histories.get(key) ?? { undo: [], redo: [] };
      histories.set(key, history);
      keep(history.undo, { body: draft.body, start: at, end: at, scroll: 0 });
      history.redo.length = 0;
      history.group = undefined;
      update(draft, draft.body.slice(0, at) + value + draft.body.slice(at));
      if (!state.focusReading) post('mode', { key, mode: 'read' });
    }
  }

  function reconcile(draft) {
    const local = drafts.get(draft.key);
    if (!draft.dirty) savedBodies.set(draft.key, draft.body);
    if (local?.editVersion > (draft.editVersion ?? 0)) {
      draft.dirty = local.body !== savedBodies.get(draft.key);
      draft.body = local.body;
      draft.editVersion = local.editVersion;
    } else if (local && local.body !== draft.body) histories.delete(draft.key);
    drafts.set(draft.key, draft);
  }

  host.addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    if (link.dataset.reference) post('reference', { href: link.dataset.reference, marker: link.dataset.marker });
    if (link.dataset.external) post('external', { href: link.dataset.external });
  });
  function receive(data) {
    switch (data.type) {
      case 'state':
        state = data;
        unavailable = undefined;
        reconcile(state.main);
        if (state.child?.note) reconcile(state.child.note);
        draw();
        break;
      case 'notice':
        if (!state?.focusReading) notify(data.message, data.error);
        break;
      case 'unavailable':
        unavailable = data;
        draw();
        break;
      case 'insert':
        insert(data.key, data.value);
        break;
      case 'highlightLine':
        pendingHighlight = { key: data.key, line: data.line };
        highlight();
        break;
      case 'replaceLink':
        for (const draft of drafts.values()) {
          draft.body = draft.body.replaceAll(data.temporary, data.permanent);
          const history = histories.get(draft.key);
          for (const item of [...(history?.undo ?? []), ...(history?.redo ?? [])]) {
            const move = (offset) => item.body.slice(0, offset).replaceAll(data.temporary, data.permanent).length;
            item.start = move(item.start);
            item.end = move(item.end);
            item.body = item.body.replaceAll(data.temporary, data.permanent);
          }
          const field = editors.get(draft.key);
          if (field) {
            const start = field.selectionStart;
            const end = field.selectionEnd;
            field.value = field.value.replaceAll(data.temporary, data.permanent);
            field.setSelectionRange(start, end);
          }
        }
        break;
    }
  }
  return { receive };
  }

  globalThis.createCodeNoteSurface = createSurface;
  const host = document.getElementById('workspace');
  if (host) {
    const vscode = acquireVsCodeApi();
    const surface = createSurface(host, document.getElementById('notice'), (message) => vscode.postMessage(message));
    window.addEventListener('message', ({ data }) => surface.receive(data));
    vscode.postMessage({ type: 'ready' });
  }
})();
