'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { version } = require('../package.json');

const root = path.resolve(__dirname, '..');
const stage = path.join(root, 'dist', 'windows-extension');
const sdkVersion = '1.0.3967.48';
const cache = path.join(root, '.vscode-test', 'webview2-' + sdkVersion);
const sdk = path.join(cache, 'sdk');
const managed = path.join(sdk, 'lib', 'net462');

function run(program, args, where = root) {
  const result = spawnSync(program, args, { cwd: where, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(path.basename(program) + ' exited with ' + result.status);
}

async function prepareSdk() {
  try { await fs.access(path.join(managed, 'Microsoft.Web.WebView2.WinForms.dll')); return; }
  catch { /* Fetch the pinned SDK if it is not cached. */ }
  await fs.mkdir(sdk, { recursive: true });
  const archive = path.join(cache, 'webview2.zip');
  const url = 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/' + sdkVersion + '/microsoft.web.webview2.' + sdkVersion + '.nupkg';
  run('curl.exe', ['--fail', '--location', '--silent', '--show-error', '--max-time', '120', '--output', archive, url]);
  run('tar.exe', ['-xf', archive, '-C', sdk]);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('The Windows companion is built on Windows.');
  await prepareSdk();
  const native = path.join(stage, 'native');
  const media = path.join(stage, 'media');
  await Promise.all([fs.mkdir(native, { recursive: true }), fs.mkdir(media, { recursive: true })]);
  const framework = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const refs = [
    path.join(framework, 'System.Windows.Forms.dll'), path.join(framework, 'System.Drawing.dll'),
    path.join(framework, 'System.Web.Extensions.dll'),
    path.join(managed, 'Microsoft.Web.WebView2.Core.dll'), path.join(managed, 'Microsoft.Web.WebView2.WinForms.dll')
  ];
  const nativeSources = [path.join(root, 'desktop', 'NativeHost.cs'), path.join(root, 'desktop', 'CodeConnector.cs')];
  const compiler = path.join(framework, 'csc.exe');
  run(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+',
    '/win32manifest:' + path.join(root, 'desktop', 'float.manifest'),
    '/out:' + path.join(native, 'CodeNote.Float.exe'),
    ...refs.map((file) => '/reference:' + file), ...nativeSources]);
  for (const name of ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll']) {
    await fs.copyFile(path.join(managed, name), path.join(native, name));
  }
  await fs.copyFile(path.join(sdk, 'runtimes', 'win-x64', 'native', 'WebView2Loader.dll'), path.join(native, 'WebView2Loader.dll'));
  await fs.copyFile(path.join(sdk, 'LICENSE.txt'), path.join(native, 'WebView2-LICENSE.txt'));
  if (process.argv.includes('--test-connectors')) {
    const tests = path.join(native, 'CodeNote.ConnectorTests.exe');
    run(compiler, ['/nologo', '/target:exe', '/platform:x64', '/main:CodeNoteWindows.ConnectorTests', '/out:' + tests,
      ...refs.map((file) => '/reference:' + file), ...nativeSources, path.join(root, 'test', 'windows-connectors.cs'),
      path.join(root, 'test', 'windows-stacking.cs')]);
    run(tests, []);
    return;
  }
  await fs.copyFile(path.join(root, 'desktop', 'extension.cjs'), path.join(stage, 'extension.cjs'));
  for (const [dir, filename] of [['desktop','note.html'],['desktop','desktop-client.js'],['desktop','window.css'],['media','panel.js'],['media','panel.css'],['media','extension-icon.png']]) {
    await fs.copyFile(path.join(root, dir, filename), path.join(media, filename));
  }
  const commands = ['prepare', 'open', 'update', 'anchor', 'close'].map((name) => ({
    command: 'codenote.windows.' + name, title: 'CodeNote Windows ' + name
  }));
  const manifest = {
    name: 'codenote-windows', displayName: 'CodeNote Windows 浮窗', publisher: 'codenote-local', version,
    description: '在 Windows 上为 CodeNote 显示独立的可拖动笔记浮窗。', icon: 'media/extension-icon.png',
    files: ['extension.cjs', 'README.md', 'media/**', 'native/CodeNote.Float.exe', 'native/Microsoft.Web.WebView2.*.dll', 'native/WebView2Loader.dll', 'native/WebView2-LICENSE.txt'],
    api: 'none', engines: { vscode: '^1.100.0' }, main: './extension.cjs', extensionKind: ['ui'],
    activationEvents: commands.map((item) => 'onCommand:' + item.command),
    contributes: { commands, menus: { commandPalette: commands.map(({ command }) => ({ command, when: 'false' })) } },
    capabilities: { untrustedWorkspaces: { supported: true }, virtualWorkspaces: { supported: false } }
  };
  await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await fs.writeFile(path.join(stage, 'README.md'), '# CodeNote Windows 浮窗\n\n请在 VS Code 的本地 Windows 端安装此扩展。CodeNote 工作区扩展负责笔记读写，Windows 浮窗负责显示。', 'utf8');
  if (process.argv.includes('--build-only')) return;
  const bin = path.join(root, 'node_modules', '@vscode', 'vsce', 'vsce');
  run(process.execPath, [bin, 'package', '--no-dependencies', '--target', 'win32-x64',
    '--out', path.join(root, 'dist', 'codenote-windows-' + version + '.vsix')], stage);
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
