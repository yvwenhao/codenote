'use strict';
const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { makeAsset } = require('../src/core/storage.cjs');
const { codeTail } = require('../src/desktop-notes.cjs');

async function waitUntil(predicate, description) {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(description);
}

async function run() {
  const extension = vscode.extensions.getExtension('codenote-local.codenote');
  assert.ok(extension, 'CodeNote is present in the VS Code extension host');
  const { controller } = await extension.activate();
  const folder = vscode.workspace.workspaceFolders[0];
  const file = vscode.Uri.joinPath(folder.uri, 'qspi.c');
  const document = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(document);
  editor.selection = new vscode.Selection(2, 0, 3, document.lineAt(3).text.length);
  const initialized = await vscode.commands.executeCommand('codenote.init', folder.uri);
  assert.ok(initialized.id);

  const companion = vscode.extensions.getExtension('codenote-local.codenote-windows');
  assert.ok(companion, 'Windows extension is present in the isolated host');
  await companion.activate();
  for (let attempt = 0; !vscode.window.state.focused && attempt < 40; attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
  await vscode.commands.executeCommand('codenote.range');
  const { workspace } = await controller.workspaceFor(file);
  const entry = [...controller.desktop.cards.values()][0];
  assert.ok(entry, 'Opening a note creates a Windows card: ' + JSON.stringify({ why: controller.desktop.lastOpenError, focused: vscode.window.state.focused, activeUri: vscode.window.activeTextEditor?.document.uri.toString(), fallback: controller.panels.size }));
  const panel = entry.panel;
  assert.equal(panel.main.kind, 'range');
  assert.equal(vscode.window.activeTextEditor.document.uri.toString(), file.toString());
  const tail = codeTail(document.getText(), panel.main.request.range);
  assert.equal(tail.line, 2);
  assert.equal(tail.tail, document.lineAt(2).text.length);
  assert.match(tail.text, /fcntl\(fd, F_GETFD\);$/);
  assert.equal(controller.desktop.painted?.endpoint.line, 2);
  assert.equal(controller.desktop.painted?.endpoint.tail, document.lineAt(2).text.length);

  const found = await workspace.resolveFunction(file.fsPath, { name: 'fcntl', line: 3 });
  const fn = await workspace.ensureFunction(found.candidates[0], { libraryRoot: '.', body: '# fcntl\n\n通用函数资料。' });
  const link = '[fcntl()](codenote:fn/' + fn.libraryId + '/' + fn.id + ')';
  const content = '# 两行选区\n\n这里用到 ' + link + '。\n\n| 调用 | 含义 |\n| --- | --- |\n| fcntl | 读取标志 |\n\n~~~c\nint flags = fcntl(fd, F_GETFD);\n~~~';
  await panel.handle({ type: 'edit', key: panel.main.key, body: content });
  await panel.handle({ type: 'mode', key: panel.main.key, mode: 'read' });
  const rendered = await panel.render(panel.main);
  assert.match(rendered, /data-reference="codenote:fn/);
  assert.match(rendered, /<thead>/);
  assert.match(rendered, /token keyword">int/);
  await panel.handle({ type: 'reference', href: link.slice(link.indexOf('codenote:'), -1), marker: '1' });
  assert.match(panel.child.draft.body, /通用函数资料/);
  await panel.handle({ type: 'edit', key: panel.child.draft.key, body: '更新后的函数说明。' });
  await panel.handle({ type: 'save', key: panel.child.draft.key });
  assert.equal((await workspace.get({ libraryId: fn.libraryId, noteId: fn.id })).body, '更新后的函数说明。');
  assert.equal(panel.main.note, undefined);
  const asset = makeAsset(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j398AAAAASUVORK5CYII=', 'base64'));
  panel.main.assets.set(asset.name, asset);
  await panel.handle({ type: 'edit', key: panel.main.key, body: content + '\n\n![截图](' + asset.relativePath + ')' });
  await panel.handle({ type: 'save', key: panel.main.key });
  const saved = panel.main.note;
  assert.match(saved.body, /^# 两行选区/);
  const [libraryNode] = await controller.treeChildren();
  assert.match(libraryNode.description, /^\d+ 篇/);
  const fileNode = (await controller.treeChildren(libraryNode)).find((item) => item.label === 'qspi.c');
  assert.ok(fileNode, 'the sidebar groups notes under their C source file');
  const noteNode = (await controller.treeChildren(fileNode)).find((item) => item.label === '两行选区');
  assert.equal(noteNode?.command.command, 'codenote.open');
  assert.equal(noteNode.description, '第 3–4 行');
  const startingPaint = controller.desktop.painted;
  for (let i = 0; i < 24; i++) {
    controller.desktop.select(entry.key);
    await panel.handle({ type: 'mode', key: panel.main.key, mode: i % 2 ? 'read' : 'edit' });
  }
  assert.equal(controller.desktop.painted, startingPaint, 'repeat clicks keep the existing native decorations');
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', file, 10);
  const marker = lenses.find((lens) => lens.command?.title.includes('两行选区'))?.command;
  assert.ok(marker);
  const caret = new vscode.Selection(0, 0, 0, 0);
  editor.selection = caret;
  await vscode.commands.executeCommand(marker.command, ...marker.arguments);
  assert.ok(editor.selection.isEqual(caret), 'clicking a visible marker preserves the existing source editor selection');
  assert.deepEqual([...controller.desktop.cards.values()], [entry], 'the same marker raises its existing window');
  assert.match(await panel.render(panel.main), /<img src="data:image\/png;base64,/);
  if (process.env.CODENOTE_PREVIEW_OK) {
    console.log('CODE_NOTE_VISUAL_READY');
    for (let attempt = 0; attempt < 110; attempt++) {
      if (await fs.stat(process.env.CODENOTE_PREVIEW_OK).then(() => true, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  await controller.openRef(folder.uri, { libraryId: fn.libraryId, noteId: fn.id });
  assert.equal(controller.desktop.cards.size, 2);
  assert.equal(vscode.window.activeTextEditor.document.uri.toString(), file.toString());
  const entries = [...controller.desktop.cards.values()];
  assert.notEqual(entries[0].accent, entries[1].accent);
  const snapshots = new Map();
  for (const card of entries) {
    const send = card.panel.send.bind(card.panel);
    card.panel.send = (message) => {
      if (message.type === 'state') snapshots.set(card.key, message);
      return send(message);
    };
  }
  await panel.handle({ type: 'mode', key: panel.main.key, mode: 'edit' });
  await panel.handle({ type: 'edit', key: panel.main.key, body: '# 未保存的草稿' });
  await vscode.commands.executeCommand('codenote.focusReading');
  assert.equal(controller.modeItems()[1].description, '当前');
  assert.ok(entries.every((card) => snapshots.get(card.key).focusReading));
  assert.match(snapshots.get(entry.key).main.html, /<h1>未保存的草稿<\/h1>/);
  await vscode.commands.executeCommand('codenote.editingMode');
  assert.ok(entries.every((card) => !snapshots.get(card.key).focusReading));
  assert.equal(snapshots.get(entry.key).main.mode, 'edit');
  assert.equal(snapshots.get(entry.key).main.body, '# 未保存的草稿');
  assert.deepEqual([...controller.desktop.cards.values()], entries, 'switching modes keeps both native windows and their drafts');

  const toggle = controller.modeItems().find((item) => item.command.command === 'codenote.toggleHideOffscreenNotes');
  assert.equal(toggle.description, '已开启');
  const visibility = new Map();
  const bridge = controller.desktop.send.bind(controller.desktop);
  controller.desktop.send = async (operation, payload) => {
    const sent = await bridge(operation, payload);
    if (operation === 'anchor' && sent) visibility.set(payload.key, payload);
    return sent;
  };
  const allVisible = (value) => entries.every((card) => visibility.get(card.key)?.windowVisible === value);
  editor.revealRange(new vscode.Range(140, 0, 140, 0), vscode.TextEditorRevealType.AtTop);
  await waitUntil(() => allVisible(false), 'scrolling away hides both notes');
  await vscode.commands.executeCommand(toggle.command.command);
  await waitUntil(() => allVisible(true), 'disabling the sidebar switch restores existing windows immediately');
  assert.equal(controller.context.workspaceState.get('hideOffscreenNotes'), false);
  assert.equal(controller.modeItems().find((item) => item.command.command === toggle.command.command).description, '已关闭');
  await vscode.commands.executeCommand(toggle.command.command);
  await waitUntil(() => allVisible(false), 're-enabling the switch hides both offscreen notes');
  editor.selection = new vscode.Selection(40, 0, 100, 0);
  editor.revealRange(new vscode.Range(40, 0, 40, 0), vscode.TextEditorRevealType.AtTop);
  await vscode.commands.executeCommand('codenote.range');
  const longNote = [...controller.desktop.cards.values()].find((card) => !entries.includes(card));
  assert.ok(longNote);
  editor.revealRange(new vscode.Range(75, 0, 75, 0), vscode.TextEditorRevealType.AtTop);
  await waitUntil(() => allVisible(false) && visibility.get(longNote.key)?.windowVisible &&
    !visibility.get(longNote.key).visible, 'only the partly visible long note remains open on screen');
  await controller.desktop.close(longNote.key);
  editor.revealRange(new vscode.Range(2, 0, 3, 0), vscode.TextEditorRevealType.AtTop);
  await waitUntil(() => allVisible(true), 'scrolling back restores the same open notes');
  controller.desktop.send = bridge;
  assert.deepEqual([...controller.desktop.cards.values()], entries);
  assert.equal(panel.main.mode, 'edit');
  assert.equal(panel.main.body, '# 未保存的草稿');
  console.log('Scrolling and the sidebar switch hid and restored the two notes with the draft intact.');

  await panel.handle({ type: 'edit', key: panel.main.key, body: '本地待合并的草稿。' });
  await workspace.update({ libraryId: saved.libraryId, noteId: saved.id }, {
    expectedRevision: saved.revision, expectedSourceRevision: saved.source.sourceRevision, body: '来自 CLI 的已保存修改。'
  });
  await panel.refresh();
  assert.match(panel.main.conflict.latest.body, /CLI/);
  assert.equal(panel.main.body, '本地待合并的草稿。');
  await panel.handle({ type: 'edit', key: panel.main.key, body: '来自 CLI 的已保存修改。合并本地草稿。' });
  await panel.handle({ type: 'saveMerged', key: panel.main.key });
  assert.match(panel.main.note.body, /合并本地/);

  await fs.writeFile(file.fsPath, (await fs.readFile(file.fsPath, 'utf8')).replace('FD_CLOEXEC', '0'));
  await panel.refresh();
  assert.equal(panel.main.note.source.state, 'review');
  await panel.handle({ type: 'diff-source', key: panel.main.key });
  assert.ok(vscode.workspace.textDocuments.some((doc) => doc.uri.scheme === 'codenote-diff'));
  await panel.handle({ type: 'delete', key: panel.main.key });
  assert.equal(panel.confirmation.kind, 'range');
  await panel.handle({ type: 'delete-confirm', key: panel.main.key });
  assert.equal(controller.desktop.cards.size, 1);
  assert.match((await workspace.get({ libraryId: fn.libraryId, noteId: fn.id })).body, /更新后的函数说明/);
  console.log('Two native notes kept their windows and drafts across both panel modes. Colored arrows, C fences, tables, and deletion verified.');
  for (const key of controller.desktop.cards.keys()) await controller.desktop.close(key);
}
module.exports = { run };
