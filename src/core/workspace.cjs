'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { CodeNoteError, sourceText, hash, capture, locate, lineRange, linesOf, offsetAt } = require('./anchors.cjs');
const {
  LIBRARY_DIR, relative, isInside, within, withinReal, exists, initLibrary, readLibrary, withLibraryLock,
  normalizeBody, assetPath, storeAssets, titleOf, notePath, readNote, writeNote, readLibraryNotes,
  referencesIn, functionLink
} = require('./storage.cjs');
const { parseC, occurrenceView, pickOccurrence, definitionTarget, systemHeader } = require('./c-source.cjs');

const ignoredDirectories = new Set(['.git', '.svn', '.hg', '.vscode', 'node_modules', LIBRARY_DIR]);
const cFile = (file) => /\.(?:c|h)$/i.test(file);
const refOf = (note) => ({ libraryId: note.libraryId, noteId: note.id });
const refKey = (ref) => ref.libraryId + '/' + ref.noteId;
const sameRange = (a, b) => a.start.line === b.start.line && a.start.character === b.start.character &&
  a.end.line === b.end.line && a.end.character === b.end.character;

function targetKey(target) {
  if (target.schema === 'system') return 'system:' + target.header + '/' + target.name;
  if (target.schema === 'manual') return 'manual:' + target.name + '@' + target.file;
  return 'definition:' + target.file + ':' + target.name + ':' + (target.discriminator || '');
}

class Workspace {
  static async open(root) {
    const directory = await fs.realpath(path.resolve(root));
    if (!(await fs.stat(directory)).isDirectory()) throw new CodeNoteError('INVALID_WORKSPACE', '工作区必须是一个目录。');
    return new Workspace(directory);
  }

  constructor(root) {
    this.root = root;
    this.tree = undefined;
    this.parsed = new Map();
  }

  invalidate(file) {
    if (file === undefined) {
      this.tree = undefined;
      this.parsed.clear();
    } else {
      this.parsed.delete(relative(this.root, within(this.root, file)));
      if (!cFile(file)) this.tree = undefined;
    }
  }

  async scan({ refresh = false } = {}) {
    if (!refresh && this.tree && Date.now() - this.tree.time < 12000) return this.tree.result;
    const folders = [this.root];
    const libraries = [];
    const files = [];
    const issues = [];
    while (folders.length) {
      const directory = folders.pop();
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') issues.push({ path: relative(this.root, directory), message: error.code ?? error.message });
        continue;
      }
      if (entries.some((entry) => entry.name === LIBRARY_DIR)) {
        try {
          const library = await readLibrary(directory);
          if (library) libraries.push(library);
        } catch (error) {
          issues.push({ path: relative(this.root, directory), message: error.message });
        }
      }
      for (const entry of entries) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) folders.push(full);
        else if (entry.isFile() && cFile(entry.name)) files.push(relative(this.root, full));
      }
    }
    libraries.sort((a, b) => a.root.localeCompare(b.root));
    files.sort();
    const result = { libraries, files, issues };
    this.tree = { time: Date.now(), result };
    return result;
  }

  describeLibrary(library) {
    return { id: library.id, root: relative(this.root, library.root), path: library.directory };
  }

  async listLibraries() {
    const tree = await this.scan();
    return { libraries: tree.libraries.map((library) => this.describeLibrary(library)), issues: tree.issues };
  }

  async init(directory = '.') {
    const root = await withinReal(this.root, directory);
    if (!(await fs.stat(root)).isDirectory()) throw new CodeNoteError('INVALID_DIRECTORY', '请在目录上初始化笔记库。');
    const result = await initLibrary(root);
    this.tree = undefined;
    return { ...this.describeLibrary(result), created: result.created };
  }

  async nearestRoot(file) {
    let directory = path.dirname(within(this.root, file));
    while (isInside(this.root, directory)) {
      const noteDirectory = await exists(path.join(directory, LIBRARY_DIR));
      if (noteDirectory) {
        if (!noteDirectory.isDirectory() || noteDirectory.isSymbolicLink()) {
          throw new CodeNoteError('INVALID_LIBRARY', '.code_note 应该是普通目录。', { directory });
        }
        return directory;
      }
      if (directory === this.root) break;
      directory = path.dirname(directory);
    }
    return this.root;
  }

  async libraryFor(file, requestedRoot) {
    const root = requestedRoot === undefined ? await this.nearestRoot(file) : await withinReal(this.root, requestedRoot);
    if (!isInside(root, within(this.root, file))) {
      throw new CodeNoteError('OUTSIDE_LIBRARY', '选中的代码在指定笔记库的管理目录以外。', { file, libraryRoot: relative(this.root, root) });
    }
    const library = await readLibrary(root) ?? await initLibrary(root);
    if (library.created) this.tree = undefined;
    return library;
  }

  async libraryById(id, refresh = false) {
    let matches = (await this.scan({ refresh })).libraries.filter((library) => library.id === id);
    if (!matches.length && !refresh) matches = (await this.scan({ refresh: true })).libraries.filter((library) => library.id === id);
    if (matches.length === 0) throw new CodeNoteError('LIBRARY_UNAVAILABLE', '笔记库未连接。', { libraryId: id });
    if (matches.length !== 1) {
      throw new CodeNoteError('DUPLICATE_LIBRARY', '发现多个目录使用相同的笔记库 ID。', { libraryId: id, roots: matches.map((library) => relative(this.root, library.root)) });
    }
    const current = await readLibrary(matches[0].root);
    if (current?.id === id) return current;
    if (!refresh) return this.libraryById(id, true);
    throw new CodeNoteError('LIBRARY_UNAVAILABLE', '笔记库未连接。', { libraryId: id });
  }

  async allNotes({ refresh = false } = {}) {
    const scan = await this.scan({ refresh });
    const issues = [...scan.issues];
    const notes = [];
    const duplicates = new Set(scan.libraries.filter((library, index) =>
      scan.libraries.findIndex((candidate) => candidate.id === library.id) !== index).map((library) => library.id));
    for (const library of scan.libraries) {
      if (duplicates.has(library.id)) {
        issues.push({ path: relative(this.root, library.root), message: '笔记库 ID 重复' });
        continue;
      }
      const current = await readLibrary(library.root);
      if (!current || current.id !== library.id) continue;
      const available = await readLibraryNotes(current);
      notes.push(...available.notes.map((note) => ({ note, library: current })));
      issues.push(...available.issues);
    }
    return { notes, issues, libraries: scan.libraries };
  }

  async lookup(ref, trail = []) {
    if (trail.includes(refKey(ref)) || trail.length > 12) throw new CodeNoteError('MIGRATION_LOOP', '笔记迁移记录存在循环。');
    const library = await this.libraryById(ref.libraryId);
    const note = await readNote(library, ref.noteId);
    if (!note) throw new CodeNoteError('NOTE_NOT_FOUND', '找不到这篇笔记。', ref);
    return note.kind === 'redirect' ? this.lookup(note.target, [...trail, refKey(ref)]) : { note, library };
  }

  fileFor(note, library) {
    return relative(this.root, within(library.root, note.anchor.file));
  }

  async readSource(file) {
    const real = await withinReal(this.root, file);
    if (!cFile(real) || !(await fs.stat(real)).isFile()) throw new CodeNoteError('NOT_C_SOURCE', '请选择 C 源文件或头文件。', { file });
    const status = await fs.stat(real);
    if (status.size > 8_000_000) throw new CodeNoteError('SOURCE_TOO_LARGE', '这份 C 源码超过 8 MB。', { file });
    const data = await fs.readFile(real);
    let text;
    try { text = sourceText(data); } catch { throw new CodeNoteError('SOURCE_ENCODING', '无法读取这个文件的编码。', { file }); }
    return { file: relative(this.root, real), text, revision: hash(text) };
  }

  async requireSource(file, expected) {
    const source = await this.readSource(file);
    if (typeof expected !== 'string' || source.revision !== expected) {
      throw new CodeNoteError('SOURCE_CHANGED', '读取后源码已经变化，请重新读取并确认关联。', { file: source.file, expected, actual: source.revision });
    }
    return source;
  }

  async inspect(note, library) {
    const file = this.fileFor(note, library);
    let source;
    try {
      source = await this.readSource(file);
    } catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
    }
    return { file, ...locate(note.anchor, source?.text) };
  }

  async view(note, library) {
    return { ...note, title: titleOf(note), library: this.describeLibrary(library), source: await this.inspect(note, library) };
  }

  async get(ref) {
    const { note, library } = await this.lookup(ref);
    if (!['range', 'function'].includes(note.kind)) throw new CodeNoteError('NOTE_NOT_FOUND', '这是关联记录，请打开目标笔记。');
    return this.view(note, library);
  }

  async list({ file, query = '', includeEmpty = false, status } = {}) {
    const all = await this.allNotes();
    const text = query.trim().toLowerCase();
    const filterFile = file ? relative(this.root, await withinReal(this.root, file)) : undefined;
    const matches = [];
    const issues = [...all.issues];
    for (const { note, library } of all.notes) {
      if (!['range', 'function'].includes(note.kind) || (!includeEmpty && note.empty)) continue;
      if (filterFile && this.fileFor(note, library) !== filterFile) continue;
      if (text && !(titleOf(note) + ' ' + (note.symbol?.name ?? '') + ' ' + note.body).toLowerCase().includes(text)) continue;
      try {
        const view = await this.view(note, library);
        if (status !== 'review' || ['review', 'missing'].includes(view.source.state)) matches.push(view);
      } catch (error) {
        issues.push({ noteId: note.id, libraryId: library.id, message: error.message });
      }
    }
    return { notes: matches, issues };
  }

  async exactRange(file, range) {
    const { notes } = await this.list({ file });
    return notes.filter((note) => note.kind === 'range' && note.source.range && sameRange(note.source.range, range));
  }

  async createRange({ file, range, sourceRevision, body, assets, libraryRoot }) {
    const source = await this.requireSource(file, sourceRevision);
    normalizeBody(body);
    if (!body.trim()) throw new CodeNoteError('EMPTY_NOTE', '请写下笔记正文。');
    capture(source.file, source.text, range);
    const matching = await this.exactRange(source.file, range);
    if (matching.length) throw new CodeNoteError('NOTE_EXISTS', '这个选区已经有笔记。', { candidates: matching.map(refOf) });
    const library = await this.libraryFor(source.file, libraryRoot);
    return withLibraryLock(library.directory, async () => {
      const current = await this.requireSource(source.file, sourceRevision);
      const existing = await this.exactRange(source.file, range);
      if (existing.length) throw new CodeNoteError('NOTE_EXISTS', '这个选区已经有笔记。', { candidates: existing.map(refOf) });
      const anchor = capture(relative(library.root, within(this.root, current.file)), current.text, range);
      await storeAssets(library, assets);
      const saved = await writeNote(library, { id: randomUUID(), kind: 'range', anchor }, body);
      return this.view(saved, library);
    });
  }

  async parsedSource(file, alreadyRead) {
    const source = alreadyRead ?? await this.readSource(file);
    const cached = this.parsed.get(source.file);
    if (cached?.revision === source.revision) return { source, parsed: cached.parsed };
    const parsed = await parseC(source.text);
    if (this.parsed.size >= 3000) this.parsed.clear();
    this.parsed.set(source.file, { revision: source.revision, parsed });
    return { source, parsed };
  }

  async functionsInRange({ file, range, sourceRevision }) {
    if (!range) throw new CodeNoteError('NEEDS_REVIEW', '请先复核这篇笔记关联的选区。');
    const source = await this.requireSource(file, sourceRevision);
    const { parsed } = await this.parsedSource(source.file, source);
    const map = linesOf(source.text);
    const start = offsetAt(map, range.start);
    const end = offsetAt(map, range.end);
    const groups = new Map();
    for (const occurrence of parsed.occurrences) {
      if (occurrence.start < start || occurrence.end > end) continue;
      if (!groups.has(occurrence.name)) groups.set(occurrence.name, []);
      groups.get(occurrence.name).push(occurrence);
    }
    return [...groups.values()].flatMap((group) => {
      const first = group[0];
      const canGroup = group.every((item) => item.kind === 'call' && !item.indirect) &&
        !parsed.dynamic.has(first.name) &&
        parsed.occurrences.filter((item) => item.kind === 'definition' && item.name === first.name).length <= 1;
      const items = canGroup ? [first] : group;
      return items.map((item) => ({
        ...occurrenceView(source, item), file: source.file, sourceRevision: source.revision,
        count: canGroup ? group.length : 1
      }));
    });
  }

  async definitionCandidates({ name, query = '', limit = 80 } = {}) {
    const { files, issues } = await this.scan();
    const matches = [];
    const filter = query.toLowerCase();
    for (let at = 0; at < files.length && matches.length < limit; at += 24) {
      const chunk = await Promise.all(files.slice(at, at + 24).map(async (file) => {
        try {
          const source = await this.readSource(file);
          if (name && !source.text.includes(name)) return [];
          if (!name && filter && !source.text.toLowerCase().includes(filter)) return [];
          const { parsed } = await this.parsedSource(file, source);
          const definitions = parsed.occurrences.filter((item) => item.kind === 'definition');
          return definitions.filter((item) => name ? item.name === name : item.name.toLowerCase().includes(filter))
            .map((item) => definitionTarget(source, item, definitions.filter((other) => other.name === item.name).length));
        } catch (error) {
          if (error.code === 'C_PARSER') throw error;
          return [];
        }
      }));
      matches.push(...chunk.flat());
    }
    return { candidates: matches.slice(0, limit), truncated: matches.length >= limit, issues };
  }

  async includeFiles(source, parsed) {
    const tree = await this.scan();
    const visited = new Set([source.file]);
    const headers = new Set();
    const queue = [{ source, parsed }];
    const suffixFiles = tree.files.filter((file) => /\.h$/i.test(file));
    while (queue.length && visited.size < 100) {
      const item = queue.shift();
      for (const include of item.parsed.includes) {
        const direct = path.posix.normalize(path.posix.join(path.posix.dirname(item.source.file), include.file));
        const suffix = suffixFiles.filter((file) => file === include.file || file.endsWith('/' + include.file));
        const file = suffixFiles.includes(direct) ? direct : suffix.length === 1 ? suffix[0] : undefined;
        if (!file) {
          if (include.system) headers.add(include.file);
          continue;
        }
        if (visited.has(file)) continue;
        visited.add(file);
        try { queue.push(await this.parsedSource(file)); } catch { /* unresolved headers stay unconfirmed */ }
      }
    }
    return { files: visited, headers };
  }

  async existingForTarget(target, all) {
    all ??= await this.allNotes();
    return all.notes.filter(({ note, library }) => {
      if (note.kind !== 'function') return false;
      const symbol = { ...note.symbol, file: this.fileFor(note, library) };
      if (symbol.schema === 'manual' || target.schema === 'manual') return false;
      return targetKey(symbol) === targetKey(target);
    });
  }

  async resolveFunction(file, selection) {
    const { source, parsed } = await this.parsedSource(file);
    const found = pickOccurrence(source, parsed, selection);
    const occurrence = occurrenceView(source, found);
    const here = { file: source.file, sourceRevision: source.revision, ...occurrence };
    const all = await this.allNotes();
    const bindings = [];
    for (const { note, library } of all.notes) {
      if (note.kind !== 'binding' || this.fileFor(note, library) !== source.file) continue;
      const position = locate(note.anchor, source.text);
      if (position.range && sameRange(position.range, occurrence.anchorRange)) bindings.push(note.target);
    }
    const byBinding = [...new Map(bindings.map((binding) => [refKey(binding), binding])).values()];
    if (byBinding.length === 1) return { here, existing: byBinding, candidates: [], resolved: true };

    let candidates = [];
    let resolved = false;
    const localDefinitions = parsed.occurrences.filter((item) => item.kind === 'definition' && item.name === found.name);
    if (found.kind === 'definition') {
      candidates = [definitionTarget(source, found, localDefinitions.length)];
      resolved = true;
    } else if (localDefinitions.length && !found.indirect && !parsed.dynamic.has(found.name)) {
      candidates = localDefinitions.map((definition) => definitionTarget(source, definition, localDefinitions.length));
      resolved = candidates.length === 1;
    } else if (!found.indirect && !parsed.dynamic.has(found.name) && !parsed.occurrences.some((item) =>
      item.kind === 'declaration' && item.static && item.name === found.name)) {
      const nearby = await this.includeFiles(source, parsed);
      const allDefinitions = await this.definitionCandidates({ name: found.name });
      const visible = allDefinitions.candidates.filter((item) => !item.static || nearby.files.has(item.file));
      const header = systemHeader(found.name);
      if (header && nearby.headers.has(header)) {
        visible.push({ schema: 'system', name: found.name, header, file: source.file,
          range: occurrence.anchorRange, sourceRevision: source.revision });
      }
      candidates = visible;
      resolved = visible.length === 1 && !allDefinitions.truncated && !allDefinitions.issues.length;
    }
    if (!candidates.length) candidates = [{ schema: 'manual', name: found.name, file: source.file,
      range: occurrence.anchorRange, sourceRevision: source.revision }];

    const fromTargets = (await Promise.all(candidates.map((candidate) => this.existingForTarget(candidate, all)))).flat().map(({ note }) => refOf(note));
    const manualChoices = resolved ? [] :
      all.notes.filter(({ note }) => note.kind === 'function' && note.symbol.name === found.name).map(({ note }) => refOf(note));
    const existing = [...new Map([...byBinding, ...fromTargets, ...manualChoices].map((ref) => [refKey(ref), ref])).values()];
    return { here, existing, candidates, resolved: resolved && existing.length <= 1 };
  }

  async ensureFunction(target, { libraryRoot, body = '', assets } = {}) {
    normalizeBody(body);
    if (target.schema !== 'definition' && libraryRoot === undefined) {
      throw new CodeNoteError('LIBRARY_REQUIRED', '请为外部或手动关联的函数选择笔记库。', await this.listLibraries());
    }
    const source = await this.requireSource(target.file, target.sourceRevision);
    const existing = await this.existingForTarget(target);
    if (existing.length) {
      if (existing.length !== 1 || body.trim()) {
        throw new CodeNoteError('NOTE_EXISTS', '这个函数已有笔记，请打开后再更新。', { candidates: existing.map(({ note }) => refOf(note)) });
      }
      return this.view(existing[0].note, existing[0].library);
    }
    const library = await this.libraryFor(source.file, libraryRoot);
    return withLibraryLock(library.directory, async () => {
      const current = await this.requireSource(source.file, target.sourceRevision);
      const latest = await this.existingForTarget(target);
      if (latest.length) {
        if (latest.length !== 1 || body.trim()) throw new CodeNoteError('NOTE_EXISTS', '这个函数已有笔记。', { candidates: latest.map(({ note }) => refOf(note)) });
        return this.view(latest[0].note, latest[0].library);
      }
      const file = relative(library.root, within(this.root, current.file));
      const anchor = capture(file, current.text, target.range);
      const { schema, name, header, discriminator, static: local } = target;
      const symbol = { schema, name, header, discriminator, static: local };
      await storeAssets(library, assets);
      const saved = await writeNote(library, { id: randomUUID(), kind: 'function', anchor, symbol, empty: !body.trim() }, body);
      return this.view(saved, library);
    });
  }

  async bindFunction({ here, ref }) {
    const { note } = await this.lookup(ref);
    if (note.kind !== 'function') throw new CodeNoteError('INVALID_FUNCTION', '目标需要是一篇函数笔记。');
    const source = await this.requireSource(here.file, here.sourceRevision);
    const library = await this.libraryFor(source.file);
    return withLibraryLock(library.directory, async () => {
      const current = await this.requireSource(source.file, here.sourceRevision);
      const records = await readLibraryNotes(library);
      const file = relative(library.root, within(this.root, current.file));
      const existing = records.notes.find((item) => {
        if (item.kind !== 'binding' || item.anchor.file !== file) return false;
        const found = locate(item.anchor, current.text);
        return found.range && sameRange(found.range, here.anchorRange);
      });
      const anchor = capture(file, current.text, here.anchorRange);
      await writeNote(library, { id: existing?.id ?? randomUUID(), kind: 'binding', anchor, target: refOf(note) }, '');
      return refOf(note);
    });
  }

  async checkRevisions(note, library, expectedRevision, expectedSourceRevision) {
    if (note.revision !== expectedRevision) {
      throw new CodeNoteError('NOTE_CHANGED', '笔记已被其他入口修改。', { latest: await this.view(note, library) });
    }
    const current = await this.inspect(note, library);
    if (expectedSourceRevision !== (current.sourceRevision ?? null)) {
      throw new CodeNoteError('SOURCE_CHANGED', '关联源码在读取后发生了变化。', { latest: await this.view(note, library) });
    }
  }

  async update(ref, { expectedRevision, expectedSourceRevision, body, assets }) {
    normalizeBody(body);
    if (!body.trim()) throw new CodeNoteError('EMPTY_NOTE', '请写下笔记正文。');
    const target = await this.lookup(ref);
    return withLibraryLock(target.library.directory, async () => {
      const { note, library } = await this.lookup(ref);
      if (library.id !== target.library.id) throw new CodeNoteError('NOTE_CHANGED', '这篇笔记已被迁移，请重新打开。');
      await this.checkRevisions(note, library, expectedRevision, expectedSourceRevision);
      await storeAssets(library, assets);
      const { body: oldBody, libraryId, revision, ...meta } = note;
      if (meta.kind === 'function') meta.empty = false;
      return this.view(await writeNote(library, meta, body), library);
    });
  }

  async rebind(ref, { file, range, expectedRevision, sourceRevision }) {
    const { library: owner } = await this.lookup(ref);
    return withLibraryLock(owner.directory, async () => {
      const { note, library } = await this.lookup(ref);
      if (library.id !== owner.id || note.revision !== expectedRevision) {
        throw new CodeNoteError('NOTE_CHANGED', '笔记已更新，请重新打开后确认关联。', { latest: await this.view(note, library) });
      }
      const source = await this.requireSource(file, sourceRevision);
      if (!isInside(library.root, within(this.root, source.file))) {
        throw new CodeNoteError('OUTSIDE_LIBRARY', '新位置在笔记库范围之外，请先迁移笔记。');
      }
      const anchor = capture(relative(library.root, within(this.root, source.file)), source.text, range);
      const { body, libraryId, revision, ...meta } = note;
      meta.anchor = anchor;
      if (meta.kind === 'function' && meta.symbol.schema === 'definition') {
        const { parsed } = await this.parsedSource(source.file, source);
        const def = parsed.occurrences.filter((entry) => entry.kind === 'definition').find((entry) => {
          const position = occurrenceView(source, entry).range.start;
          return position.line >= range.start.line && position.line <= range.end.line;
        });
        if (def) {
          const target = definitionTarget(source, def, parsed.occurrences.filter((item) => item.kind === 'definition' && item.name === def.name).length);
          meta.symbol = { schema: 'definition', name: def.name, static: def.static, discriminator: target.discriminator };
        }
      }
      return this.view(await writeNote(library, meta, body), library);
    });
  }

  async referenceReport(ref) {
    const { note } = await this.lookup(ref);
    const key = refKey(refOf(note));
    const available = await this.allNotes({ refresh: true });
    const identifiers = new Set([key]);
    for (const entry of available.notes.filter((item) => item.note.kind === 'redirect')) {
      try {
        if (refKey(refOf((await this.lookup(entry.note.target)).note)) === key) identifiers.add(refKey(refOf(entry.note)));
      } catch { /* a disconnected note library is represented in the scan scope */ }
    }
    const references = [];
    for (const { note: item, library } of available.notes) {
      if (!['range', 'function'].includes(item.kind)) continue;
      for (const destination of referencesIn(item.body)) {
        if (identifiers.has(refKey(destination))) {
          references.push({ ...refOf(item), title: titleOf(item), file: this.fileFor(item, library), line: destination.line });
        }
      }
    }
    references.sort((a, b) => (a.file + a.noteId + a.line).localeCompare(b.file + b.noteId + b.line));
    const libraries = available.libraries.map((library) => this.describeLibrary(library));
    return { references, libraries, issues: available.issues, fingerprint: hash(JSON.stringify({ references, libraries })) };
  }

  async deleteRange(ref, { expectedRevision }) {
    const { library: owner } = await this.lookup(ref);
    return withLibraryLock(owner.directory, async () => {
      const { note, library } = await this.lookup(ref);
      if (note.kind !== 'range') throw new CodeNoteError('INVALID_NOTE', '请选择要删除的选区笔记。');
      if (library.id !== owner.id || note.revision !== expectedRevision) {
        throw new CodeNoteError('NOTE_CHANGED', '笔记已更新，请重新确认删除。', { latest: await this.view(note, library) });
      }
      const file = await notePath(library, note.id);
      await fs.unlink(file);
      return refOf(note);
    });
  }

  async deleteFunction(ref, { expectedRevision, fingerprint }) {
    const { library: owner } = await this.lookup(ref);
    return withLibraryLock(owner.directory, async () => {
      const { note, library } = await this.lookup(ref);
      if (note.kind !== 'function') throw new CodeNoteError('INVALID_FUNCTION', '请打开要删除的函数笔记。');
      if (library.id !== owner.id || note.revision !== expectedRevision) {
        throw new CodeNoteError('NOTE_CHANGED', '笔记已更新，请重新确认删除。', { latest: await this.view(note, library) });
      }
      const report = await this.referenceReport(ref);
      if (!fingerprint || fingerprint !== report.fingerprint) {
        throw new CodeNoteError('REFERENCES_CHANGED', '引用清单已变化，请重新查看。', report);
      }
      const { libraryId, revision, body, ...meta } = note;
      return this.view(await writeNote(library, { ...meta, empty: true }, ''), library);
    });
  }

  async moveNote(ref, { directory, expectedRevision }) {
    const original = await this.lookup(ref);
    if (!['function', 'range'].includes(original.note.kind)) throw new CodeNoteError('INVALID_NOTE', '请选择要迁移的笔记。');
    const file = this.fileFor(original.note, original.library);
    const destination = await this.libraryFor(file, directory);
    if (destination.id === original.library.id) return this.view(original.note, original.library);
    const locks = [original.library, destination].sort((a, b) => a.directory.localeCompare(b.directory));
    return withLibraryLock(locks[0].directory, () => withLibraryLock(locks[1].directory, async () => {
      const { note, library } = await this.lookup(ref);
      if (note.revision !== expectedRevision || library.id !== original.library.id) {
        throw new CodeNoteError('NOTE_CHANGED', '笔记已更新，请重新确认迁移。');
      }
      const destinationNote = await readNote(destination, note.id);
      if (destinationNote) throw new CodeNoteError('NOTE_EXISTS', '目标库中已有同一个笔记 ID。');
      const attachments = [...new Set(Array.from(note.body.matchAll(/\.\.\/assets\/([0-9a-f]{64}\.(?:png|jpg|gif|webp))/g), (item) => item[1]))];
      const assets = [];
      for (const name of attachments) {
        const filename = await assetPath(library, name);
        if (filename) assets.push({ name, data: await fs.readFile(filename) });
      }
      await storeAssets(destination, assets);
      const { libraryId, revision, body, ...old } = note;
      const anchor = { ...old.anchor, file: relative(destination.root, within(this.root, file)) };
      const migrated = await writeNote(destination, { ...old, anchor }, body);
      try {
        await writeNote(library, { id: note.id, kind: 'redirect', target: refOf(migrated) }, '');
      } catch (error) {
        const partial = await notePath(destination, note.id);
        if (partial) await fs.unlink(partial).catch(() => {});
        throw error;
      }
      return this.view(migrated, destination);
    }));
  }
}

module.exports = { Workspace, refOf, refKey, cFile, functionLink, targetKey, lineRange };
