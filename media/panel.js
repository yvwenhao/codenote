/* CodeNote Webview client. I/O and Markdown rendering run in the extension host. */
(() => {
  'use strict';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // 16 × 16 stroke icons drawn for CodeNote; colour follows the surrounding text.
  const ICONS = {
    read: 'M8 4.3C6.8 3.5 5.1 3.1 2.5 3.1v9.5c2.6 0 4.3.4 5.5 1.2 1.2-.8 2.9-1.2 5.5-1.2V3.1c-2.6 0-4.3.4-5.5 1.2zM8 4.3v9.5',
    edit: 'M10.9 2.6a1.35 1.35 0 0 1 1.9 0l.6.6a1.35 1.35 0 0 1 0 1.9L6.1 12.4 2.9 13.1l.7-3.2zM9.8 3.7l2.5 2.5',
    link: 'M6.6 9.4l2.8-2.8M7.5 4.7l.9-.9a2.6 2.6 0 0 1 3.7 3.7l-.9.9M8.5 11.3l-.9.9a2.6 2.6 0 0 1-3.7-3.7l.9-.9',
    save: 'M3 2.6h8.1l2.3 2.3v8.5H3zM5.4 2.6v2.9h4.4V2.6M5 13.4V9.6h6v3.8',
    more: 'M3.4 8h.01M8 8h.01M12.6 8h.01',
    trash: 'M2.8 4.4h10.4M6.2 4.4V2.9h3.6v1.5M4.2 4.4l.6 8.7h6.4l.6-8.7M6.8 6.9v3.8M9.2 6.9v3.8',
    move: 'M2.6 8h8.2M8.2 5.2 11 8l-2.8 2.8M13.4 3v10',
    file: 'M4 1.9h4.9l3.1 3.1v9.1H4zM8.9 1.9V5H12',
    library: 'M2 4.3c0-.6.4-1 1-1h3.2l1.4 1.5H13c.6 0 1 .4 1 1v5.9c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z',
    check: 'M3.3 8.4l2.9 2.9 6.5-6.6',
    warning: 'M8 2.4l6.1 10.9H1.9zM8 6.6v3M8 11.4v.01',
    error: 'M8 1.9a6.1 6.1 0 1 0 0 12.2A6.1 6.1 0 0 0 8 1.9zM5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2',
    info: 'M8 1.9a6.1 6.1 0 1 0 0 12.2A6.1 6.1 0 0 0 8 1.9zM8 7.3v3.8M8 4.9v.01',
    diff: 'M2.6 2.6h4.3v10.8H2.6zM9.1 2.6h4.3v10.8H9.1zM4.75 6.3v2.6M3.45 7.6h2.6M10.1 7.6h2.3',
    list: 'M6 4.2h7.4M6 8h7.4M6 11.8h7.4M2.8 4.2h.01M2.8 8h.01M2.8 11.8h.01',
    target: 'M8 3.1a4.9 4.9 0 1 0 0 9.8 4.9 4.9 0 0 0 0-9.8zM8 1.2v2.6M8 12.2v2.6M1.2 8h2.6M12.2 8h2.6',
    collapse: 'M4 10l4-4 4 4',
    note: 'M4.4 1.9h5l3.1 3.1v9.1H4.4zM9.4 1.9V5h3.1M6.5 8h3.9M6.5 10.6h3.9'
  };

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'icon icon-' + name);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const shape = document.createElementNS(SVG_NS, 'path');
    shape.setAttribute('d', ICONS[name]);
    svg.append(shape);
    return svg;
  }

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

  function button(label, action, className, iconName) {
    const control = element('button', undefined, className);
    control.type = 'button';
    if (iconName) control.append(icon(iconName));
    if (label) control.append(element('span', label, 'label'));
    control.addEventListener('click', action);
    return control;
  }

  function action(draft, label, type, extra, className, iconName) {
    return button(label, () => post(type, { key: draft.key, ...extra }), className, iconName);
  }

  function menu(entries) {
    const wrap = element('div', undefined, 'menu');
    const trigger = button('', () => setOpen(!wrap.classList.contains('open')), 'ghost icon-only menu-trigger', 'more');
    trigger.title = '更多操作';
    trigger.setAttribute('aria-label', '更多操作');
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    const list = element('div', undefined, 'menu-list');
    list.setAttribute('role', 'menu');
    list.hidden = true;
    const items = entries.map((entry) => {
      const item = button(entry.label, () => { setOpen(false); entry.run(); }, 'menu-item' + (entry.danger ? ' danger' : ''), entry.icon);
      item.setAttribute('role', 'menuitem');
      return item;
    });
    list.append(...items);
    function setOpen(open) {
      wrap.classList.toggle('open', open);
      list.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      if (open) items[0]?.focus();
    }
    wrap.addEventListener('keydown', (event) => {
      if (!wrap.classList.contains('open')) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        trigger.focus();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const index = items.indexOf(document.activeElement);
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(index + step + items.length) % items.length]?.focus();
      }
    });
    wrap.dismiss = () => setOpen(false);
    wrap.append(trigger, list);
    return wrap;
  }

  function notify(message, error) {
    clearTimeout(noticeTimer);
    notice.replaceChildren(icon(error ? 'error' : 'check'), element('span', message, 'notice-text'));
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
    const label = element('label', undefined, 'field');
    const field = element('textarea');
    field.value = draft.body;
    field.spellcheck = false;
    field.dataset.key = draft.key;
    field.maxLength = 2_000_000;
    field.rows = draft.kind === 'range' ? 12 : 8;
    field.setAttribute('aria-label', draft.kind === 'range' ? '选区笔记正文' : '函数笔记正文');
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
    const hint = element('span', undefined, 'field-hint');
    const save = element('span');
    save.append(element('kbd', 'Ctrl+S'), ' 保存');
    hint.append(element('span', '支持 Markdown'), element('span', '可粘贴截图'), save);
    label.append(field, hint);
    editors.set(draft.key, field);
    return label;
  }

  function callout(tone, title, text, iconName, tag = 'div') {
    const box = element(tag, undefined, 'callout ' + tone);
    const head = element('div', undefined, 'callout-title');
    head.append(icon(iconName), element('strong', title));
    box.append(head);
    if (text) box.append(element('p', text, 'callout-text'));
    return box;
  }

  function conflictView(draft) {
    const conflict = callout('warning conflict', '磁盘上有更新的版本', draft.conflict.reason, 'warning');
    const sides = element('div', undefined, 'comparison');
    for (const [title, text, side] of [['磁盘最新版', draft.conflict.latest, 'disk'], ['当前草稿', draft.body, 'draft']]) {
      const pane = element('div', undefined, 'comparison-side ' + side);
      pane.append(element('h3', title), element('pre', text));
      sides.append(pane);
    }
    conflict.append(sides);
    const actions = element('div', undefined, 'actions');
    actions.append(action(draft, '打开差异', 'diff-note', {}, 'secondary', 'diff'));
    if (draft.mode === 'edit') actions.append(action(draft, '保存手动合并结果', 'saveMerged', {}, 'primary', 'save'));
    else actions.append(action(draft, '编辑合并结果', 'mode', { mode: 'edit' }, 'primary', 'edit'));
    conflict.append(actions);
    return conflict;
  }

  function reviewView(draft) {
    const box = callout('warning review', '待复核', draft.sourceConflict || draft.review, 'warning');
    const actions = element('div', undefined, 'actions');
    if (draft.stored) actions.append(action(draft, '查看源码差异', 'diff-source', {}, 'secondary', 'diff'));
    if (draft.confirmable) actions.append(action(draft, '确认候选位置', 'rebind', { candidate: true }, 'primary', 'check'));
    if (draft.candidates) actions.append(action(draft, '选择候选', 'pick-candidate', {}, 'secondary', 'list'));
    actions.append(action(draft, '用当前源码选区重新关联', 'rebind', {}, 'secondary', 'target'));
    box.append(actions);
    return box;
  }

  function sameTitle(heading, title) {
    const clean = (text) => String(text ?? '').replace(/[`*_~\\]/g, '').replace(/\s+/g, ' ').trim();
    return clean(heading) !== '' && clean(heading) === clean(title);
  }

  function preview(draft, reading) {
    const article = element('article', undefined, 'markdown');
    article.dataset.previewKey = draft.key;
    if (draft.html && draft.body.trim()) {
      article.innerHTML = draft.html;
      // The header already shows the note title, so a matching first heading is hidden outside focus reading.
      const first = article.firstElementChild;
      if (first?.tagName === 'H1' && sameTitle(first.textContent, draft.title)) first.classList.add('duplicate-title');
    } else if (!reading) {
      const empty = element('div', undefined, 'empty-state');
      empty.append(icon('note'), element('p', draft.kind === 'function' ? '暂无函数笔记。' : '还没有笔记正文。', 'empty-title'),
        element('p', draft.kind === 'function' ? '记下函数用法、参数和示例，各处引用都能读到同一份。' : '写下这几行代码在这里做了什么。', 'muted'),
        action(draft, '开始写', 'mode', { mode: 'edit' }, 'primary', 'edit'));
      article.append(empty);
    } else {
      article.append(element('p', '这篇笔记还没有正文。', 'muted empty-reading'));
    }
    return article;
  }

  function locationButton(draft) {
    const file = String(draft.file ?? '');
    const cut = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1;
    const lines = draft.line ? draft.line + (draft.endLine > draft.line ? '–' + draft.endLine : '') : '';
    const control = action(draft, '', 'locate', {}, 'location', 'file');
    const where = element('span', undefined, 'path');
    if (cut) where.append(element('span', file.slice(0, cut), 'dir'));
    where.append(element('span', file.slice(cut), 'name'));
    control.append(where);
    if (lines) control.append(element('span', lines, 'lines'));
    control.title = file + (lines ? ' · 第 ' + lines + ' 行' : '') + '\n点击定位到源码';
    return control;
  }

  function metadata(draft) {
    const meta = element('div', undefined, 'metadata');
    const scope = element('span', undefined, 'scope ' + draft.kind);
    scope.append(element('span', undefined, 'scope-mark'), element('span', draft.kind === 'range' ? '选区笔记' : '函数笔记'));
    const library = element('span', undefined, 'library');
    library.append(icon('library'), element('span', draft.library === '.' ? '工作区库' : draft.library));
    library.title = '笔记库 · ' + (draft.library === '.' ? '工作区根目录' : draft.library);
    meta.append(scope, locationButton(draft), library);
    return meta;
  }

  function drawEditor(draft, inline = false) {
    const section = element('section', undefined, inline ? 'inline-note' : 'document');
    section.dataset.key = draft.key;
    section.dataset.kind = draft.kind;
    if (state.focusReading) {
      section.append(preview(draft, true));
      return section;
    }
    const heading = element('header', undefined, 'heading');
    heading.append(metadata(draft), element(inline ? 'h3' : 'h1', draft.title, 'title'));
    if (inline) heading.append(button('收起', () => post('collapse'), 'ghost collapse', 'collapse'));
    section.append(heading);

    const toolbar = element('div', undefined, 'toolbar');
    const modes = element('div', undefined, 'actions');
    const segmented = element('div', undefined, 'segmented');
    segmented.setAttribute('role', 'group');
    segmented.setAttribute('aria-label', '显示方式');
    for (const [label, mode, hint] of [['阅读', 'read', '阅读渲染后的笔记'], ['编辑', 'edit', 'Markdown 编辑']]) {
      const control = action(draft, label, 'mode', { mode }, 'mode', mode);
      control.setAttribute('aria-pressed', String(draft.mode === mode));
      control.title = hint;
      segmented.append(control);
    }
    modes.append(segmented);
    if (draft.kind === 'range' && draft.mode === 'edit') {
      const insert = button('插入函数引用', () => {
        cursor(editors.get(draft.key), draft.key);
        insertedAt.set(draft.key, positions.get(draft.key));
        post('insert-reference', { key: draft.key });
      }, 'ghost insert-reference', 'link');
      insert.title = '在光标处插入这段选区里的函数笔记';
      modes.append(insert);
    }
    const controls = element('div', undefined, 'actions');
    const status = element('span', draft.dirty ? '未保存' : '', 'save-state');
    status.setAttribute('aria-live', 'polite');
    controls.append(status);
    if (draft.mode === 'edit' || draft.dirty) {
      const save = action(draft, '保存', 'save', {}, 'primary', 'save');
      save.title = '保存（Ctrl+S）';
      controls.append(save);
    }
    const manage = [];
    if (draft.stored && !draft.dirty && !draft.empty) manage.push({ label: '迁移到其他笔记库', icon: 'move', run: () => post('move', { key: draft.key }) });
    if (draft.stored && !draft.empty) manage.push({ label: '删除笔记', icon: 'trash', danger: true, run: () => post('delete', { key: draft.key }) });
    if (manage.length) controls.append(menu(manage));
    toolbar.append(modes, controls);
    section.append(toolbar);
    if (draft.conflict) section.append(conflictView(draft));
    if (draft.sourceConflict || draft.review) section.append(reviewView(draft));
    section.append(draft.mode === 'edit' ? fieldFor(draft) : preview(draft, false));
    return section;
  }

  function deletionView(report) {
    const functionNote = report.kind === 'function';
    const box = callout('danger deletion', functionNote ? '删除函数笔记' : '删除选区笔记', undefined, 'trash', 'aside');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', functionNote ? '删除函数笔记前检查引用' : '删除选区笔记');
    box.append(element('p', report.title, 'subject'));
    if (report.hasDraft) box.append(element('p', '当前有未保存的正文，确认删除会一起移除。', 'muted'));
    if (functionNote) {
      box.append(element('p', '已检查的笔记库 · ' + (report.libraries.map((library) => library.root).join('、') || '无'), 'muted'));
      box.append(element('p', report.references.length ? '点击可查看引用位置。' : '在本次检查范围内没有发现正文引用。'));
      if (report.issues.length) box.append(element('p', '部分库或文件无法读取。', 'muted'));
    } else box.append(element('p', '删除这篇笔记及其选区关联。'));
    const links = element('div', undefined, 'reference-list');
    for (const ref of report.references ?? []) {
      const item = button('', () => post('open-ref-note', ref), 'reference', 'link');
      item.append(element('span', ref.title, 'reference-title'), element('span', ref.file + ' · 正文第 ' + ref.line + ' 行', 'reference-meta'));
      links.append(item);
    }
    if (links.childElementCount) box.append(links);
    const actions = element('div', undefined, 'actions');
    actions.append(button('确认删除', () => post('delete-confirm', { key: report.key }), 'danger-solid', 'trash'),
      button('取消', () => post('cancel', { key: report.key }), 'secondary'));
    box.append(actions);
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
      const missing = callout('info inline-missing', '无法展开函数笔记', unavailable.message, 'info');
      const actions = element('div', undefined, 'actions');
      actions.append(button('收起', () => post('collapse'), 'secondary', 'collapse'));
      missing.append(actions);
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

  async function copyCode(control) {
    const code = control.closest('.code-block')?.querySelector('pre')?.textContent ?? '';
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const scratch = element('textarea');
      scratch.value = code;
      scratch.style.position = 'fixed';
      scratch.style.opacity = '0';
      document.body.append(scratch);
      scratch.select();
      document.execCommand('copy');
      scratch.remove();
    }
    control.textContent = '已复制';
    control.classList.add('done');
    setTimeout(() => { control.textContent = '复制'; control.classList.remove('done'); }, 1500);
  }

  host.addEventListener('click', (event) => {
    const copy = event.target.closest('.code-copy');
    if (copy) {
      void copyCode(copy);
      return;
    }
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    if (link.dataset.reference) post('reference', { href: link.dataset.reference, marker: link.dataset.marker });
    if (link.dataset.external) post('external', { href: link.dataset.external });
  });
  // An open menu closes when the pointer goes elsewhere.
  document.addEventListener('pointerdown', (event) => {
    for (const open of host.querySelectorAll('.menu.open')) if (!open.contains(event.target)) open.dismiss();
  }, true);
  notice.addEventListener('click', () => {
    clearTimeout(noticeTimer);
    notice.hidden = true;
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
