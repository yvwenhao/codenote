'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { version } = require('../package.json');
const project = path.resolve(__dirname, '..');
const file = path.join(project, 'dist', 'codenote-cli-' + version + '.tar.gz');
const command = spawnSync('tar', ['-czf', file, '-C', project, 'bin', 'dist/cli.cjs',
  'dist/cli.cjs.LEGAL.txt', 'dist/wasm', 'README.md'], { stdio: 'inherit', windowsHide: true });
if (command.error) throw command.error;
if (command.status !== 0) process.exit(command.status || 1);
console.log(file);
