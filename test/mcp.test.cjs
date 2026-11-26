'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

test('stdio MCP reads C and writes a note that a separate CLI process sees', { timeout: 15000 }, async () => {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'codenote-mcp-'));
  const cli = path.resolve(__dirname, '../src/cli.cjs');
  const { execFileSync } = require('node:child_process');
  const client = new Client({ name: 'codenote-probe', version: '1.0.0' });
  try {
    await fs.writeFile(path.join(root, 'sample.c'), '#include <fcntl.h>\nint f(int fd) { return fcntl(fd, F_GETFD); }\n');
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--workspace', root], stderr: 'pipe' }));
    const list = await client.listTools();
    assert.ok(list.tools.some((tool) => tool.name === 'create_range_note'));
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args });
      assert.equal(response.isError, undefined, JSON.stringify(response.structuredContent));
      return response.structuredContent;
    };
    const source = await call('read_source', { file: 'sample.c' });
    assert.match(source.text, /fcntl/);
    const note = await call('create_range_note', { file: source.file, sourceRevision: source.sourceRevision,
      startLine: 2, endLine: 2, markdown: '# MCP 来源\n\n读取描述符标志。' });
    const read = JSON.parse(execFileSync(process.execPath, [cli, 'show', '--workspace', root,
      '--library-id', note.libraryId, '--note-id', note.id], { encoding: 'utf8', windowsHide: true }));
    assert.equal(read.body, note.body);
    const conflict = await client.callTool({ name: 'update_note', arguments: {
      libraryId: note.libraryId, noteId: note.id, expectedRevision: '0'.repeat(64),
      expectedSourceRevision: source.sourceRevision, markdown: '过期写入'
    } });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.code, 'NOTE_CHANGED');
  } finally {
    await client.close();
    const actual = await fs.realpath(root);
    if (path.dirname(actual) === temp && path.basename(actual).startsWith('codenote-mcp-')) {
      await fs.rm(actual, { recursive: true, force: true });
    }
  }
});
