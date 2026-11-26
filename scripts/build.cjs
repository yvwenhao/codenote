'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const esbuild = require('esbuild');

async function main() {
  const root = path.resolve(__dirname, '..');
  const dist = path.join(root, 'dist');
  const wasm = path.join(dist, 'wasm');
  await fs.mkdir(wasm, { recursive: true });
  await Promise.all([
    fs.copyFile(require.resolve('web-tree-sitter/web-tree-sitter.wasm'), path.join(wasm, 'web-tree-sitter.wasm')),
    fs.copyFile(path.join(path.dirname(require.resolve('tree-sitter-c/package.json')), 'tree-sitter-c.wasm'), path.join(wasm, 'tree-sitter-c.wasm'))
  ]);
  if (!process.argv.includes('--cli-only')) {
    await esbuild.build({
      absWorkingDir: root, entryPoints: [{ in: 'media/reader.mjs', out: 'reader' },
        { in: 'monaco-editor/editor/editor.worker.js', out: 'reader.worker' }],
      bundle: true, outdir: path.join(dist, 'reader'), format: 'iife', platform: 'browser',
      target: 'chrome120', loader: { '.ttf': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
      minify: true, legalComments: 'linked', logLevel: 'info'
    });
    const monaco = path.join(root, 'node_modules', 'monaco-editor');
    await fs.copyFile(path.join(monaco, 'LICENSE'), path.join(dist, 'reader', 'Monaco-LICENSE.txt'));
  }
  const entries = [{ in: 'src/cli.cjs', out: 'cli' }];
  if (!process.argv.includes('--cli-only')) entries.push({ in: 'src/extension.cjs', out: 'extension' });
  await esbuild.build({
    absWorkingDir: root,
    entryPoints: entries,
    bundle: true,
    outdir: dist,
    outExtension: { '.js': '.cjs' },
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['vscode', 'web-tree-sitter/web-tree-sitter.wasm', 'tree-sitter-c/package.json'],
    legalComments: 'linked',
    logLevel: 'info'
  });
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
