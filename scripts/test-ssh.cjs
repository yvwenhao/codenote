'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const [host = 'yunji', actualRoot = '/home/xinje/ywh/code', actualFile = 'HBUS_PLC/hbus/adaptions/platforms/XSF3/aw_qspi.c'] = process.argv.slice(2);
if (!/^[a-zA-Z0-9_.-]+$/.test(host) || !actualRoot.startsWith('/') || !/^[\w/.+-]+\.c$/.test(actualFile) ||
    actualFile.startsWith('/') || actualFile.split('/').includes('..')) throw new Error('Invalid SSH fixture arguments');

const options = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
  '-o', 'ClearAllForwardings=yes', host];
const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
const remote = (args, stdin) => run('ssh', [...options, args], stdin);

function run(program, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error(program + ' timed out')); }, 25000);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (data) => stdout.push(data));
    child.stderr.on('data', (data) => stderr.push(data));
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new Error(program + ' failed: ' + Buffer.concat(stderr).toString('utf8')));
    });
    child.stdin.end(input);
  });
}

async function connect(launcher, workspace) {
  const client = new Client({ name: 'codenote-ssh-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: 'ssh', args: [...options, 'sh ' + quote(launcher) +
    ' mcp --workspace ' + quote(workspace)], stderr: 'inherit', env: process.env });
  await client.connect(transport);
  return client;
}

async function tool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, name + ': ' + JSON.stringify(result.structuredContent));
  return result.structuredContent;
}

async function main() {
  const staging = (await remote('mktemp -d /tmp/codenote-XXXXXX')).toString('utf8').trim();
  assert.match(staging, /^\/tmp\/codenote-[a-zA-Z0-9]{6}$/);
  let realClient;
  let testClient;
  try {
    const root = path.resolve(__dirname, '..');
    const backup = await run('tar', ['-cf', '-', '-C', root, 'bin/codenote', 'dist/cli.cjs', 'dist/wasm']);
    await remote('tar -xf - -C ' + quote(staging), backup);
    const launcher = staging + '/bin/codenote';
    assert.equal((await remote('sh ' + quote(launcher) + ' --version')).toString('utf8').trim(), require('../package.json').version);
    const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25',
      capabilities: {}, clientInfo: { name: 'probe', version: '1.0.0' } } };
    const handshake = await remote('sh ' + quote(launcher) + ' mcp --workspace ' + quote(actualRoot),
      Buffer.from(JSON.stringify(request) + '\n'));
    assert.match(handshake.toString('utf8'), /CodeNote/);
    console.log('Remote stdio initialize exchange succeeded.');
    realClient = await connect(launcher, actualRoot);
    const sample = await tool(realClient, 'read_source', { file: actualFile, startLine: 1, endLine: 30 });
    const start = 1;
    let found;
    for (let index = start; index <= sample.lineCount && !found; index += 400) {
      const source = await tool(realClient, 'read_source', { file: actualFile, startLine: index,
        endLine: Math.min(sample.lineCount, index + 399) });
      found = source.functions.find((item) => item.name === 'AWQSpiOpen' && item.kind === 'definition');
    }
    assert.ok(found, 'MCP read of real project should identify its C function');
    console.log('SSH MCP read the real C project and found AWQSpiOpen().');

    const workspace = staging + '/project';
    const component = workspace + '/component';
    const diag = workspace + '/hbus_plc';
    await remote('mkdir -p ' + [component, diag].map(quote).join(' '));
    await remote('cp -- ' + quote(actualRoot + '/' + actualFile) + ' ' + quote(component + '/qspi.c'));
    await remote('cat > ' + quote(diag + '/diag.c'),
      Buffer.from('#include <fcntl.h>\nint diag(int fd) { return fcntl(fd, F_GETFD); }\n'));
    const cli = (cwd, args) => remote('cd ' + quote(cwd) + ' && sh ' + quote(launcher) + ' ' + args.map(quote).join(' '))
      .then((output) => JSON.parse(output.toString('utf8')));
    const rootLibrary = await cli(workspace, ['init']);
    const childLibrary = await cli(component, ['init']);
    assert.notEqual(rootLibrary.id, childLibrary.id);
    assert.equal((await cli(component, ['init'])).created, false);
    testClient = await connect(launcher, workspace);
    const { functions, sourceRevision } = await tool(testClient, 'read_source', {
      file: 'component/qspi.c', startLine: found.anchorRange.start.line + 1, endLine: found.anchorRange.end.line + 1
    });
    const getter = functions.find((item) => item.name === 'fcntl' && item.kind === 'call');
    assert.ok(getter);
    const line = getter.range.start.line + 1;
    const located = await tool(testClient, 'locate_function', { file: 'component/qspi.c', line, name: 'fcntl' });
    const fn = await tool(testClient, 'create_function_note', { file: 'component/qspi.c', line, name: 'fcntl',
      candidate: located.resolved ? undefined : 1, sourceRevision, libraryDirectory: 'component', markdown: '# fcntl()\n\nF_GETFD 读取描述符标志。' });
    const created = await tool(testClient, 'create_range_note', { file: 'component/qspi.c', startLine: line,
      endLine: line + 1, sourceRevision, markdown: '# QSPI 两行笔记\n\n关联 ' + fn.inlineReference });
    assert.equal(created.libraryId, childLibrary.id);
    const read = await cli(workspace, ['show', '--library-id', created.libraryId, '--note-id', created.id]);
    assert.equal(read.body, created.body);
    const other = await tool(testClient, 'read_source', { file: 'hbus_plc/diag.c' });
    const reused = await tool(testClient, 'locate_function', { file: other.file, line: 2, name: 'fcntl' });
    assert.ok(reused.existing.some((ref) => ref.noteId === fn.id));
    const references = await tool(testClient, 'list_references', { libraryId: fn.libraryId, noteId: fn.id });
    assert.equal(references.references[0].noteId, created.id);
    console.log('SSH CLI/MCP initialized independent libraries and read back the shared notes and references in the test copy.');
  } finally {
    if (testClient) await testClient.close();
    if (realClient) await realClient.close();
    const cleanup = 'import os, shutil, sys; p=os.path.realpath(sys.argv[1]); assert os.path.dirname(p)=="/tmp" and os.path.basename(p).startswith("codenote-"); shutil.rmtree(p)';
    await remote('python3 -c ' + quote(cleanup) + ' ' + quote(staging));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
