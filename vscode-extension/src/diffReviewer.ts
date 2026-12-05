import * as vscode from 'vscode';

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

function extractCodeBlock(aiResponse: string): ExtractedCodeBlock | null {
  const match = aiResponse.match(/```([\w+-]*)[ \t]*\r?\n([\s\S]*?)```/);
  if (!match) {
    return null;
  }
  const code = match[2].replace(/\r\n/g, '\n').replace(/\n+$/, '');
  if (!code.trim()) {
    return null;
  }
  return {
    lang: (match[1] || '').toLowerCase(),
    code,
  };
}

function applyUnifiedDiff(originalText: string, diffText: string): string | null {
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
    let idx = Math.max(0, hunk.oldStart - 1 + offset);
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
): string {
  const originalText = originalDoc.getText().replace(/\r\n/g, '\n');
  const proposed = extracted.code;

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
    !['FULL_FILE', 'FILE_OUTLINE', 'PROJECT_SCAFFOLD'].includes(targetSymbol) &&
    !targetSymbol.startsWith('lines_')
  ) {
    const origLines = originalText.split('\n');
    const symbolMentionedInProposal = new RegExp(`\\b${escapeRegExp(targetSymbol)}\\b`).test(proposed);
    const looksLikePartialBlock =
      symbolMentionedInProposal &&
      proposed.split('\n').length < origLines.length * 0.85 &&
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
        const propLines = proposed.split('\n');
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

  return proposed;
}

async function closeDiffTabsForUri(previewUri: vscode.Uri): Promise<void> {
  const target = previewUri.toString();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (
        tab.input instanceof vscode.TabInputTextDiff &&
        tab.input.modified.toString() === target
      ) {
        await vscode.window.tabGroups.close(tab, true);
      }
    }
  }
}

export async function presentResponse(
  aiResponse: string,
  taskType: string,
  editor: vscode.TextEditor | undefined,
  outputChannel: vscode.OutputChannel,
  targetSymbol?: string,
  targetDoc?: vscode.TextDocument
): Promise<void> {
  outputChannel.clear();
  outputChannel.appendLine(`[PrismIDE | ${taskType.toUpperCase()}]`);
  outputChannel.appendLine('----------------------------------------');
  outputChannel.appendLine(aiResponse);
  outputChannel.show(true);

  const originalDoc = targetDoc ?? editor?.document;
  if (!originalDoc || taskType === 'explain' || taskType === 'scaffold') {
    return;
  }

  const shouldOfferDiff =
    taskType === 'fix_error' ||
    taskType === 'refactor' ||
    taskType === 'write_tests' ||
    taskType === 'general';

  if (!shouldOfferDiff) {
    return;
  }

  const extracted = extractCodeBlock(aiResponse);
  if (!extracted) {
    return;
  }

  const originalText = originalDoc.getText().replace(/\r\n/g, '\n');
  const proposedFullText = buildProposedDocumentText(originalDoc, editor, extracted, targetSymbol);

  if (proposedFullText === originalText) {
    vscode.window.showInformationMessage('PrismIDE: Proposed code matches the current file.');
    return;
  }

  const fileName = originalDoc.fileName.split(/[\\/]/).pop() || 'file';
  const previewUri = vscode.Uri.parse(
    `${PRISM_DIFF_SCHEME}:/${encodeURIComponent(fileName)}?ts=${Date.now()}`
  );
  prismDiffProvider.set(previewUri, proposedFullText);

  await vscode.commands.executeCommand(
    'vscode.diff',
    originalDoc.uri,
    previewUri,
    `PrismIDE Proposed Changes (${fileName})`
  );

  const choice = await vscode.window.showInformationMessage(
    `PrismIDE: Review proposed changes for ${fileName}.`,
    'Accept Changes',
    'Decline'
  );

  try {
    if (choice === 'Accept Changes') {
      const edit = new vscode.WorkspaceEdit();
      const lastLine = Math.max(0, originalDoc.lineCount - 1);
      const fullRange = new vscode.Range(
        new vscode.Position(0, 0),
        originalDoc.lineAt(lastLine).range.end
      );
      edit.replace(originalDoc.uri, fullRange, proposedFullText);
      const applied = await vscode.workspace.applyEdit(edit);
      if (applied) {
        await originalDoc.save();
        vscode.window.showInformationMessage(`PrismIDE: Applied and saved changes to ${fileName}.`);
      } else {
        vscode.window.showWarningMessage(`PrismIDE: Failed to apply edits to ${fileName}.`);
      }
    }
  } finally {
    await closeDiffTabsForUri(previewUri);
    prismDiffProvider.delete(previewUri);
  }
}
