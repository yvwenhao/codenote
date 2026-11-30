'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseMarkdown, renderMarkdown } = require('../src/markdown.cjs');

test('note preview renders a scrollable table and escaped, syntax-highlighted C code', () => {
  const body = '| 描述符 | 用途 |\n| --- | --- |\n| fd | 文件 |\n\n~~~c\n#include <fcntl.h>\nint main(void) { return 0; }\n~~~\n\n<script>bad</script>';
  const { tokens } = parseMarkdown(body);
  const result = renderMarkdown(tokens);
  assert.match(result, /class="markdown-table".*<table>/);
  assert.match(result, /<thead>/);
  assert.match(result, /<td>fd<\/td>/);
  assert.match(result, /<pre><code class="language-c">/);
  assert.match(result, /token keyword">int/);
  assert.match(result, /&lt;fcntl\.h>/);
  assert.doesNotMatch(result, /<script>/);
});

test('GitHub-style alerts become titled callouts and other quotes stay blockquotes', () => {
  const body = '> [!WARNING]\n> 参数失败时直接 `continue`。\n\n> [!note]\n>\n> 第二段。\n\n> 普通引用';
  const result = renderMarkdown(parseMarkdown(body).tokens);
  assert.match(result, /<div class="markdown-alert markdown-alert-warning" role="note"><p class="markdown-alert-title">警告<\/p>\n<p>参数失败时直接 <code>continue<\/code>。<\/p>\n<\/div>/);
  assert.match(result, /markdown-alert-note[^]*<p>第二段。<\/p>\n<\/div>/);
  assert.doesNotMatch(result, /\[!/);
  assert.match(result, /<blockquote>\n<p>普通引用<\/p>\n<\/blockquote>/);
});

test('code blocks keep their highlighted pre and gain a language label and copy button', () => {
  const result = renderMarkdown(parseMarkdown('~~~c\nint a;\n~~~').tokens);
  assert.match(result, /^<div class="code-block"><pre><code class="language-c"><span class="token keyword">int<\/span>/);
  assert.match(result, /<span class="code-lang">C<\/span><button type="button" class="code-copy"/);
});
