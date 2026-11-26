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
