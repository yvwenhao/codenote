'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Workspace, lineRange, refOf, functionLink } = require('../src/core/workspace.cjs');
const { execute } = require('../src/automation.cjs');
const { capture, locate } = require('../src/core/anchors.cjs');

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'codenote-test-'));
  t.after(async () => {
    const actual = await fs.realpath(root);
    if (path.dirname(actual) === temp && path.basename(actual).startsWith('codenote-test-')) {
      await fs.rm(actual, { recursive: true, force: true });
    }
  });
  await fs.mkdir(path.join(root, 'component'));
  await fs.mkdir(path.join(root, 'hbus_plc'));
  const first = '#include <fcntl.h>\nstatic int local(int fd) {\n    int flags = fcntl(fd, F_GETFD);\n    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);\n}\nint shared(int fd) {return local(fd);}\n';
  const second = '#include <fcntl.h>\nint shared(int fd);\nstatic int local(int fd) {return fcntl(fd, F_GETFL);}\nint demo(int fd) {return shared(fd) + local(fd);}\n';
  await fs.writeFile(path.join(root, 'component/qspi.c'), first);
  await fs.writeFile(path.join(root, 'hbus_plc/diag.c'), second);
  return { root, workspace: await Workspace.open(root), first, second };
}

test('initialization is exact and repeated; a nearer library does not change existing ownership', async (t) => {
  const { workspace } = await fixture(t);
  const rootLibrary = await workspace.init();
  const source = await workspace.readSource('component/qspi.c');
  const old = await workspace.createRange({ file: source.file, range: lineRange(source.text, 3, 3), sourceRevision: source.revision, body: '# 原归属' });
  assert.equal(old.libraryId, rootLibrary.id);
  const child = await workspace.init('component');
  assert.equal((await workspace.init('component')).id, child.id);
  assert.equal((await workspace.init('component')).created, false);
  const current = await workspace.createRange({ file: source.file, range: lineRange(source.text, 4, 4), sourceRevision: source.revision, body: '# 最近库' });
  assert.equal(current.libraryId, child.id);
  assert.equal((await workspace.get(refOf(old))).libraryId, rootLibrary.id);
  assert.equal((await workspace.exactRange(source.file, old.anchor.range))[0].id, old.id);
  const level = await Workspace.open(path.join(workspace.root, 'component'));
  assert.equal((await level.get(refOf(current))).source.file, 'qspi.c');
  await assert.rejects(() => level.get(refOf(old)), { code: 'LIBRARY_UNAVAILABLE' });
});

test('source checks relocate unchanged snippets and surface altered or ambiguous snippets', async (t) => {
  const { root, workspace, first } = await fixture(t);
  const source = await workspace.readSource('component/qspi.c');
  const range = lineRange(source.text, 3, 4);
  const note = await workspace.createRange({ file: source.file, range, sourceRevision: source.revision, body: '观察关闭标志。' });
  const filename = path.join(root, source.file);
  await fs.writeFile(filename, first.replace('    int flags', '    /* inserted */\n    int flags'));
  const moved = await workspace.get(refOf(note));
  assert.equal(moved.source.state, 'moved');
  assert.equal(moved.source.range.start.line, 3);
  await fs.writeFile(filename, first.replace('FD_CLOEXEC', '0'));
  const changed = await workspace.get(refOf(note));
  assert.equal(changed.source.state, 'review');
  assert.match(changed.source.candidate.text, /flags \| 0/);
  assert.match(changed.anchor.text, /FD_CLOEXEC/);
  const reviewed = await workspace.rebind(refOf(note), { file: source.file, range: changed.source.candidate.range,
    expectedRevision: changed.revision, sourceRevision: changed.source.sourceRevision });
  assert.equal(reviewed.source.state, 'ok');
  assert.match(reviewed.anchor.text, /flags \| 0/);
  const repeated = capture('test.c', 'int x;\n', lineRange('int x;\n', 1, 1));
  assert.equal(locate(repeated, 'int x;\nint x;\n').state, 'review');
});

test('same-name static functions stay distinct; POSIX header calls share the stored function note', async (t) => {
  const { workspace } = await fixture(t);
  const source = await workspace.readSource('component/qspi.c');
  const found = await workspace.resolveFunction(source.file, { name: 'fcntl', line: 3 });
  assert.equal(found.resolved, true);
  assert.equal(found.candidates[0].header, 'fcntl.h');
  const fn = await workspace.ensureFunction(found.candidates[0], { libraryRoot: '.', body: '# fcntl\n\n两类标志。' });
  const call = await workspace.resolveFunction('hbus_plc/diag.c', { name: 'fcntl', line: 3 });
  assert.deepEqual(call.existing, [refOf(fn)]);
  const localA = await workspace.resolveFunction(source.file, { name: 'local', line: 6 });
  const localB = await workspace.resolveFunction('hbus_plc/diag.c', { name: 'local', line: 4 });
  assert.notEqual(localA.candidates[0].file, localB.candidates[0].file);
  await workspace.ensureFunction(localA.candidates[0], { body: '只属于 component 的静态函数。' });
  const after = await workspace.resolveFunction('hbus_plc/diag.c', { name: 'local', line: 4 });
  assert.equal(after.resolved, true);
  assert.deepEqual(after.existing, []);
  const external = await workspace.resolveFunction('hbus_plc/diag.c', { name: 'shared', line: 4 });
  assert.equal(external.candidates[0].file, source.file);
});

test('reference deletion scope, migration and independent writes preserve shared function identity', async (t) => {
  const { workspace } = await fixture(t);
  const source = await workspace.readSource('component/qspi.c');
  const found = await workspace.resolveFunction(source.file, { name: 'fcntl', line: 3 });
  const fn = await workspace.ensureFunction(found.candidates[0], { libraryRoot: '.', body: '通用资料' });
  const link = functionLink(fn);
  const note = await workspace.createRange({ file: source.file, range: lineRange(source.text, 3, 4),
    sourceRevision: source.revision, body: '# 两行笔记\n\n可看 ' + link + '\n\n~~~md\n' + link + '\n~~~' });
  const before = await workspace.referenceReport(refOf(fn));
  assert.equal(before.references.length, 1);
  assert.equal(before.references[0].noteId, note.id);
  await workspace.init('component');
  const moved = await workspace.moveNote(refOf(fn), { directory: 'component', expectedRevision: fn.revision });
  assert.notEqual(moved.libraryId, fn.libraryId);
  assert.equal((await workspace.get(refOf(fn))).id, fn.id);
  const report = await workspace.referenceReport(refOf(fn));
  assert.equal(report.references.length, 1);
  const removed = await workspace.deleteFunction(refOf(fn), { expectedRevision: moved.revision, fingerprint: report.fingerprint });
  assert.equal(removed.empty, true);
  assert.match((await workspace.get(refOf(note))).body, /codenote:fn/);
  const restored = await workspace.update(refOf(fn), { expectedRevision: removed.revision, expectedSourceRevision: removed.source.sourceRevision, body: '重新写入' });
  assert.equal(restored.empty, false);
  assert.equal((await workspace.get(refOf(fn))).body, '重新写入');
});

test('writes use optimistic revisions and report an intervening source edit', async (t) => {
  const { workspace, root, first } = await fixture(t);
  const source = await execute(workspace, 'read_source', { file: 'component/qspi.c', startLine: 3, endLine: 4 });
  const note = await execute(workspace, 'create_range_note', { file: source.file, startLine: 3, endLine: 4,
    sourceRevision: source.sourceRevision, markdown: '初始笔记' });
  const proposals = ['入口 A', '入口 B'].map((body) => workspace.update(refOf(note), {
    expectedRevision: note.revision, expectedSourceRevision: note.source.sourceRevision, body
  }));
  const results = await Promise.allSettled(proposals);
  assert.equal(results.filter((entry) => entry.status === 'fulfilled').length, 1);
  assert.equal(results.find((entry) => entry.status === 'rejected').reason.code, 'NOTE_CHANGED');
  const latest = await workspace.get(refOf(note));
  await fs.writeFile(path.join(root, source.file), first.replace('F_GETFD', 'F_GETFL'));
  await assert.rejects(() => workspace.update(refOf(note), { expectedRevision: latest.revision,
    expectedSourceRevision: latest.source.sourceRevision, body: '过期的源码理解' }), { code: 'SOURCE_CHANGED' });
  await assert.rejects(() => workspace.readSource('../outside.c'), { code: 'OUTSIDE_WORKSPACE' });
});

test('changing the library manifest at the same path leaves existing references unresolved', async (t) => {
  const { root, workspace } = await fixture(t);
  const library = await workspace.init('component');
  const source = await workspace.readSource('component/qspi.c');
  const note = await workspace.createRange({ file: source.file, range: lineRange(source.text, 3, 3),
    sourceRevision: source.revision, body: '原库的笔记' });
  assert.equal(note.libraryId, library.id);
  await fs.writeFile(path.join(root, 'component/.code_note/library.json'),
    JSON.stringify({ format: 1, id: '30d965cc-56c0-4d37-9012-8dce936b0d32' }));
  await assert.rejects(() => workspace.get(refOf(note)), { code: 'LIBRARY_UNAVAILABLE' });
});

test('an indirect C call remains selectable and asks for a manual association', async (t) => {
  const { root, workspace } = await fixture(t);
  await fs.writeFile(path.join(root, 'callback.c'), 'int apply(int (*fp)(int)) { return (*fp)(1); }\n');
  const result = await workspace.resolveFunction('callback.c', { name: 'fp', line: 1 });
  assert.equal(result.resolved, false);
  assert.equal(result.candidates[0].schema, 'manual');
});

test('reference choices include only C function identifiers inside the anchored selection', async (t) => {
  const { root, workspace, first } = await fixture(t);
  const source = await workspace.readSource('component/qspi.c');
  const selection = { file: source.file, range: lineRange(source.text, 3, 4), sourceRevision: source.revision };
  const choices = await workspace.functionsInRange(selection);
  assert.deepEqual(choices.map(({ name, count }) => [name, count]), [['fcntl', 2]]);
  const closeParen = source.text.split('\n')[2].indexOf('F_GETFD');
  const argsOnly = { start: { line: 2, character: closeParen }, end: { line: 2, character: closeParen + 7 } };
  assert.deepEqual(await workspace.functionsInRange({ ...selection, range: argsOnly }), []);
  await fs.writeFile(path.join(root, source.file), '// new line\n' + first);
  await assert.rejects(() => workspace.functionsInRange(selection), { code: 'SOURCE_CHANGED' });
});

test('deleting a whole range note removes its association and preserves its referenced function note', async (t) => {
  const { workspace } = await fixture(t);
  const source = await workspace.readSource('component/qspi.c');
  const found = await workspace.resolveFunction(source.file, { name: 'fcntl', line: 3 });
  const fn = await workspace.ensureFunction(found.candidates[0], { libraryRoot: '.', body: '函数说明' });
  const range = lineRange(source.text, 3, 4);
  const note = await workspace.createRange({ file: source.file, range, sourceRevision: source.revision,
    body: '选区里的引用 ' + functionLink(fn) });
  await assert.rejects(() => workspace.deleteRange(refOf(note), { expectedRevision: 'stale' }), { code: 'NOTE_CHANGED' });
  await workspace.deleteRange(refOf(note), { expectedRevision: note.revision });
  assert.deepEqual(await workspace.exactRange(source.file, range), []);
  assert.equal((await workspace.get(refOf(fn))).body, '函数说明');
  assert.deepEqual((await workspace.referenceReport(refOf(fn))).references, []);
});
