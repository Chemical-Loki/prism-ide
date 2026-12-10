import * as vscode from 'vscode';
import * as path from 'path';

export const PRISM_DIFF_SCHEME = 'prismide-diff';

class PrismDiffContentProvider implements vscode.TextDocumentContentProvider {
  private contents = new Map<string, string>();
  private emitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.emitter.event;

  public set(uri: vscode.Uri, text: string): void {
    this.contents.set(uri.toString(), text);
    this.emitter.fire(uri);
  }

  public delete(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }
}

export const prismDiffProvider = new PrismDiffContentProvider();

interface ExtractedCodeBlock {
  lang: string;
  code: string;
}

const LANG_TO_DEFAULT_FILENAME: Record<string, string> = {
  python: 'main.py',
  py: 'main.py',
  javascript: 'index.js',
  js: 'index.js',
  typescript: 'index.ts',
  ts: 'index.ts',
  tsx: 'App.tsx',
  jsx: 'App.jsx',
  html: 'index.html',
  css: 'styles.css',
  json: 'config.json',
};

function suggestFilenameForBlock(block: ExtractedCodeBlock, taskType?: string): string {
  const base = LANG_TO_DEFAULT_FILENAME[block.lang] || 'generated.py';
  if (taskType === 'write_tests' && base.endsWith('.py')) {
    return 'test_generated.py';
  }
  return base;
}

const SHELL_FENCE_LANGS = new Set([
  'bash',
  'sh',
  'zsh',
  'shell',
  'console',
  'powershell',
  'pwsh',
  'cmd',
  'bat',
]);

function looksLikeShellCommandBlock(code: string): boolean {
  const lines = code
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  if (lines.length === 0 || lines.length > 12) {
    return false;
  }
  const cliLineRe =
    /^(?:\$\s+|>\s+)?(?:python3?|py|pytest|pip3?|uv|poetry|conda|npm|npx|yarn|pnpm|bun|node|uvicorn|flask|go\s+run|cargo\s+run|javac?|gcc|g\+\+|make|git|cd|ls|mkdir|rm|cp|mv|touch|chmod|curl|wget|docker|echo|printf|source|\.\s+[^\s]+|export|unset|bash|sh|\.\\[^\s]+(?:Activate\.ps1|activate(?:\.bat)?))\b/i;
  return lines.every((l) => cliLineRe.test(l));
}

function extractCodeBlock(aiResponse: string): ExtractedCodeBlock | null {
  const cleanedResponse = aiResponse
    .replace(
      /(?:<{1,3}PRISM_(?:CMD|TERMINAL)>{1,3}|(?:^|\n)>{2,3})[\s\S]*?(?:<{1,3}END_PRISM_(?:CMD|TERMINAL)>{1,3}|$)/g,
      ''
    )
    .trim();
  if (!cleanedResponse) {
    return null;
  }

  const fencedMatches = Array.from(
    cleanedResponse.matchAll(/```([\w+-]*)[ \t]*(?:\r?\n|\s)([\s\S]*?)```/g)
  );
  if (fencedMatches.length > 0) {
    let best: ExtractedCodeBlock | null = null;
    for (const m of fencedMatches) {
      const lang = (m[1] || '').toLowerCase();
      const code = m[2].replace(/\r\n/g, '\n').replace(/\n+$/, '');
      if (!code.trim() || SHELL_FENCE_LANGS.has(lang) || looksLikeShellCommandBlock(code)) {
        continue;
      }
      if (!best || code.length > best.code.length) {
        best = { lang, code };
      }
    }
    if (best) {
      return best;
    }
  }

  // Handle unclosed trailing code fence from truncated/small local model outputs
  const unclosed = cleanedResponse.match(/```([\w+-]*)[ \t]*\r?\n([\s\S]+)$/);
  if (unclosed && unclosed[2].trim()) {
    const lang = (unclosed[1] || '').toLowerCase();
    const code = unclosed[2].replace(/\r\n/g, '\n').replace(/\n+$/, '');
    if (!SHELL_FENCE_LANGS.has(lang) && !looksLikeShellCommandBlock(code)) {
      return { lang, code };
    }
  }

  // Handle raw code emitted without markdown backticks by small local models
  const trimmed = cleanedResponse;
  if (
    /^(?:import\s+\w+|from\s+\w+\s+import|def\s+\w+\(|async\s+def\s+\w+\(|class\s+\w+|function\s+\w+|export\s+|const\s+\w+\s*=)/m.test(
      trimmed
    ) &&
    !/^(?:Here is|Sure|Certainly|To fix|The error|Explanation)/i.test(trimmed)
  ) {
    return {
      lang: /\bdef\s+\w+|\bfrom\s+\w+\s+import\b/.test(trimmed) ? 'python' : '',
      code: trimmed.replace(/\r\n/g, '\n').replace(/\n+$/, ''),
    };
  }

  return null;
}

export function applyUnifiedDiff(originalText: string, diffText: string): string | null {
  const lines = originalText.replace(/\r\n/g, '\n').split('\n');
  const diffLines = diffText.replace(/\r\n/g, '\n').split('\n');

  const hunks: Array<{ oldStart: number; lines: string[] }> = [];
  let currentHunk: { oldStart: number; lines: string[] } | null = null;

  for (const dl of diffLines) {
    const header = dl.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/);
    if (header) {
      if (currentHunk) {
        hunks.push(currentHunk);
      }
      currentHunk = { oldStart: parseInt(header[1], 10), lines: [] };
      continue;
    }
    if (currentHunk) {
      if (dl.startsWith('\\ No newline at end of file')) {
        continue;
      }
      currentHunk.lines.push(dl);
    }
  }
  if (currentHunk) {
    hunks.push(currentHunk);
  }
  if (hunks.length === 0) {
    return null;
  }

  let offset = 0;
  for (const hunk of hunks) {
    const expectedOld = hunk.lines
      .filter((hl) => !hl.startsWith('+'))
      .map((hl) => (hl.startsWith(' ') || hl.startsWith('-') ? hl.slice(1) : hl));

    const matchesAt = (pos: number): boolean => {
      if (pos < 0 || pos + expectedOld.length > lines.length) {
        return false;
      }
      for (let i = 0; i < expectedOld.length; i += 1) {
        if (lines[pos + i].trim() !== expectedOld[i].trim()) {
          return false;
        }
      }
      return true;
    };

    let idx = Math.max(0, hunk.oldStart - 1 + offset);
    if (expectedOld.length > 0 && !matchesAt(idx)) {
      let foundIdx = -1;
      for (let delta = 1; delta <= lines.length; delta += 1) {
        if (matchesAt(idx + delta)) {
          foundIdx = idx + delta;
          break;
        }
        if (matchesAt(idx - delta)) {
          foundIdx = idx - delta;
          break;
        }
      }
      if (foundIdx === -1) {
        return null;
      }
      idx = foundIdx;
    } else if (expectedOld.length === 0) {
      const beforeText = lines.slice(0, idx).join('\n');
      const openStyles = (beforeText.match(/<style\b/gi) || []).length;
      const closeStyles = (beforeText.match(/<\/style>/gi) || []).length;
      const addedText = hunk.lines.filter((l) => l.startsWith('+')).join('\n');
      if (openStyles > closeStyles && /<(?:script|\/style)\b/i.test(addedText)) {
        return null;
      }
    }

    const outChunk: string[] = [];
    let consumed = 0;

    for (const hl of hunk.lines) {
      if (hl.startsWith(' ')) {
        outChunk.push(lines[idx + consumed] ?? hl.slice(1));
        consumed += 1;
      } else if (hl.startsWith('-')) {
        consumed += 1;
      } else if (hl.startsWith('+')) {
        outChunk.push(hl.slice(1));
      } else {
        outChunk.push(lines[idx + consumed] ?? hl);
        consumed += 1;
      }
    }

    lines.splice(idx, consumed, ...outChunk);
    offset += outChunk.length - consumed;
  }

  return lines.join('\n');
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findPythonSymbolRange(lines: string[], symbolName: string): [number, number] | null {
  const defRegex = new RegExp(`^(\\s*)(?:async\\s+def|def|class)\\s+${escapeRegExp(symbolName)}\\b`);
  let startIdx = -1;
  let baseIndent = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(defRegex);
    if (m) {
      startIdx = i;
      baseIndent = m[1].length;
      break;
    }
  }

  if (startIdx === -1) {
    return null;
  }

  // Include leading decorators attached directly above the symbol
  let decoStart = startIdx;
  while (decoStart > 0 && lines[decoStart - 1].trimStart().startsWith('@')) {
    const decoIndent = lines[decoStart - 1].length - lines[decoStart - 1].trimStart().length;
    if (decoIndent !== baseIndent) {
      break;
    }
    decoStart -= 1;
  }

  let endIdx = startIdx;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= baseIndent) {
      break;
    }
    endIdx = i;
  }

  return [decoStart, endIdx];
}

function findBraceSymbolRange(lines: string[], symbolName: string): [number, number] | null {
  const sigRegex = new RegExp(
    `(?:function|class|const|let|var|async\\s+function|public|private|protected|fn|func)\\s+${escapeRegExp(symbolName)}\\b|\\b${escapeRegExp(symbolName)}\\s*\\(`
  );
  let startIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (sigRegex.test(lines[i]) && lines[i].includes('{')) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) {
    return null;
  }

  let depth = 0;
  let seenBrace = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    for (const ch of lines[i]) {
      if (ch === '{') {
        depth += 1;
        seenBrace = true;
      } else if (ch === '}') {
        depth -= 1;
      }
    }
    if (seenBrace && depth <= 0) {
      return [startIdx, i];
    }
  }
  return null;
}

function buildProposedDocumentText(
  originalDoc: vscode.TextDocument,
  editor: vscode.TextEditor | undefined,
  extracted: ExtractedCodeBlock,
  targetSymbol?: string
): string | null {
  const originalText = originalDoc.getText().replace(/\r\n/g, '\n');
  let proposed = extracted.code;
  const origLines = originalText.split('\n');

  const isHtmlDoc =
    originalDoc.languageId === 'html' || /\.(?:html?|htm)$/i.test(originalDoc.fileName);
  if (isHtmlDoc && /\/\*\s*\.\.\.\s*\d+\s+CSS lines omitted\s*\.\.\.\s*\*\//i.test(proposed)) {
    const origStyleMatch = originalText.match(/<style\b[^>]*>[\s\S]*?<\/style>/i);
    if (origStyleMatch) {
      proposed = proposed.replace(/<style\b[^>]*>[\s\S]*?<\/style>/i, () => origStyleMatch[0]);
    }
  }
  const propLines = proposed.split('\n');

  if (
    extracted.lang === 'diff' ||
    extracted.lang === 'patch' ||
    (/^---\s/m.test(proposed) && /^@@\s+-\d+/m.test(proposed))
  ) {
    const patched = applyUnifiedDiff(originalText, proposed);
    if (patched !== null) {
      return patched;
    }
  }

  const sameDocAsActiveEditor =
    Boolean(editor) && editor!.document.uri.toString() === originalDoc.uri.toString();

  if (sameDocAsActiveEditor && editor && !editor.selection.isEmpty) {
    const startOffset = originalDoc.offsetAt(editor.selection.start);
    const endOffset = originalDoc.offsetAt(editor.selection.end);
    const rawDoc = originalDoc.getText();
    return rawDoc.slice(0, startOffset) + proposed + rawDoc.slice(endOffset);
  }

  if (
    targetSymbol &&
    !['FULL_FILE', 'FILE_OUTLINE', 'PROJECT_SCAFFOLD', 'FILE_SCOPE'].includes(targetSymbol) &&
    !targetSymbol.startsWith('lines_')
  ) {
    const symbolMentionedInProposal = new RegExp(`\\b${escapeRegExp(targetSymbol)}\\b`).test(proposed);
    const looksLikePartialBlock =
      symbolMentionedInProposal &&
      propLines.length < origLines.length * 0.85 &&
      !/^(?:import\s|from\s|package\s|#include\s)/m.test(proposed);

    if (looksLikePartialBlock) {
      const range =
        originalDoc.languageId === 'python'
          ? findPythonSymbolRange(origLines, targetSymbol)
          : findBraceSymbolRange(origLines, targetSymbol);

      if (range) {
        const [startIdx, endIdx] = range;
        const origIndentMatch = origLines[startIdx].match(/^(\s*)/);
        const origIndent = origIndentMatch ? origIndentMatch[1] : '';
        const propFirstIndent = (propLines[0].match(/^(\s*)/) || ['', ''])[1];

        const reindented =
          origIndent && propFirstIndent === ''
            ? propLines.map((l) => (l.length > 0 ? `${origIndent}${l}` : l))
            : propLines;

        const updatedLines = [
          ...origLines.slice(0, startIdx),
          ...reindented,
          ...origLines.slice(endIdx + 1),
        ];
        return updatedLines.join('\n');
      }
    }
  }

  // Safely merge partial <script>/<style> or JS additions into an existing HTML document instead of wiping it out
  if (isHtmlDoc && /<\/body>|<\/html>/i.test(originalText) && !/<(?:!doctype|html)\b/i.test(proposed)) {
    const wrappedBlock =
      /<script[\s>]|<style[\s>]/i.test(proposed)
        ? proposed
        : ['javascript', 'js', ''].includes(extracted.lang) &&
            /\b(?:function|const|let|var|document|window|localStorage)\b/.test(proposed)
          ? `<script>\n${proposed}\n</script>`
          : null;

    if (wrappedBlock) {
      const fnMatch = wrappedBlock.match(/\bfunction\s+([A-Za-z_]\w*)/);
      if (fnMatch) {
        const scriptRe = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
        for (const sm of originalText.matchAll(scriptRe)) {
          if (new RegExp(`\\bfunction\\s+${escapeRegExp(fnMatch[1])}\\b`).test(sm[0]) && sm.index !== undefined) {
            // Preserve any existing functions in the original <script> omitted by a partial LLM rewrite
            let mergedScript = wrappedBlock;
            const origScriptLines = sm[0].split('\n');
            const origFnDefs = Array.from(
              sm[0].matchAll(/^[ \t]*(?:async\s+)?function\s+([A-Za-z_]\w*)\s*\(/gm)
            ).map((m) => m[1]);
            const preservedChunks: string[] = [];
            for (const origFn of origFnDefs) {
              if (!new RegExp(`\\bfunction\\s+${escapeRegExp(origFn)}\\b`).test(wrappedBlock)) {
                const fnRange = findBraceSymbolRange(origScriptLines, origFn);
                if (fnRange) {
                  preservedChunks.push(origScriptLines.slice(fnRange[0], fnRange[1] + 1).join('\n'));
                }
              }
            }
            if (preservedChunks.length > 0 && /<\/script>/i.test(mergedScript)) {
              mergedScript = mergedScript.replace(
                /<\/script>/i,
                `\n${preservedChunks.join('\n\n')}\n</script>`
              );
            }
            return (
              originalText.slice(0, sm.index) +
              mergedScript +
              originalText.slice(sm.index + sm[0].length)
            );
          }
        }
      }
      if (/<\/body>/i.test(originalText)) {
        return originalText.replace(/<\/body>/i, `${wrappedBlock}\n</body>`);
      }
      if (/<\/html>/i.test(originalText)) {
        return originalText.replace(/<\/html>/i, `${wrappedBlock}\n</html>`);
      }
    }
  }

  // Try matching a single top-level symbol defined inside the proposal when targetSymbol is FILE_SCOPE/FULL_FILE
  const defMatch = proposed.match(/^(?:async\s+)?(?:def|class|function)\s+([A-Za-z_]\w*)/m);
  if (defMatch && propLines.length < origLines.length * 0.75) {
    const inferredRange =
      originalDoc.languageId === 'python'
        ? findPythonSymbolRange(origLines, defMatch[1])
        : findBraceSymbolRange(origLines, defMatch[1]);
    if (inferredRange) {
      const [startIdx, endIdx] = inferredRange;
      return [
        ...origLines.slice(0, startIdx),
        ...propLines,
        ...origLines.slice(endIdx + 1),
      ].join('\n');
    }
  }

  // Guard against wiping out an existing file with a short/partial snippet
  if (origLines.length > 20 && propLines.length < origLines.length * 0.45) {
    return null;
  }

  return proposed;
}

async function closeDiffTabsForUri(previewUri: vscode.Uri): Promise<void> {
  const target = previewUri.toString();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (
        (tab.input instanceof vscode.TabInputTextDiff &&
          (tab.input.original.toString() === target ||
            tab.input.modified.toString() === target)) ||
        (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === target)
      ) {
        await vscode.window.tabGroups.close(tab, true);
      }
    }
  }
}

async function replaceDocumentText(doc: vscode.TextDocument, text: string): Promise<boolean> {
  const edit = new vscode.WorkspaceEdit();
  const lastLine = Math.max(0, doc.lineCount - 1);
  const fullRange = new vscode.Range(
    new vscode.Position(0, 0),
    doc.lineAt(lastLine).range.end
  );
  edit.replace(doc.uri, fullRange, text);
  const applied = await vscode.workspace.applyEdit(edit);
  if (applied) {
    await doc.save();
  }
  return applied;
}

async function pickNewWorkspaceUri(suggestedName: string): Promise<vscode.Uri | null> {
  const rootFolder = vscode.workspace.workspaceFolders?.[0];
  if (!rootFolder) {
    return null;
  }
  const parsed = path.parse(suggestedName || 'generated.py');
  for (let i = 0; i < 50; i += 1) {
    const candidateName = i === 0 ? `${parsed.name}${parsed.ext}` : `${parsed.name}_${i}${parsed.ext}`;
    const candUri = vscode.Uri.joinPath(rootFolder.uri, candidateName);
    try {
      await vscode.workspace.fs.stat(candUri);
    } catch {
      return candUri;
    }
  }
  return vscode.Uri.joinPath(rootFolder.uri, `${parsed.name}_${Date.now()}${parsed.ext}`);
}

export async function resolveWorkspaceFileUri(rawPath: string): Promise<{
  uri: vscode.Uri;
  existed: boolean;
} | null> {
  const rootFolder = vscode.workspace.workspaceFolders?.[0];
  if (!rootFolder) {
    return null;
  }
  const cleaned = rawPath
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const normalizedRel = path.posix
    .normalize(cleaned)
    .replace(/^(\.\.\/)+/, '')
    .replace(/^\.\//, '');
  if (!normalizedRel || normalizedRel === '.' || normalizedRel === '..') {
    return null;
  }

  const directUri = vscode.Uri.joinPath(rootFolder.uri, normalizedRel);
  try {
    await vscode.workspace.fs.stat(directUri);
    return { uri: directUri, existed: true };
  } catch {
    // Check nested subfolders by basename + suffix (e.g. "bank.html" -> "Partially-working-RAG/templates/bank.html")
  }

  const baseName = path.posix.basename(normalizedRel);
  if (baseName) {
    const matches = await vscode.workspace.findFiles(
      `**/${baseName}`,
      '{**/node_modules/**,**/.git/**,**/venv/**,**/.venv/**,**/__pycache__/**}',
      15
    );
    if (matches.length > 0) {
      const lowerNorm = normalizedRel.toLowerCase();
      const suffixMatch = matches.find((m) =>
        vscode.workspace.asRelativePath(m, false).replace(/\\/g, '/').toLowerCase().endsWith(lowerNorm)
      );
      if (suffixMatch) {
        return { uri: suffixMatch, existed: true };
      }
      if (matches.length === 1) {
        return { uri: matches[0], existed: true };
      }
    }
  }

  return { uri: directUri, existed: false };
}

function extractExplicitTargetPath(aiResponse: string, codeBlockText: string): string | null {
  const mdRe =
    /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*|\*\*|[-*]|\d+\.|File(?:\s+\d+)?:|[ \t]|`)*([A-Za-z0-9_.\-/]+\.[A-Za-z0-9_+-]+)(?:`|\*\*|:|[ \t])*\r?\n```[\w+-]*[ \t]*\r?\n/g;
  let bestPath: string | null = null;
  for (const m of aiResponse.matchAll(mdRe)) {
    const cand = (m[1] || '').trim();
    if (cand && !/^(?:diff|patch)$/i.test(cand)) {
      bestPath = cand;
      break;
    }
  }
  if (bestPath) {
    return bestPath;
  }

  const firstLine = (codeBlockText.split(/\r?\n/, 1)[0] || '').trim();
  const commentMatch = firstLine.match(
    /^(?:#|\/\/|\/\*|--|<!--)[ \t]*(?:File(?:\s+\d+)?:[ \t]*)?`?([A-Za-z0-9_.\-/]+\.[A-Za-z0-9_+-]+)`?[ \t]*(?:\*\/|-->)?[ \t]*$/i
  );
  if (commentMatch?.[1]) {
    return commentMatch[1].trim();
  }
  return null;
}

export interface PendingDiffProposal {
  id: string;
  fileName: string;
  filePath: string;
  targetUri: vscode.Uri;
  originalDoc?: vscode.TextDocument;
  previewUri: vscode.Uri;
  originalText: string;
  proposedFullText: string;
  existedBefore: boolean;
  status: 'pending' | 'accepted' | 'declined';
}

const pendingProposals = new Map<string, PendingDiffProposal>();

export async function stageDiffProposal(
  aiResponse: string,
  taskType: string,
  editor: vscode.TextEditor | undefined,
  targetSymbol?: string,
  targetDoc?: vscode.TextDocument
): Promise<PendingDiffProposal | null> {
  if (taskType === 'scaffold') {
    return null;
  }

  const extracted = extractCodeBlock(aiResponse);
  if (!extracted) {
    return null;
  }

  let existingDoc = targetDoc ?? editor?.document;
  if (existingDoc && taskType === 'explain') {
    return null;
  }

  const explicitTarget = extractExplicitTargetPath(aiResponse, extracted.code);
  let explicitNewUri: vscode.Uri | null = null;
  if (explicitTarget) {
    const resolved = await resolveWorkspaceFileUri(explicitTarget);
    if (resolved) {
      if (resolved.existed) {
        if (!existingDoc || existingDoc.uri.toString() !== resolved.uri.toString()) {
          try {
            existingDoc = await vscode.workspace.openTextDocument(resolved.uri);
          } catch {
            // Fall back to existingDoc
          }
        }
      } else {
        const activeBase = existingDoc ? path.basename(existingDoc.fileName).toLowerCase() : '';
        if (path.posix.basename(explicitTarget).toLowerCase() !== activeBase) {
          existingDoc = undefined;
          explicitNewUri = resolved.uri;
        }
      }
    }
  }

  if (existingDoc) {
    const originalText = existingDoc.getText();
    const normalizedOriginal = originalText.replace(/\r\n/g, '\n');
    const proposedFullText = buildProposedDocumentText(existingDoc, editor, extracted, targetSymbol);

    if (proposedFullText === null || proposedFullText === normalizedOriginal) {
      return null;
    }

    const fileName = existingDoc.fileName.split(/[\\/]/).pop() || 'file';
    const id = `diff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const previewUri = vscode.Uri.parse(
      `${PRISM_DIFF_SCHEME}:/${encodeURIComponent(fileName)}?id=${id}`
    );
    prismDiffProvider.set(previewUri, originalText);

    await replaceDocumentText(existingDoc, proposedFullText);

    const proposal: PendingDiffProposal = {
      id,
      fileName,
      filePath: existingDoc.fileName,
      targetUri: existingDoc.uri,
      originalDoc: existingDoc,
      previewUri,
      originalText,
      proposedFullText,
      existedBefore: true,
      status: 'pending',
    };
    pendingProposals.set(id, proposal);
    return proposal;
  }

  // No file matched on disk -> create the new file in the workspace directly so user sees it right away
  const suggestedName = suggestFilenameForBlock(extracted, taskType);
  const newUri = explicitNewUri ?? (await pickNewWorkspaceUri(suggestedName));
  if (!newUri) {
    return null;
  }

  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(newUri, '..'));
  await vscode.workspace.fs.writeFile(newUri, new TextEncoder().encode(extracted.code));
  const newDoc = await vscode.workspace.openTextDocument(newUri);
  await vscode.window.showTextDocument(newDoc, { preview: false });

  const fileName = newDoc.fileName.split(/[\\/]/).pop() || suggestedName;
  const id = `diff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const previewUri = vscode.Uri.parse(
    `${PRISM_DIFF_SCHEME}:/${encodeURIComponent(fileName)}?id=${id}`
  );
  prismDiffProvider.set(previewUri, '');

  const proposal: PendingDiffProposal = {
    id,
    fileName,
    filePath: newDoc.fileName,
    targetUri: newUri,
    originalDoc: newDoc,
    previewUri,
    originalText: '',
    proposedFullText: extracted.code,
    existedBefore: false,
    status: 'pending',
  };
  pendingProposals.set(id, proposal);
  return proposal;
}

export async function openDiffProposal(proposalId: string): Promise<void> {
  const proposal = pendingProposals.get(proposalId);
  if (!proposal) {
    return;
  }
  if (!proposal.existedBefore) {
    const doc = await vscode.workspace.openTextDocument(proposal.targetUri);
    await vscode.window.showTextDocument(doc, { preview: false });
    return;
  }
  prismDiffProvider.set(proposal.previewUri, proposal.originalText);
  await vscode.commands.executeCommand(
    'vscode.diff',
    proposal.previewUri,
    proposal.targetUri,
    `PrismIDE Review (${proposal.fileName}: Original ↔ Proposed)`
  );
}

export async function acceptDiffProposal(proposalId: string): Promise<boolean> {
  const proposal = pendingProposals.get(proposalId);
  if (!proposal || proposal.status !== 'pending') {
    return false;
  }
  proposal.status = 'accepted';
  try {
    if (proposal.originalDoc && proposal.originalDoc.isDirty) {
      await proposal.originalDoc.save();
    }
    vscode.window.showInformationMessage(`PrismIDE: Accepted changes in ${proposal.fileName}.`);
    return true;
  } finally {
    await closeDiffTabsForUri(proposal.previewUri);
    prismDiffProvider.delete(proposal.previewUri);
  }
}

export async function declineDiffProposal(proposalId: string): Promise<void> {
  const proposal = pendingProposals.get(proposalId);
  if (!proposal || proposal.status !== 'pending') {
    return;
  }
  proposal.status = 'declined';
  try {
    if (proposal.existedBefore) {
      const doc = proposal.originalDoc ?? (await vscode.workspace.openTextDocument(proposal.targetUri));
      await replaceDocumentText(doc, proposal.originalText);
      vscode.window.showInformationMessage(`PrismIDE: Reverted ${proposal.fileName} to original.`);
    } else {
      await closeDiffTabsForUri(proposal.targetUri);
      try {
        await vscode.workspace.fs.delete(proposal.targetUri, { useTrash: false });
      } catch {
        // ignore if already removed
      }
      vscode.window.showInformationMessage(`PrismIDE: Declined and removed ${proposal.fileName}.`);
    }
  } finally {
    await closeDiffTabsForUri(proposal.previewUri);
    prismDiffProvider.delete(proposal.previewUri);
  }
}
