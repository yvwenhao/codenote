'use strict';

const MarkdownIt = require('markdown-it');
const Prism = require('prismjs');
require('prismjs/components/prism-clike');
require('prismjs/components/prism-c');
const { functionReference } = require('./core/storage.cjs');

const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  highlight(code, language) {
    const label = language.trim().toLowerCase();
    return /^(?:c|c89|c99|c11|c17|c23|h)$/.test(label) ? Prism.highlight(code, Prism.languages.c, 'c') : '';
  }
}).enable('table');

const escape = markdown.utils.escapeHtml;
const assetPattern = /^\.\.\/assets\/([0-9a-f]{64}\.(png|jpg|gif|webp))$/;
const draftPattern = /^codenote:draft\/([0-9a-f-]{36})$/;
const alertTitles = { note: '说明', tip: '提示', important: '重要', warning: '警告', caution: '当心' };

// GitHub-style alerts: a blockquote whose first line is [!NOTE], [!TIP], [!IMPORTANT], [!WARNING] or [!CAUTION].
markdown.core.ruler.after('block', 'codenote_alerts', (state) => {
  const tokens = state.tokens;
  for (let index = 0; index + 2 < tokens.length; index++) {
    const open = tokens[index], paragraph = tokens[index + 1], inline = tokens[index + 2];
    if (open.type !== 'blockquote_open' || paragraph.type !== 'paragraph_open' || inline.type !== 'inline') continue;
    const marker = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i.exec(inline.content);
    if (!marker) continue;
    const alert = marker[1].toLowerCase();
    inline.content = inline.content.slice(marker[0].length);
    if (!inline.content.trim()) {
      paragraph.hidden = true;
      const close = tokens.slice(index + 3).find((token) => token.type === 'paragraph_close' && token.level === paragraph.level);
      if (close) close.hidden = true;
    }
    open.meta = { ...open.meta, alert };
    const end = tokens.slice(index + 1).find((token) => token.type === 'blockquote_close' && token.level === open.level);
    if (end) end.meta = { ...end.meta, alert };
  }
});
markdown.renderer.rules.blockquote_open = (tokens, index, options, _env, self) => {
  const alert = tokens[index].meta?.alert;
  return alert ? '<div class="markdown-alert markdown-alert-' + alert + '" role="note"><p class="markdown-alert-title">' +
    alertTitles[alert] + '</p>\n' : self.renderToken(tokens, index, options);
};
markdown.renderer.rules.blockquote_close = (tokens, index, options, _env, self) =>
  tokens[index].meta?.alert ? '</div>\n' : self.renderToken(tokens, index, options);

// Code blocks get a language label and a copy button that appear on hover.
for (const rule of ['fence', 'code_block']) {
  const render = markdown.renderer.rules[rule];
  markdown.renderer.rules[rule] = (tokens, index, options, env, self) => {
    const language = rule === 'fence' ? tokens[index].info.trim().split(/\s+/)[0].toLowerCase() : '';
    const label = /^(?:c|c89|c99|c11|c17|c23|h)$/.test(language) ? 'C' : language;
    return '<div class="code-block">' + render(tokens, index, options, env, self).trimEnd() + '<div class="code-tools">' +
      (label ? '<span class="code-lang">' + escape(label) + '</span>' : '') +
      '<button type="button" class="code-copy" title="复制代码">复制</button></div></div>\n';
  };
}

markdown.renderer.rules.link_open = (tokens, index, _options, env) => {
  const href = tokens[index].attrGet('href') ?? '';
  if (functionReference(href) || draftPattern.test(href)) {
    const marker = String(++env.reference);
    return '<a href="#" role="button" class="function-ref" data-reference="' + escape(href) +
      '" data-marker="' + marker + '" data-line="' + (tokens[index].meta?.line ?? 1) + '" aria-expanded="false">';
  }
  return /^https?:\/\//i.test(href) ? '<a href="#" data-external="' + escape(href) + '">' : '<a>';
};
markdown.renderer.rules.image = (tokens, index, _options, env) => {
  const token = tokens[index];
  const source = env.images.get(token.attrGet('src'));
  const alt = token.content || '截图';
  return source ? '<img src="' + escape(source) + '" alt="' + escape(alt) + '">' :
    '<span class="muted">[' + escape(alt) + ']</span>';
};
markdown.renderer.rules.table_open = () => '<div class="markdown-table" tabindex="0" role="region" aria-label="表格"><table>\n';
markdown.renderer.rules.table_close = () => '</table></div>\n';
for (const tag of ['td', 'th']) {
  markdown.renderer.rules[tag + '_open'] = (tokens, index) => {
    const alignment = /^text-align:(left|right|center)$/.exec(tokens[index].attrGet('style') ?? '')?.[1];
    return '<' + tag + (alignment ? ' class="align-' + alignment + '"' : '') + '>';
  };
}

function parseMarkdown(body) {
  const tokens = markdown.parse(body, {});
  const images = new Set();
  for (const token of tokens) {
    for (const child of token.children ?? []) {
      if (child.type === 'image') images.add(child.attrGet('src'));
      if (child.type === 'link_open') child.meta = { line: (token.map?.[0] ?? 0) + 1 };
    }
  }
  return { tokens, images };
}

function renderMarkdown(tokens, images = new Map()) {
  return markdown.renderer.render(tokens, markdown.options, { images, reference: 0 });
}

module.exports = { assetPattern, draftPattern, parseMarkdown, renderMarkdown };
