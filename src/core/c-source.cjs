'use strict';

const path = require('node:path');
const { existsSync } = require('node:fs');
const { Parser, Language } = require('web-tree-sitter');
const { CodeNoteError, hash, positionAt, offsetAt, linesOf } = require('./anchors.cjs');

const systemFunctions = new Map(Object.entries({
  fcntl: 'fcntl.h', open: 'fcntl.h', openat: 'fcntl.h', creat: 'fcntl.h',
  mmap: 'sys/mman.h', munmap: 'sys/mman.h', mprotect: 'sys/mman.h',
  read: 'unistd.h', write: 'unistd.h', close: 'unistd.h', lseek: 'unistd.h',
  memcpy: 'string.h', memset: 'string.h', strlen: 'string.h', strcmp: 'string.h', memmove: 'string.h',
  malloc: 'stdlib.h', calloc: 'stdlib.h', free: 'stdlib.h', realloc: 'stdlib.h',
  printf: 'stdio.h', snprintf: 'stdio.h', fopen: 'stdio.h', fclose: 'stdio.h', fprintf: 'stdio.h'
}));

let parserPromise;
const sourceMaps = new WeakMap();

function parser() {
  if (!parserPromise) {
    parserPromise = (async () => {
      const installed = path.join(__dirname, 'wasm');
      const engine = path.join(installed, 'web-tree-sitter.wasm');
      // Bundles ship the two Wasm files next to the entry point.
      const enginePath = existsSync(engine) ? engine : require.resolve('web-tree-sitter/web-tree-sitter.wasm');
      const grammarFile = path.join(installed, 'tree-sitter-c.wasm');
      const grammarPath = existsSync(grammarFile) ? grammarFile :
        path.join(path.dirname(require.resolve('tree-sitter-c/package.json')), 'tree-sitter-c.wasm');
      await Parser.init({ locateFile: () => enginePath });
      const instance = new Parser();
      instance.setLanguage(await Language.load(grammarPath));
      return instance;
    })().catch((error) => {
      parserPromise = undefined;
      throw new CodeNoteError('C_PARSER', '无法加载 C 解析器。', { reason: error.message });
    });
  }
  return parserPromise;
}

function declaratorPath(node) {
  const route = [];
  let current = node;
  while (current) {
    route.push(current);
    if (current.type === 'identifier' || current.type === 'field_identifier') break;
    current = current.childForFieldName('declarator') ??
      (current.type === 'parenthesized_declarator' || current.type === 'attributed_declarator' ? current.namedChild(0) : undefined);
  }
  return route;
}

function functionDeclarator(node) {
  const route = declaratorPath(node);
  const name = route[route.length - 1];
  if (name?.type !== 'identifier') return undefined;
  const innermost = route.slice(0, -1).reverse().find((item) =>
    ['function_declarator', 'pointer_declarator', 'array_declarator'].includes(item.type));
  return innermost?.type === 'function_declarator' ? { name, signature: innermost.text } : undefined;
}

function nestedInFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'function_definition' || parent.type === 'compound_statement') return true;
  }
  return false;
}

function calledName(node) {
  if (!node) return undefined;
  if (node.type === 'identifier') return node;
  if (node.type === 'field_expression') return node.childForFieldName('field');
  if (node.type === 'subscript_expression' || node.type === 'pointer_expression') {
    return calledName(node.childForFieldName('argument'));
  }
  if (node.type === 'parenthesized_expression') return calledName(node.namedChild(0));
  return undefined;
}

async function parseC(text) {
  const instance = await parser();
  const tree = instance.parse(text);
  const occurrences = [];
  const includes = [];
  const dynamic = new Set();
  const stack = [tree.rootNode];
  try {
    while (stack.length) {
      const node = stack.pop();
      if (node.type === 'preproc_include') {
        const file = node.childForFieldName('path')?.text;
        if (file && /^["<].*[">]$/.test(file)) includes.push({ file: file.slice(1, -1), system: file.startsWith('<') });
      }
      if (node.type === 'preproc_function_def') {
        const name = node.childForFieldName('name');
        if (name) dynamic.add(name.text);
      }
      if (['function_definition', 'declaration', 'parameter_declaration'].includes(node.type)) {
        const declarators = node.childrenForFieldName('declarator');
        const local = node.type === 'parameter_declaration' || nestedInFunction(node);
        for (const declaration of declarators) {
          const fn = functionDeclarator(declaration);
          if (fn && node.type !== 'parameter_declaration') {
            occurrences.push({
              name: fn.name.text,
              kind: node.type === 'function_definition' ? 'definition' : 'declaration',
              static: local || node.namedChildren.some((child) => child.type === 'storage_class_specifier' && child.text === 'static'),
              start: fn.name.startIndex,
              end: fn.name.endIndex,
              scopeStart: node.startIndex,
              scopeEnd: node.endIndex,
              signature: fn.signature
            });
          } else {
            const declarator = declaration.type === 'init_declarator' ? declaration.childForFieldName('declarator') : declaration;
            const route = declaratorPath(declarator);
            const variable = route[route.length - 1];
            if (variable?.type === 'identifier') dynamic.add(variable.text);
          }
        }
      }
      if (node.type === 'call_expression') {
        const expression = node.childForFieldName('function');
        const called = calledName(expression);
        if (called) {
          occurrences.push({
            name: called.text, kind: 'call', static: false, indirect: expression.type !== 'identifier',
            start: called.startIndex, end: called.endIndex, scopeStart: node.startIndex, scopeEnd: node.endIndex
          });
        }
      }
      for (let index = node.namedChildCount - 1; index >= 0; index--) stack.push(node.namedChild(index));
    }
  } finally {
    tree.delete();
  }
  return { occurrences, includes, dynamic };
}

function occurrenceView(source, occurrence) {
  let map = sourceMaps.get(source);
  if (!map) { map = linesOf(source.text); sourceMaps.set(source, map); }
  const range = (start, end) => ({ start: positionAt(map, start), end: positionAt(map, end) });
  return {
    name: occurrence.name, kind: occurrence.kind, static: occurrence.static,
    range: range(occurrence.start, occurrence.end),
    anchorRange: range(occurrence.scopeStart, occurrence.scopeEnd)
  };
}

function pickOccurrence(source, parsed, { position, line, name } = {}) {
  if (position) {
    const at = offsetAt(linesOf(source.text), position);
    const exact = parsed.occurrences.find((occurrence) => occurrence.start <= at && at <= occurrence.end);
    if (exact && (!name || exact.name === name)) return exact;
  }
  let candidates = parsed.occurrences.filter((occurrence) => !name || occurrence.name === name);
  if (line !== undefined) {
    candidates = candidates.filter((occurrence) => occurrenceView(source, occurrence).range.start.line === line - 1);
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 && name && line === undefined && !position) {
    const definitions = candidates.filter((occurrence) => occurrence.kind === 'definition');
    if (definitions.length === 1) return definitions[0];
  }
  if (candidates.length) {
    throw new CodeNoteError('AMBIGUOUS_POSITION', '请指定要关联的函数名和代码位置。', {
      candidates: candidates.slice(0, 25).map((item) => occurrenceView(source, item))
    });
  }
  throw new CodeNoteError('NOT_A_FUNCTION', '这个位置找不到 C 函数定义、声明或直接调用。');
}

function definitionTarget(source, occurrence, duplicates = 1) {
  const discriminator = duplicates > 1 ? hash(occurrence.signature + ':' + occurrence.scopeStart).slice(0, 14) : '';
  return {
    schema: 'definition',
    name: occurrence.name,
    file: source.file,
    range: occurrenceView(source, occurrence).anchorRange,
    sourceRevision: source.revision,
    discriminator,
    static: occurrence.static
  };
}

function systemHeader(symbol) {
  return systemFunctions.get(symbol);
}

module.exports = { parseC, occurrenceView, pickOccurrence, definitionTarget, systemHeader };
