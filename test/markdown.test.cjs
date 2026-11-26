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
