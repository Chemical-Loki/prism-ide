import { getEncoding } from 'js-tiktoken';
import Parser from 'web-tree-sitter';

const ENCODING = getEncoding('cl100k_base');

export const EXT_TO_LANG: Record<string, string> = {
  '.py': 'python',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.java': 'java',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.c': 'c',
  '.go': 'go',
  '.rs': 'rust',
  '.cs': 'c_sharp',
};

const LANG_TO_WASM: Record<string, string> = {
  python: 'tree-sitter-python.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  html: 'tree-sitter-html.wasm',
  css: 'tree-sitter-css.wasm',
  java: 'tree-sitter-java.wasm',
  cpp: 'tree-sitter-cpp.wasm',
  c: 'tree-sitter-c.wasm',
  go: 'tree-sitter-go.wasm',
  rust: 'tree-sitter-rust.wasm',
  c_sharp: 'tree-sitter-c_sharp.wasm',
};

const CONTAINER_NODE_TYPES = new Set([
  'class_definition',
  'class_declaration',
  'struct_item',
  'impl_item',
  'trait_item',
  'namespace_declaration',
  'file_scoped_namespace_declaration',
  'namespace_definition',
]);

const TARGET_NODE_TYPES = new Set([
  ...CONTAINER_NODE_TYPES,
  'function_definition',
  'function_declaration',
  'function_item',
  'decorated_definition',
  'method_definition',
  'method_declaration',
  'lexical_declaration',
  'export_statement',
  'element',
  'rule_set',
  'media_statement',
]);

const IMPORT_NODE_TYPES = new Set([
  'import_statement',
  'import_from_statement',
  'import_declaration',
  'using_directive',
  'preproc_include',
  'use_declaration',
  'at_rule',
]);

export interface SliceResult {
  mode: string;
  language: string;
  targetSymbol: string | null;
  effectiveLine: number | null;
  rawTokens: number;
  slicedTokens: number;
  tokensSaved: number;
  reductionPct: number;
  slicedCode: string;
  targetRange: [number, number] | null; // 1-based inclusive
  keptLineNumbers: number[]; // 1-based lines included verbatim
  resolvedImports: string[];
  siblingStubCount: number;
}

export interface WorkspaceFile {
  path: string;
  content: string;
}

let parserInitPromise: Promise<void> | null = null;
const languageCache = new Map<string, Parser.Language>();
let sharedParser: Parser | null = null;

function resolveWasmUrl(filename: string): string {
  if (typeof window === 'undefined') {
    return `public/wasm/${filename}`;
  }
  return new URL(`./wasm/${filename}`, document.baseURI).toString();
}

async function ensureParserInitialized(): Promise<Parser> {
  if (!parserInitPromise) {
    parserInitPromise = Parser.init({
      locateFile: (scriptName: string) => resolveWasmUrl(scriptName),
    });
  }
  await parserInitPromise;
  if (!sharedParser) {
    sharedParser = new Parser();
  }
  return sharedParser;
}

async function getLanguageParser(lang: string): Promise<{ parser: Parser; treeLang: Parser.Language } | null> {
  const wasmFile = LANG_TO_WASM[lang];
  if (!wasmFile) return null;
  const parser = await ensureParserInitialized();
  let treeLang = languageCache.get(lang);
  if (!treeLang) {
    treeLang = await Parser.Language.load(resolveWasmUrl(wasmFile));
    languageCache.set(lang, treeLang);
  }
  parser.setLanguage(treeLang);
  return { parser, treeLang };
}

export function countTokens(text: string): number {
  if (!text) return 0;
  return ENCODING.encode(text).length;
}

function calcReduction(rawTokens: number, slicedTokens: number): number {
  if (rawTokens <= 0) return 0;
  return Math.max(0, Number((((rawTokens - slicedTokens) / rawTokens) * 100).toFixed(2)));
}

function truncateToTokenBudget(text: string, maxTokens: number): { code: string; tokens: number } {
  const tokens = ENCODING.encode(text);
  if (tokens.length <= maxTokens) {
    return { code: text, tokens: tokens.length };
  }
  const suffix = '\n// ... [truncated to token budget]';
  const suffixTokens = ENCODING.encode(suffix);
  const keep = Math.max(1, maxTokens - suffixTokens.length);
  const clipped = ENCODING.decode(tokens.slice(0, keep)) + suffix;
  return { code: clipped, tokens: countTokens(clipped) };
}

function detectLanguage(filename: string): string {
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx >= 0 ? filename.slice(dotIdx).toLowerCase() : '.py';
  return EXT_TO_LANG[ext] ?? 'python';
}

function snapToNonEmptyRow(lines: string[], targetRow: number, radius = 2): number {
  if (lines.length === 0) return 0;
  const row = Math.max(0, Math.min(lines.length - 1, targetRow));
  if (lines[row].trim()) return row;
  for (let offset = 1; offset <= radius; offset++) {
    if (row + offset < lines.length && lines[row + offset].trim()) return row + offset;
    if (row - offset >= 0 && lines[row - offset].trim()) return row - offset;
  }
  return row;
}

function extractSymbolName(node: Parser.SyntaxNode): string {
  let target = node;
  if (target.type === 'decorated_definition') {
    const inner = target.children.find(
      (c) => c.type === 'function_definition' || c.type === 'class_definition' || c.type === 'method_definition'
    );
    if (inner) target = inner;
  }
  for (const child of target.children) {
    if (
      child.type === 'identifier' ||
      child.type === 'type_identifier' ||
      child.type === 'property_identifier' ||
      child.type === 'tag_name' ||
      child.type === 'selectors' ||
      child.type === 'qualified_name'
    ) {
      return child.text;
    }
  }
  return target.type;
}

function formatNodeStub(node: Parser.SyntaxNode, lines: string[], lang: string, maxChars = 160): string {
  const startRow = node.startPosition.row;
  const endRow = Math.min(node.endPosition.row, startRow + 6);
  const sigLines: string[] = [];

  for (let r = startRow; r <= endRow; r++) {
    let rawLine = lines[r] ?? '';
    if (rawLine.length > maxChars) {
      rawLine = `${rawLine.slice(0, maxChars)} ...`;
    }
    sigLines.push(rawLine);
    const stripped = rawLine.trim();
    if (stripped.startsWith('@')) continue;
    if (lang === 'python' && stripped.endsWith(':')) break;
    if (lang !== 'python' && (stripped.includes('{') || stripped.endsWith(';'))) break;
  }

  const lastHeader = sigLines[sigLines.length - 1] ?? '';
  const indentCount = lastHeader.length - lastHeader.trimStart().length + 4;
  const indent = ' '.repeat(Math.max(2, indentCount));
  const placeholder = lang === 'python' ? '...' : '// ...';
  return `${sigLines.join('\n')}\n${indent}${placeholder}`;
}

function collectTopAndInnerNodes(
  rootNode: Parser.SyntaxNode,
  targetRow: number,
  minContainerLines = 35
): { nodes: Parser.SyntaxNode[]; containerNode: Parser.SyntaxNode | null } {
  const nodes: Parser.SyntaxNode[] = [];
  let containerNode: Parser.SyntaxNode | null = null;

  for (const child of rootNode.children) {
    if (CONTAINER_NODE_TYPES.has(child.type)) {
      const span = child.endPosition.row - child.startPosition.row;
      if (child.startPosition.row <= targetRow && targetRow <= child.endPosition.row && span >= minContainerLines) {
        const innerTargets: Parser.SyntaxNode[] = [];
        for (const sub of child.children) {
          if (TARGET_NODE_TYPES.has(sub.type)) {
            innerTargets.push(sub);
          } else if (sub.type === 'declaration_list' || sub.type === 'class_body' || sub.type === 'block') {
            for (const member of sub.children) {
              if (TARGET_NODE_TYPES.has(member.type)) {
                innerTargets.push(member);
              }
            }
          }
        }
        if (innerTargets.some((m) => m.startPosition.row <= targetRow && targetRow <= m.endPosition.row)) {
          containerNode = child;
          nodes.push(...innerTargets);
          continue;
        }
      }
    }
    nodes.push(child);
  }
  return { nodes, containerNode };
}

async function resolveVirtualImports(
  imports: string[],
  lang: string,
  workspaceFiles: WorkspaceFile[],
  activeFilename: string
): Promise<{ stubs: string[]; resolvedPaths: string[] }> {
  if (lang !== 'python' || workspaceFiles.length <= 1) {
    return { stubs: [], resolvedPaths: [] };
  }

  const stubs: string[] = [];
  const resolvedPaths: string[] = [];

  for (const imp of imports) {
    const match = /^\s*from\s+\.?([a-zA-Z0-9_]+)\s+import\s+(.+)$/s.exec(imp);
    if (!match) continue;
    const modName = match[1];
    const symbolsRaw = match[2];
    const targetFile = workspaceFiles.find(
      (f) => f.path !== activeFilename && (f.path === `${modName}.py` || f.path.endsWith(`/${modName}.py`))
    );
    if (!targetFile) continue;

    const wanted = new Set(
      symbolsRaw
        .replace(/[()\r\n]/g, ' ')
        .split(',')
        .map((s) => s.trim().split(' as ')[0].trim())
        .filter(Boolean)
    );

    const modParser = await getLanguageParser('python');
    if (!modParser) continue;
    const tree = modParser.parser.parse(targetFile.content);
    const modLines = targetFile.content.split(/\r?\n/);

    for (const child of tree.rootNode.children) {
      if (TARGET_NODE_TYPES.has(child.type)) {
        const sym = extractSymbolName(child);
        if (wanted.has(sym)) {
          stubs.push(`# From ${targetFile.path}:\n${formatNodeStub(child, modLines, 'python')}`);
          if (!resolvedPaths.includes(targetFile.path)) {
            resolvedPaths.push(targetFile.path);
          }
        }
      }
    }
    tree.delete();
  }

  return { stubs, resolvedPaths };
}

export async function sliceCodeWithWasm(params: {
  code: string;
  filename: string;
  line?: number | null;
  minSliceTokens?: number;
  workspaceFiles?: WorkspaceFile[];
}): Promise<SliceResult> {
  const { code, filename, line = null, minSliceTokens = 240, workspaceFiles = [] } = params;
  const lines = code.split(/\r?\n/);
  const lang = detectLanguage(filename);
  const rawTokens = countTokens(code);

  if (!code.trim()) {
    return {
      mode: 'empty_workspace',
      language: lang,
      targetSymbol: null,
      effectiveLine: null,
      rawTokens: 0,
      slicedTokens: 0,
      tokensSaved: 0,
      reductionPct: 0,
      slicedCode: '',
      targetRange: null,
      keptLineNumbers: [],
      resolvedImports: [],
      siblingStubCount: 0,
    };
  }

  let parsedTree: Parser.Tree | null = null;
  try {
    const setup = await getLanguageParser(lang);
    if (setup) {
      parsedTree = setup.parser.parse(code);
    }
  } catch {
    parsedTree = null;
  }

  try {
    if (rawTokens <= minSliceTokens) {
      const targetLine = line ? Math.max(1, Math.min(lines.length, line)) : null;
      return {
        mode: 'full_file_small',
        language: lang,
        targetSymbol: null,
        effectiveLine: targetLine,
        rawTokens,
        slicedTokens: rawTokens,
        tokensSaved: 0,
        reductionPct: 0,
        slicedCode: code,
        targetRange: targetLine ? [1, lines.length] : null,
        keptLineNumbers: lines.map((_, i) => i + 1),
        resolvedImports: [],
        siblingStubCount: 0,
      };
    }

    if (parsedTree && line !== null && line >= 1 && line <= lines.length) {
      const root = parsedTree.rootNode;
      const targetRow = snapToNonEmptyRow(lines, line - 1);
      const { nodes, containerNode } = collectTopAndInnerNodes(root, targetRow);

      const imports: string[] = [];
      const keptLineSet = new Set<number>();
      for (const child of root.children) {
        if (IMPORT_NODE_TYPES.has(child.type)) {
          imports.push(child.text);
          for (let r = child.startPosition.row; r <= child.endPosition.row; r++) {
            keptLineSet.add(r + 1);
          }
        }
      }

      const siblingEntries: Array<{ dist: number; row: number; stub: string }> = [];
      let targetNode: Parser.SyntaxNode | null = null;

      for (const node of nodes) {
        if (!TARGET_NODE_TYPES.has(node.type)) continue;
        if (node.startPosition.row <= targetRow && targetRow <= node.endPosition.row) {
          targetNode = node;
        } else {
          const dist = Math.abs(node.startPosition.row - targetRow);
          siblingEntries.push({
            dist,
            row: node.startPosition.row,
            stub: formatNodeStub(node, lines, lang),
          });
        }
      }

      if (targetNode) {
        const targetSymbol = extractSymbolName(targetNode);
        const targetRange: [number, number] = [
          targetNode.startPosition.row + 1,
          targetNode.endPosition.row + 1,
        ];
        for (let r = targetNode.startPosition.row; r <= targetNode.endPosition.row; r++) {
          keptLineSet.add(r + 1);
        }
        if (containerNode) {
          keptLineSet.add(containerNode.startPosition.row + 1);
        }

        const stubCap = containerNode ? 15 : 25;
        const nearestStubs = siblingEntries
          .sort((a, b) => a.dist - b.dist)
          .slice(0, stubCap)
          .sort((a, b) => a.row - b.row)
          .map((s) => s.stub);

        const { stubs: localImportStubs, resolvedPaths } = await resolveVirtualImports(
          imports,
          lang,
          workspaceFiles,
          filename
        );

        const sections: string[] = [];
        if (imports.length) sections.push(imports.join('\n'));
        if (localImportStubs.length) sections.push(localImportStubs.join('\n'));
        if (nearestStubs.length) sections.push(`# Module Signatures:\n${nearestStubs.join('\n')}`);
        if (containerNode) {
          const containerSig = (lines[containerNode.startPosition.row] ?? '').trim();
          sections.push(`# Enclosing Container: ${containerSig}\n${targetNode.text}`);
        } else {
          sections.push(targetNode.text);
        }

        const slicedCode = sections.join('\n\n');
        const slicedTokens = countTokens(slicedCode);
        return {
          mode: `treesitter_${lang}`,
          language: lang,
          targetSymbol,
          effectiveLine: targetRow + 1,
          rawTokens,
          slicedTokens,
          tokensSaved: Math.max(0, rawTokens - slicedTokens),
          reductionPct: calcReduction(rawTokens, slicedTokens),
          slicedCode,
          targetRange,
          keptLineNumbers: Array.from(keptLineSet).sort((a, b) => a - b),
          resolvedImports: resolvedPaths,
          siblingStubCount: nearestStubs.length,
        };
      }
    }

    // Skeleton fallback when cursor isn't inside a specific symbol
    if (parsedTree) {
      const imports: string[] = [];
      const stubs: string[] = [];
      const keptLines: number[] = [];
      for (const child of parsedTree.rootNode.children) {
        if (IMPORT_NODE_TYPES.has(child.type)) {
          imports.push(child.text);
          for (let r = child.startPosition.row; r <= child.endPosition.row; r++) {
            keptLines.push(r + 1);
          }
        } else if (TARGET_NODE_TYPES.has(child.type)) {
          stubs.push(formatNodeStub(child, lines, lang));
          keptLines.push(child.startPosition.row + 1);
        }
      }
      const rawSkeleton =
        [imports.join('\n'), stubs.slice(0, 40).join('\n')].filter(Boolean).join('\n\n') ||
        lines.slice(0, 25).join('\n');
      const budgeted = truncateToTokenBudget(rawSkeleton, 1200);
      return {
        mode: `skeleton_${lang}`,
        language: lang,
        targetSymbol: 'FILE_OUTLINE',
        effectiveLine: line,
        rawTokens,
        slicedTokens: budgeted.tokens,
        tokensSaved: Math.max(0, rawTokens - budgeted.tokens),
        reductionPct: calcReduction(rawTokens, budgeted.tokens),
        slicedCode: budgeted.code,
        targetRange: null,
        keptLineNumbers: keptLines,
        resolvedImports: [],
        siblingStubCount: stubs.length,
      };
    }

    // Line-window fallback if grammar failed
    const effective = line ?? 1;
    const start = Math.max(0, effective - 21);
    const end = Math.min(lines.length, effective + 20);
    const budgeted = truncateToTokenBudget(lines.slice(start, end).join('\n'), 1200);
    return {
      mode: 'line_window',
      language: lang,
      targetSymbol: null,
      effectiveLine: effective,
      rawTokens,
      slicedTokens: budgeted.tokens,
      tokensSaved: Math.max(0, rawTokens - budgeted.tokens),
      reductionPct: calcReduction(rawTokens, budgeted.tokens),
      slicedCode: budgeted.code,
      targetRange: [start + 1, end],
      keptLineNumbers: Array.from({ length: end - start }, (_, idx) => start + idx + 1),
      resolvedImports: [],
      siblingStubCount: 0,
    };
  } finally {
    parsedTree?.delete();
  }
}
