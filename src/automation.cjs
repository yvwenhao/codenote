'use strict';

const { z } = require('zod');
const { CodeNoteError, linesOf } = require('./core/anchors.cjs');
const { Workspace, refOf, functionLink, lineRange } = require('./core/workspace.cjs');
const { occurrenceView } = require('./core/c-source.cjs');

const ref = { libraryId: z.string().uuid(), noteId: z.string().uuid() };
const positive = z.number().int().positive();
const selection = { line: positive.optional(), column: positive.optional(), name: z.string().min(1).optional() };
const markdown = z.string().min(1).max(2_000_000);
const revision = z.string().regex(/^[0-9a-f]{64}$/);

function pick(options) {
  if (options.column !== undefined && options.line === undefined) {
    throw new CodeNoteError('INVALID_POSITION', '指定列号时也需要行号。');
  }
  return options.column === undefined ? { line: options.line, name: options.name } :
    { name: options.name, line: options.line, position: { line: options.line - 1, character: options.column - 1 } };
}

function noteResult(note) {
  return note.kind === 'function' ? { ...note, inlineReference: functionLink(note) } : note;
}

const operations = {
  list_libraries: {
    description: 'List CodeNote libraries in the selected workspace.',
    fields: {},
    readOnly: true,
    run: (workspace) => workspace.listLibraries()
  },
  init_library: {
    description: 'Initialize .code_note at this exact directory. When a library is already present, return it.',
    fields: { directory: z.string().optional() },
    run: (workspace, args) => workspace.init(args.directory)
  },
  list_sources: {
    description: 'List C source and header paths under the configured workspace, filtered by path text.',
    fields: { query: z.string().optional(), limit: positive.max(500).optional() },
    readOnly: true,
    async run(workspace, { query = '', limit = 100 }) {
      const { files, issues } = await workspace.scan();
      const filtered = files.filter((file) => file.toLowerCase().includes(query.toLowerCase()));
      return { files: filtered.slice(0, limit), total: filtered.length, issues };
    }
  },
  read_source: {
    description: 'Read up to 400 numbered lines of a C source or header file. Keep sourceRevision for a subsequent write.',
    fields: { file: z.string(), startLine: positive.optional(), endLine: positive.optional() },
    readOnly: true,
    async run(workspace, { file, startLine = 1, endLine }) {
      const { source, parsed } = await workspace.parsedSource(file);
      const { lines } = linesOf(source.text);
      const end = endLine ?? Math.min(startLine + 199, lines.length);
      if (startLine > lines.length || end < startLine || end > lines.length || end - startLine >= 400) {
        throw new CodeNoteError('INVALID_RANGE', '请指定文件内不超过 400 行的范围。', { lineCount: lines.length });
      }
      return {
        file: source.file, startLine, endLine: end, lineCount: lines.length, sourceRevision: source.revision,
        text: lines.slice(startLine - 1, end).join('\n'),
        functions: parsed.occurrences.map((item) => occurrenceView(source, item))
          .filter((item) => item.range.start.line >= startLine - 1 && item.range.start.line < end)
      };
    }
  },
  locate_function: {
    description: 'Find the actual C function at a source position. Use the existing note when resolved. Ask the user to choose when ambiguous.',
    fields: { file: z.string(), ...selection },
    readOnly: true,
    run: (workspace, args) => workspace.resolveFunction(args.file, pick(args))
  },
  list_notes: {
    description: 'Find notes by file or text, or list the notes that need source review.',
    fields: { file: z.string().optional(), query: z.string().optional(), status: z.enum(['review']).optional() },
    readOnly: true,
    async run(workspace, args) {
      const { notes, issues } = await workspace.list(args);
      return { notes: notes.map(noteResult), issues };
    }
  },
  get_note: {
    description: 'Read one note by libraryId and noteId. For a function, also returns the Markdown reference for use in range notes.',
    fields: ref,
    readOnly: true,
    async run(workspace, args) {
      return noteResult(await workspace.get(args));
    }
  },
  create_range_note: {
    description: 'Create a range note from a previously read C source snapshot. Line bounds start at 1 and are inclusive. Use Markdown links from get_note to cite function notes.',
    fields: { file: z.string(), startLine: positive, endLine: positive, sourceRevision: revision, markdown },
    async run(workspace, args) {
      const source = await workspace.requireSource(args.file, args.sourceRevision);
      return noteResult(await workspace.createRange({
        file: source.file,
        range: lineRange(source.text, args.startLine, args.endLine),
        sourceRevision: source.revision,
        body: args.markdown
      }));
    }
  },
  create_function_note: {
    description: 'Create a C function note, or return an existing note and ask to update it separately. When ambiguous, pass a candidate chosen by the user. External functions also need a library directory.',
    fields: { file: z.string(), ...selection, sourceRevision: revision,
      candidate: positive.optional(), libraryDirectory: z.string().optional(), markdown },
    async run(workspace, args) {
      const current = await workspace.requireSource(args.file, args.sourceRevision);
      const located = await workspace.resolveFunction(current.file, pick(args));
      if (located.here.sourceRevision !== current.revision) throw new CodeNoteError('SOURCE_CHANGED', '请重新读取该位置。', { here: located.here });
      if (located.resolved && located.existing.length === 1) {
        throw new CodeNoteError('NOTE_EXISTS', '请读取现有函数笔记，再使用 update_note。', { ref: located.existing[0] });
      }
      const target = located.candidates[(args.candidate ?? 1) - 1];
      if (!target || (!located.resolved && args.candidate === undefined)) {
        throw new CodeNoteError('AMBIGUOUS_FUNCTION', '需要用户确认具体函数或已有笔记。', located);
      }
      const note = await workspace.ensureFunction(target, { libraryRoot: args.libraryDirectory, body: args.markdown });
      if (!located.resolved || target.schema === 'manual') {
        await workspace.bindFunction({ here: located.here, ref: refOf(note) });
      }
      return noteResult(note);
    }
  },
  bind_function: {
    description: 'Persist a user-selected mapping from an ambiguous C function occurrence to an existing function note.',
    fields: { file: z.string(), ...selection, sourceRevision: revision, ...ref },
    async run(workspace, args) {
      const current = await workspace.requireSource(args.file, args.sourceRevision);
      const located = await workspace.resolveFunction(current.file, pick(args));
      if (located.here.sourceRevision !== current.revision) throw new CodeNoteError('SOURCE_CHANGED', '请重新读取该位置。');
      return workspace.bindFunction({ here: located.here, ref: args });
    }
  },
  update_note: {
    description: 'Save edited Markdown to the original library. Pass the note revision and source.sourceRevision from get_note. For a missing file use null. When either has changed, resolve the returned conflict before retrying.',
    fields: { ...ref, expectedRevision: revision, expectedSourceRevision: revision.nullable(), markdown },
    async run(workspace, args) {
      return noteResult(await workspace.update(args, {
        expectedRevision: args.expectedRevision,
        expectedSourceRevision: args.expectedSourceRevision,
        body: args.markdown
      }));
    }
  },
  list_references: {
    description: 'Show Markdown references to a function note and the libraries included in the scan.',
    fields: ref,
    readOnly: true,
    run: (workspace, args) => workspace.referenceReport(args)
  }
};

async function execute(workspace, name, raw) {
  const operation = operations[name];
  if (!operation) throw new CodeNoteError('UNKNOWN_COMMAND', '找不到这个 CodeNote 操作。', { name });
  const parsed = z.object(operation.fields).safeParse(raw);
  if (!parsed.success) {
    throw new CodeNoteError('INVALID_ARGUMENTS', '命令参数不完整或格式不正确。', {
      issues: parsed.error.issues.map(({ path, message }) => ({ field: path.join('.'), message }))
    });
  }
  return operation.run(workspace, parsed.data);
}

function errorResult(error) {
  return { code: error.code ?? 'ERROR', message: error.message, ...(error.details ? { details: error.details } : {}) };
}

module.exports = { Workspace, operations, execute, errorResult };
