'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const validKey = (key) => typeof key === 'string' && /^[0-9a-f-]{36}$/i.test(key);
const notify = (key, message) => vscode.commands.executeCommand('codenote.desktop.message', { key, message });

class WindowsHost {
  constructor(context) {
    this.context = context;
    this.output = vscode.window.createOutputChannel('CodeNote Windows');
    context.subscriptions.push(this.output);
    this.pending = new Map();
    this.windows = new Set();
  }

  ensureProcess() {
    if (this.process && this.process.exitCode === null) return;
    const root = this.context.extensionPath;
    const file = path.join(root, 'native', 'CodeNote.Float.exe');
    const profile = path.join(this.context.globalStorageUri.fsPath, 'WebView2');
    const child = spawn(file, ['--assets', path.join(root, 'media'), '--profile', profile, '--code-process', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.process = child;
    child.stdin.on('error', () => {});
    // Read stderr to avoid blocking startup; errors travel as structured messages.
    child.stderr.on('data', (chunk) => { this.output.append(String(chunk)); console.warn('CodeNote Windows: ' + String(chunk)); });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      try { this.onMessage(JSON.parse(line)); } catch { /* Ignore non-protocol data. */ }
    });
    child.once('error', (error) => { console.warn('CodeNote Windows spawn: ' + error.message); this.exit(child); });
    child.once('exit', (code) => { if (code !== 0) console.warn('CodeNote Windows exited with ' + code); this.exit(child); });
  }

  exit(child) {
    if (this.process !== child) return;
    this.process = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pending.clear();
    for (const key of this.windows) void notify(key, { type: 'closed' });
    this.windows.clear();
  }

  onMessage(data) {
    if (!validKey(data.key)) return;
    if (data.type === 'ready' || data.type === 'open-error') {
      const pending = this.pending.get(data.key);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(data.key);
      if (data.type === 'ready') this.windows.add(data.key);
      else if (typeof data.error === 'string') {
        this.output.appendLine(data.error);
        console.warn('CodeNote Windows: ' + data.error);
      }
      pending.resolve(data.type === 'ready');
      return;
    }
    if (data.type === 'message' && data.message?.type &&
        (this.windows.has(data.key) || (data.message.type === 'request-close' && this.pending.has(data.key)))) {
      void notify(data.key, data.message);
    }
  }

  send(type, data) {
    const stream = this.process?.stdin;
    if (!stream?.writable) return false;
    stream.write(JSON.stringify({ ...data, type }) + '\n', 'utf8');
    return true;
  }

  open(data) {
    if (process.platform !== 'win32' || !validKey(data?.key)) return false;
    this.ensureProcess();
    if (this.windows.has(data.key)) return this.send('open', data);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(data.key);
        this.send('close', { key: data.key });
        resolve(false);
      }, 10000);
      this.pending.set(data.key, { resolve, timer });
      if (!this.send('open', data)) {
        clearTimeout(timer);
        this.pending.delete(data.key);
        resolve(false);
      }
    });
  }

  prepare() {
    if (process.platform !== 'win32') return false;
    this.ensureProcess();
    return this.send('prepare');
  }

  close(data) {
    this.windows.delete(data.key);
    const pending = this.pending.get(data.key);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(data.key);
      pending.resolve('cancelled');
    }
    return this.send('close', data);
  }

  dispose() {
    this.send('quit', {});
    this.process?.stdin.end();
  }
}

function activate(context) {
  const host = new WindowsHost(context);
  context.subscriptions.push(
    host,
    vscode.commands.registerCommand('codenote.windows.prepare', () => host.prepare()),
    vscode.commands.registerCommand('codenote.windows.open', (data) => host.open(data)),
    vscode.commands.registerCommand('codenote.windows.update', (data) => host.send('update', data)),
    vscode.commands.registerCommand('codenote.windows.anchor', (data) => host.send('anchor', data)),
    vscode.commands.registerCommand('codenote.windows.close', (data) => host.close(data))
  );
}

module.exports = { activate };
