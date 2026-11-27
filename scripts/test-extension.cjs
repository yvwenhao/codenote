'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

async function main() {
  const project = path.resolve(__dirname, '..');
  const tmp = await fs.realpath(os.tmpdir());
  const area = await fs.mkdtemp(path.join(tmp, 'codenote-vscode-'));
  try {
    const fixture = path.join(area, 'workspace');
    await fs.mkdir(fixture);
    await fs.writeFile(path.join(fixture, 'qspi.c'),
      '#include <fcntl.h>\nint sample(int fd) {\n    int flags = fcntl(fd, F_GETFD);\n    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);\n}\n' +
      Array.from({ length: 160 }, (_, i) => '/* scroll test ' + i + ' */').join('\n'));
    const code = process.env.CODENOTE_VSCODE || (process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe') : 'code');
    const args = [fixture, '--user-data-dir', path.join(area, 'user'), '--extensions-dir', path.join(area, 'extensions'),
      '--extensionDevelopmentPath=' + project, '--extensionDevelopmentPath=' + path.join(project, 'dist', 'windows-extension'), '--extensionTestsPath=' + path.join(project, 'test/vscode.cjs'),
      '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--disable-gpu'];
    const result = await new Promise((resolve, reject) => {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.VSCODE_IPC_HOOK_CLI;
      const processHandle = spawn(code, args, { windowsHide: true, stdio: 'inherit', env });
      const timeout = setTimeout(() => { processHandle.kill(); reject(new Error('VS Code test process timed out.')); }, process.env.CODENOTE_PREVIEW_OK ? 145000 : 75000);
      processHandle.on('error', (error) => { clearTimeout(timeout); reject(error); });
      processHandle.on('exit', (code) => { clearTimeout(timeout); resolve(code); });
    });
    if (result !== 0) throw new Error('VS Code integration test exited with ' + result);
  } finally {
    const actual = await fs.realpath(area);
    if (path.dirname(actual) === tmp && path.basename(actual).startsWith('codenote-vscode-')) {
      try { await fs.rm(actual, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }); }
      catch (error) { console.error('Cannot remove isolated test profile: ' + error.message); }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
