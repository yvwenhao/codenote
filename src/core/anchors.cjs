'use strict';

const { createHash } = require('node:crypto');

class CodeNoteError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'CodeNoteError';
    this.code = code;
    if (details) this.details = details;
  }
}

const normalize = (text) => text.replace(/\r\n?/g, '\n');
const hash = (text) => createHash('sha256').update(text).digest('hex');

function sourceText(data) {
  try {
    return normalize(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    return normalize(new TextDecoder('gb18030', { fatal: true }).decode(data));
  }
}

function linesOf(text) {
  const lines = text.split('\n');
  const starts = [0];
  for (let line = 1; line < lines.length; line++) starts.push(starts[line - 1] + lines[line - 1].length + 1);
  return { lines, starts };
}

function offsetAt(map, position) {
  const { line, character } = position || {};
  if (!Number.isInteger(line) || line < 0 || line >= map.lines.length ||
      !Number.isInteger(character) || character < 0 || character > map.lines[line].length) {
    throw new CodeNoteError('INVALID_RANGE', '给出的源码位置超出了文件范围。', { position });
  }
  return map.starts[line] + character;
}

function positionAt(map, offset) {
  let low = 0;
  let high = map.starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (map.starts[middle] <= offset) low = middle;
    else high = middle;
  }
  return { line: low, character: offset - map.starts[low] };
}

function rangeAt(text, start, end) {
  const map = linesOf(text);
  return { start: positionAt(map, start), end: positionAt(map, end) };
}

function lineRange(text, first, last) {
  const map = linesOf(text);
  const start = { line: first - 1, character: 0 };
  const end = { line: last - 1, character: map.lines[last - 1]?.length };
  if (offsetAt(map, start) >= offsetAt(map, end)) {
    throw new CodeNoteError('INVALID_RANGE', '请选择含有代码的范围。');
  }
  return { start, end };
}

function capture(file, text, range) {
  const map = linesOf(text);
  const start = offsetAt(map, range.start);
  const end = offsetAt(map, range.end);
  if (start >= end || !text.slice(start, end).trim()) {
    throw new CodeNoteError('INVALID_RANGE', '请选择含有代码的范围。');
  }
  return {
    file,
    range,
    text: text.slice(start, end),
    before: text.slice(Math.max(map.starts[Math.max(0, range.start.line - 3)], start - 640), start),
    after: text.slice(end, Math.min(map.starts[range.end.line + 4] ?? text.length, end + 640)),
    sourceRevision: hash(text)
  };
}

function matches(text, fragment, limit = 64) {
  if (!fragment) return { offsets: [], overflow: false };
  const offsets = [];
  for (let at = text.indexOf(fragment); at >= 0; at = text.indexOf(fragment, at + 1)) {
    if (offsets.length === limit) return { offsets, overflow: true };
    offsets.push(at);
  }
  return { offsets, overflow: false };
}

function commonPrefix(a, b) {
  let count = 0;
  while (count < Math.min(a.length, b.length) && a[count] === b[count]) count++;
  return count;
}

function commonSuffix(a, b) {
  let count = 0;
  while (count < Math.min(a.length, b.length) && a[a.length - count - 1] === b[b.length - count - 1]) count++;
  return count;
}

function surroundingCandidate(anchor, text) {
  const before = anchor.before;
  const after = anchor.after;
  if (!before.trim() || !after.trim()) return undefined;
  const left = matches(text, before, 32);
  const right = matches(text, after, 32);
  if (left.overflow || right.overflow) return undefined;
  const possible = [];
  for (const at of left.offsets) {
    const start = at + before.length;
    const end = right.offsets.find((candidate) => candidate >= start);
    if (end !== undefined && end - start <= anchor.text.length + 4000) possible.push({ start, end });
  }
  return possible.length === 1 ? possible[0] : undefined;
}

function locate(anchor, text) {
  if (text == null) return { state: 'missing', reason: '原源码文件找不到', candidates: [] };
  const sourceRevision = hash(text);
  const map = linesOf(text);
  if (sourceRevision === anchor.sourceRevision) return { state: 'ok', sourceRevision, range: anchor.range };

  const candidate = (start, end) => ({
    range: { start: positionAt(map, start), end: positionAt(map, end) },
    text: text.slice(start, end)
  });
  const confirmed = (found) => ({
    state: JSON.stringify(found.range) === JSON.stringify(anchor.range) ? 'ok' : 'moved',
    sourceRevision, range: found.range
  });

  const bounded = surroundingCandidate(anchor, text);
  if (bounded) {
    const found = candidate(bounded.start, bounded.end);
    if (found.text === anchor.text) return confirmed(found);
    const inside = matches(found.text, anchor.text, 2);
    if (!inside.overflow && inside.offsets.length === 1) {
      const start = inside.offsets[0];
      const end = start + anchor.text.length;
      const addedBefore = found.text.slice(0, start);
      const addedAfter = found.text.slice(end);
      if ((!addedBefore || addedBefore.endsWith('\n')) && (!addedAfter || addedAfter.startsWith('\n'))) {
        return confirmed(candidate(bounded.start + start, bounded.start + end));
      }
    }
    // Both sides identify the original location even when the same old text occurs elsewhere.
    return { state: 'review', reason: '关联片段内容已变动', sourceRevision, candidate: found, candidates: [] };
  }

  const exact = matches(text, anchor.text);
  if (!exact.overflow && exact.offsets.length === 1) {
    const start = exact.offsets[0];
    return confirmed(candidate(start, start + anchor.text.length));
  }
  if (!exact.overflow && exact.offsets.length > 1) {
    const scored = exact.offsets.map((start) => {
      const end = start + anchor.text.length;
      return { start, end, score: commonSuffix(anchor.before, text.slice(Math.max(0, start - anchor.before.length), start))
        + commonPrefix(anchor.after, text.slice(end, end + anchor.after.length)) };
    }).sort((a, b) => b.score - a.score);
    if (scored[0].score >= 8 && scored[0].score > scored[1].score) {
      return confirmed(candidate(scored[0].start, scored[0].end));
    }
  }
  let guessed;
  if (!exact.offsets.length) {
    try {
      const start = offsetAt(map, anchor.range.start);
      const end = offsetAt(map, anchor.range.end);
      if (end > start) guessed = candidate(start, end);
    } catch { /* the user can still rebind from the original snapshot */ }
  }
  return {
    state: 'review',
    ...(guessed ? { candidate: guessed } : {}),
    reason: exact.offsets.length ? '找到了多处相同代码，请选择正确位置' : '找不到原片段，请选中当前代码重新关联',
    sourceRevision,
    candidates: exact.offsets.slice(0, 12).map((start) => candidate(start, start + anchor.text.length))
  };
}

module.exports = { CodeNoteError, normalize, sourceText, hash, linesOf, offsetAt, positionAt, rangeAt, lineRange, capture, locate };
