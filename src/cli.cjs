#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const { parseArgs } = require('node:util');
const { Workspace, execute, errorResult } = require('./automation.cjs');
const { CodeNoteError } = require('./core/anchors.cjs');
const { version } = require('../package.json');

const commands = {
  init: 'init_library', libraries: 'list_libraries', sources: 'list_sources',
  source: 'read_source', locate: 'locate_function', list: 'list_notes', show: 'get_note',
  'add-range': 'create_range_note', 'add-function': 'create_function_note', bind: 'bind_function',
  update: 'update_note', references: 'list_references'
};

const names = {
  'library-id': 'libraryId', 'note-id': 'noteId', 'start-line': 'startLine', 'end-line': 'endLine',
  'source-revision': 'sourceRevision', 'expected-revision': 'expectedRevision',
  'expected-source-revision': 'expectedSourceRevision', 'library-directory': 'libraryDirectory'
};
const numbers = new Set(['line', 'column', 'start-line', 'end-line', 'candidate', 'limit']);
const flags = [
  'workspace', 'directory', 'file', 'query', 'status', 'name', 'markdown', 'body-file',
  ...Object.keys(names), ...numbers
];

const help = [
  'CodeNote ' + version,
  '',
  'Usage: codenote <command> [--workspace <directory>] [options]',
  '',
  '  init                       Initialize .code_note in the current directory',
  '  libraries                  List visible note libraries',
  '  sources [--query <text>]    List C source paths',
  '  source --file <path>       Read source and return its snapshot revision',
  '  locate --file <path> --line <n> [--name <function>]',
  '  list [--file <path>] [--query <text>] [--status review]',
  '  show --library-id <id> --note-id <id>',
  '  add-range --file <path> --start-line <n> --end-line <n> --source-revision <sha> --body-file <markdown>',
  '  add-function --file <path> --line <n> --source-revision <sha> --body-file <markdown>',
  '  bind --file <path> --line <n> --source-revision <sha> --library-id <id> --note-id <id>',
  '  update --library-id <id> --note-id <id> --expected-revision <sha> --expected-source-revision <sha|null> --body-file <markdown>',
  '  references --library-id <id> --note-id <id>',
  '  mcp                        Start the stdio MCP server',
  '',
  'All commands except mcp print JSON results. Use --body-file - to read Markdown from stdin.'
].join('\n');

async function main() {
  const options = Object.fromEntries(flags.map((flag) => [flag, { type: 'string' }]));
  options.help = { type: 'boolean', short: 'h' };
  options.version = { type: 'boolean', short: 'v' };
  const { positionals, values } = parseArgs({ options, allowPositionals: true, strict: true });
  const [name] = positionals;
  if (values.version) return process.stdout.write(version + '\n');
  if (!name || values.help || name === 'help') return process.stdout.write(help + '\n');
  if (positionals.length !== 1) throw new CodeNoteError('INVALID_ARGUMENTS', '请通过参数指定命令选项。');
  const workspace = await Workspace.open(values.workspace ?? process.cwd());
  if (name === 'mcp') {
    const { runServer } = require('./mcp.cjs');
    await runServer(workspace);
    return;
  }
  if (!commands[name]) throw new CodeNoteError('UNKNOWN_COMMAND', '找不到这个命令。', { command: name });
  const args = {};
  for (const [flag, value] of Object.entries(values)) {
    if (flag === 'workspace' || flag === 'body-file') continue;
    const key = names[flag] ?? flag;
    args[key] = numbers.has(flag) ? Number(value) :
      flag === 'expected-source-revision' && value === 'null' ? null : value;
  }
  if (values['body-file'] !== undefined) {
    if (values.markdown !== undefined) throw new CodeNoteError('INVALID_ARGUMENTS', '请只指定一种 Markdown 输入。');
    if (values['body-file'] === '-') {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      args.markdown = Buffer.concat(chunks).toString('utf8');
    } else args.markdown = await fs.readFile(values['body-file'], 'utf8');
  }
  const result = await execute(workspace, commands[name], args);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch((error) => {
  process.stderr.write(JSON.stringify(errorResult(error), null, 2) + '\n');
  process.exitCode = 1;
});
