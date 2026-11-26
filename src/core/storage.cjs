'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const lockfile = require('proper-lockfile');
const MarkdownIt = require('markdown-it');
const { CodeNoteError, hash, normalize } = require('./anchors.cjs');

const LIBRARY_DIR = '.code_note';
const MANIFEST = 'library.json';
const FORMAT = 1;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASSET_NAME = /^[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/;
const markdown = new MarkdownIt({ html: false });

const slash = (value) => value.split(path.sep).join('/');
const relative = (root, value) => slash(path.relative(root, value)) || '.';

function isInside(root, value) {
  const segment = path.relative(root, value);
  return segment === '' || (!path.isAbsolute(segment) && segment !== '..' && !segment.startsWith('..' + path.sep));
}

function within(root, value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new CodeNoteError('INVALID_PATH', '请提供工作区中的路径。');
  }
  const result = path.resolve(root, value);
  if (!isInside(root, result)) throw new CodeNoteError('OUTSIDE_WORKSPACE', '位置超出当前工作区。', { path: value });
  return result;
}

async function exists(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

async function withinReal(root, value) {
  const target = within(root, value);
  let real;
  try {
    real = await fs.realpath(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new CodeNoteError('NOT_FOUND', '工作区中找不到这个位置。', { path: relative(root, target) });
    }
    throw error;
  }
  if (!isInside(root, real)) throw new CodeNoteError('OUTSIDE_WORKSPACE', '路径指向工作区以外。', { path: value });
  return real;
}

async function atomicWrite(file, content) {
  const pending = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(pending, content, { flag: 'wx' });
    await fs.rename(pending, file);
  } finally {
    await fs.unlink(pending).catch(() => {});
  }
}

async function withLibraryLock(directory, fn) {
  let release;
  try {
    release = await lockfile.lock(directory, {
      lockfilePath: path.join(directory, '.write.lock'),
      stale: 30000,
      retries: { retries: 8, minTimeout: 30, maxTimeout: 300 }
    });
  } catch (error) {
    if (error.code === 'ELOCKED') throw new CodeNoteError('LIBRARY_BUSY', '笔记库正在写入，请重试。');
    throw error;
  }
  try {
    return await fn();
  } finally {
    await release();
  }
}

async function readLibrary(root) {
  const directory = path.join(root, LIBRARY_DIR);
  const directoryStat = await exists(directory);
  if (!directoryStat) return undefined;
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new CodeNoteError('INVALID_LIBRARY', '.code_note 应该是普通目录。', { path: relative(root, directory) });
  }
  const file = path.join(directory, MANIFEST);
  const manifestStat = await exists(file);
  if (!manifestStat) return undefined;
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new CodeNoteError('INVALID_LIBRARY', '笔记库配置文件不可读取。');
  let data;
  try {
    data = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    throw new CodeNoteError('INVALID_LIBRARY', '笔记库配置损坏。', { path: directory });
  }
  if (data.format !== FORMAT || !ID.test(data.id)) {
    throw new CodeNoteError('INVALID_LIBRARY', '笔记库标识或数据格式不受支持。', { path: directory });
  }
  return { root, directory, id: data.id, format: data.format };
}

async function initLibrary(root) {
  const directory = path.join(root, LIBRARY_DIR);
  await fs.mkdir(directory, { recursive: true });
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new CodeNoteError('INVALID_LIBRARY', '.code_note 应该是普通目录。');
  }
  return withLibraryLock(directory, async () => {
    const existing = await readLibrary(root);
    if (existing) return { ...existing, created: false };
    const data = { format: FORMAT, id: randomUUID() };
    await atomicWrite(path.join(directory, MANIFEST), JSON.stringify(data, null, 2) + '\n');
    return { root, directory, ...data, created: true };
  });
}

function normalizeBody(body) {
  if (typeof body !== 'string') throw new CodeNoteError('INVALID_BODY', '笔记正文必须是 Markdown 文字。');
  const text = normalize(body);
  if (Buffer.byteLength(text) > 2_000_000) throw new CodeNoteError('NOTE_TOO_LONG', 'Markdown 正文超过 2 MB。');
  return text;
}

function safeAsset(name, data) {
  if (!ASSET_NAME.test(name) || !Buffer.isBuffer(data) || data.length > 12_000_000 ||
      !data.length || hash(data) !== name.slice(0, 64)) {
    throw new CodeNoteError('INVALID_ASSET', '截图数据或文件名无效。');
  }
}

function makeAsset(data) {
  let suffix;
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) suffix = 'png';
  else if (data[0] === 255 && data[1] === 216 && data[2] === 255) suffix = 'jpg';
  else if (/^GIF8[79]a$/.test(data.subarray(0, 6).toString('ascii'))) suffix = 'gif';
  else if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') suffix = 'webp';
  if (!suffix) throw new CodeNoteError('INVALID_ASSET', '请粘贴 PNG、JPG、GIF 或 WebP 图片。');
  const name = hash(data) + '.' + suffix;
  safeAsset(name, data);
  return { name, data, relativePath: '../assets/' + name };
}

async function storageDirectory(library, name, create) {
  const directory = path.join(library.directory, name);
  if (create) await fs.mkdir(directory, { recursive: true });
  const status = await exists(directory);
  if (status && (!status.isDirectory() || status.isSymbolicLink())) {
    throw new CodeNoteError('INVALID_LIBRARY', '笔记库中的目录不可用。', { path: directory });
  }
  return status ? directory : undefined;
}

async function storeAssets(library, assets) {
  if (!assets?.length) return;
  const directory = await storageDirectory(library, 'assets', true);
  for (const { name, data } of assets) {
    safeAsset(name, data);
    const target = path.join(directory, name);
    const existing = await exists(target);
    if (!existing) await atomicWrite(target, data);
    else if (!existing.isFile() || existing.isSymbolicLink() || hash(await fs.readFile(target)) !== name.slice(0, 64)) {
      throw new CodeNoteError('INVALID_ASSET', '截图同名文件内容不同。', { name });
    }
  }
}

async function assetPath(library, name) {
  if (!ASSET_NAME.test(name)) return undefined;
  const directory = await storageDirectory(library, 'assets', false);
  if (!directory) return undefined;
  const filename = path.join(directory, name);
  const file = await exists(filename);
  return file?.isFile() && !file.isSymbolicLink() ? filename : undefined;
}

function titleOf(note) {
  const first = note.body.match(/^\s*#\s+([^\n]+)/);
  return first?.[1].trim().slice(0, 100) || (note.kind === 'function' ? note.symbol.name + '()' :
    path.basename(note.anchor.file) + ' · ' + (note.anchor.range.start.line + 1) + ' 行');
}

function parseNote(library, id, text) {
  const normalized = normalize(text);
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(normalized);
  let meta;
  try { meta = match && JSON.parse(match[1]); } catch { /* an invalid header is surfaced below */ }
  if (!meta || meta.id !== id || meta.format !== FORMAT ||
      !['range', 'function', 'redirect', 'binding'].includes(meta.kind) ||
      (meta.kind !== 'redirect' && (!meta.anchor || !meta.anchor.range || typeof meta.anchor.file !== 'string' ||
        typeof meta.anchor.text !== 'string' || typeof meta.anchor.before !== 'string' || typeof meta.anchor.after !== 'string')) ||
      (meta.kind === 'function' && !meta.symbol?.name) ||
      (['redirect', 'binding'].includes(meta.kind) && (!ID.test(meta.target?.libraryId) || !ID.test(meta.target?.noteId)))) {
    throw new CodeNoteError('INVALID_NOTE', '笔记的关联信息无法解析。', { libraryId: library.id, noteId: id });
  }
  return { ...meta, libraryId: library.id, body: match[2], revision: hash(normalized) };
}

async function notePath(library, id, create = false) {
  if (!ID.test(id)) throw new CodeNoteError('INVALID_NOTE_ID', '笔记 ID 无效。');
  const directory = await storageDirectory(library, 'notes', create);
  return directory && path.join(directory, id + '.md');
}

async function readNote(library, id) {
  const file = await notePath(library, id);
  if (!file) return undefined;
  const status = await exists(file);
  if (!status) return undefined;
  if (!status.isFile() || status.isSymbolicLink()) {
    throw new CodeNoteError('INVALID_NOTE', '笔记位置不可读取。', { noteId: id });
  }
  return parseNote(library, id, await fs.readFile(file, 'utf8'));
}

async function writeNote(library, meta, body) {
  const text = '---\n' + JSON.stringify({ ...meta, format: FORMAT }, null, 2) + '\n---\n' + normalizeBody(body);
  const file = await notePath(library, meta.id, true);
  const status = await exists(file);
  if (status && (!status.isFile() || status.isSymbolicLink())) throw new CodeNoteError('INVALID_NOTE', '笔记位置不可写入。');
  await atomicWrite(file, text);
  return parseNote(library, meta.id, text);
}

async function readLibraryNotes(library) {
  const directory = await storageDirectory(library, 'notes', false);
  if (!directory) return { notes: [], issues: [] };
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const notes = [];
  const issues = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -3);
    if (!ID.test(id)) continue;
    try {
      const note = await readNote(library, id);
      if (note) notes.push(note);
    } catch (error) {
      if (error.code !== 'INVALID_NOTE') throw error;
      issues.push({ message: error.message, libraryId: library.id, noteId: id });
    }
  }
  return { notes, issues };
}

function functionReference(href) {
  const match = /^codenote:fn\/([^/]+)\/([^/]+)$/.exec(href ?? '');
  return match && ID.test(match[1]) && ID.test(match[2]) ? { libraryId: match[1], noteId: match[2] } : undefined;
}

function functionLink(note) {
  return '[' + note.symbol.name + '()](codenote:fn/' + note.libraryId + '/' + note.id + ')';
}

function referencesIn(body) {
  const refs = [];
  for (const token of markdown.parse(body, {})) {
    if (token.type !== 'inline') continue;
    for (const child of token.children ?? []) {
      if (child.type !== 'link_open') continue;
      const target = functionReference(child.attrGet('href'));
      if (target) refs.push({ ...target, line: (token.map?.[0] ?? 0) + 1 });
    }
  }
  return refs;
}

module.exports = {
  LIBRARY_DIR, ID, relative, isInside, within, withinReal, exists, withLibraryLock, readLibrary, initLibrary,
  normalizeBody, makeAsset, assetPath, storeAssets, titleOf, notePath, readNote, writeNote, readLibraryNotes,
  functionReference, functionLink, referencesIn
};
