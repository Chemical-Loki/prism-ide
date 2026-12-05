import * as vscode from 'vscode';
import * as path from 'path';
import { PrismStatusBar } from './statusBar';
import { materializeScaffold, ScaffoldManifest } from './scaffoldMaterializer';
import { presentResponse, prismDiffProvider, PRISM_DIFF_SCHEME } from './diffReviewer';

function getBackendUrl(): string {
  return vscode.workspace.getConfiguration('prismide').get<string>('backendUrl', 'http://127.0.0.1:8000');
}

function isOfflineMode(): boolean {
  return vscode.workspace.getConfiguration('prismide').get<boolean>('offlineMode', false);
}

async function getWorkspaceFiles(): Promise<string[]> {
  const uris = await vscode.workspace.findFiles(
    '**/*',
    '{**/node_modules/**,**/.git/**,**/venv/**,**/.venv/**,**/__pycache__/**,**/.*,**/.*/**}',
    50
  );
  return uris
    .map((u) => vscode.workspace.asRelativePath(u, false))
    .filter((relPath) => {
      const segments = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
      return segments.length > 0 && !segments.some((seg) => seg.startsWith('.'));
    });
}

async function syncStatusBarFromBackend(backendUrl: string, statusBar: PrismStatusBar): Promise<void> {
  try {
    const res = await fetch(`${backendUrl}/cache/stats`);
    if (!res.ok) {
      return;
    }
    const stats: any = await res.json();
    const totalSaved = Number(stats.total_tokens_saved ?? stats.total_tokens_avoided ?? 0);
    const totalHits = Number(stats.total_hits ?? 0);
    statusBar.syncFromStats(totalSaved, totalHits);
  } catch {
    // Backend may not be running yet at activation time.
  }
}

async function pollJobUntilComplete(backendUrl: string, jobId: string): Promise<any> {
  const deadline = Date.now() + 125_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    const res = await fetch(`${backendUrl}/dispatch/status/${jobId}`);
    if (!res.ok) continue;
    const data: any = await res.json();
    if (data.status === 'completed') {
      return data;
    }
  }
  throw new Error('Timed out waiting for PrismIDE browser bridge response.');
}

function inferTaskTypeFromPrompt(prompt: string, isEmptyWorkspace: boolean): string {
  if (isEmptyWorkspace) {
    return 'scaffold';
  }
  const lower = prompt.toLowerCase();
  if (/\b(scaffold|create project|new project|from scratch|boilerplate)\b/.test(lower)) {
    return 'scaffold';
  }
  if (/\b(fix|error|bug|broken|crash|traceback|indent|indentation|syntax|failing|debug|resolve)\b/.test(lower)) {
    return 'fix_error';
  }
  if (/\b(refactor|clean up|cleanup|optimize|simplify|rewrite|improve|update)\b/.test(lower)) {
    return 'refactor';
  }
  if (/\b(test|tests|pytest|unit test|spec)\b/.test(lower)) {
    return 'write_tests';
  }
  if (/\b(explain|what does|how does|why does|describe|summarize)\b/.test(lower)) {
    return 'explain';
  }
  return 'general';
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return (stat.type & vscode.FileType.File) !== 0;
  } catch {
    return false;
  }
}

async function resolveLocalImportDocs(doc: vscode.TextDocument): Promise<vscode.TextDocument[]> {
  const dir = path.dirname(doc.fileName);
  const wsRoot = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath || dir;
  const text = doc.getText();
  const candidates = new Set<string>();

  for (const rawLine of text.split(/\r?\n/)) {
    // Python: from foo.bar import baz  |  import foo.bar
    const pyMatch = rawLine.match(/^\s*(?:from\s+\.?([\w.]+)\s+import|import\s+([\w.]+))/);
    if (pyMatch) {
      const mod = (pyMatch[1] || pyMatch[2] || '').trim();
      if (mod) {
        const rel = mod.replace(/\./g, path.sep);
        for (const base of [dir, wsRoot]) {
          candidates.add(path.join(base, `${rel}.py`));
          candidates.add(path.join(base, rel, '__init__.py'));
        }
      }
    }
    // JS/TS: import ... from './foo' | require('./foo')
    const jsMatch = rawLine.match(/(?:from\s+|require\s*\(\s*)['"](\.[^'"]+)['"]/);
    if (jsMatch) {
      const rel = jsMatch[1];
      const baseTarget = path.resolve(dir, rel);
      candidates.add(baseTarget);
      for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.py']) {
        candidates.add(`${baseTarget}${ext}`);
        candidates.add(path.join(baseTarget, `index${ext}`));
      }
    }
  }

  const docs: vscode.TextDocument[] = [];
  const seen = new Set<string>([doc.uri.fsPath]);

  for (const cand of candidates) {
    if (docs.length >= 6 || seen.has(cand)) {
      continue;
    }
    const uri = vscode.Uri.file(cand);
    if (await fileExists(uri)) {
      seen.add(cand);
      try {
        docs.push(await vscode.workspace.openTextDocument(uri));
      } catch {
        // ignore unreadable files
      }
    }
  }
  return docs;
}

function getErrorDiagnostics(uri: vscode.Uri): vscode.Diagnostic[] {
  return vscode.languages
    .getDiagnostics(uri)
    .filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
}

interface ResolvedErrorContext {
  targetDoc: vscode.TextDocument | undefined;
  errorLine: number | undefined;
  stderrTraceback: string | undefined;
  importedDocs: vscode.TextDocument[];
}

async function resolveCrossFileErrorContext(
  editor: vscode.TextEditor | undefined,
  taskType: string
): Promise<ResolvedErrorContext> {
  if (!editor) {
    return { targetDoc: undefined, errorLine: undefined, stderrTraceback: undefined, importedDocs: [] };
  }

  const activeDoc = editor.document;
  const importedDocs = await resolveLocalImportDocs(activeDoc);

  if (taskType !== 'fix_error' && taskType !== 'general') {
    return { targetDoc: activeDoc, errorLine: undefined, stderrTraceback: undefined, importedDocs };
  }

  // Give language servers a short tick if imported docs were just opened
  if (importedDocs.length > 0 && getErrorDiagnostics(activeDoc.uri).length === 0) {
    await new Promise((r) => setTimeout(r, 150));
  }

  const activeErrors = getErrorDiagnostics(activeDoc.uri);

  // Check if an imported file has errors while the active file is clean (or only has import-related noise)
  const activeOnlyHasImportNoise =
    activeErrors.length > 0 &&
    activeErrors.every((d) => /import|could not be resolved|cannot find module/i.test(d.message));

  if (activeErrors.length === 0 || activeOnlyHasImportNoise) {
    for (const impDoc of importedDocs) {
      const impErrors = getErrorDiagnostics(impDoc.uri);
      if (impErrors.length > 0) {
        const firstErr = impErrors[0];
        const errLine = firstErr.range.start.line + 1;
        const summary = impErrors
          .slice(0, 5)
          .map((d) => `File "${impDoc.fileName}", line ${d.range.start.line + 1}: ${d.message}`)
          .join('\n');
        return {
          targetDoc: impDoc,
          errorLine: errLine,
          stderrTraceback: `Imported by "${path.basename(activeDoc.fileName)}"\n${summary}`,
          importedDocs,
        };
      }
    }

    // Fallback: if explicitly fixing an error and another workspace file has diagnostics errors
    if (taskType === 'fix_error') {
      for (const [diagUri, diags] of vscode.languages.getDiagnostics()) {
        if (diagUri.scheme !== 'file' || diagUri.toString() === activeDoc.uri.toString()) {
          continue;
        }
        const errs = diags.filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
        if (errs.length > 0) {
          try {
            const otherDoc = await vscode.workspace.openTextDocument(diagUri);
            const firstErr = errs[0];
            const errLine = firstErr.range.start.line + 1;
            const summary = errs
              .slice(0, 5)
              .map((d) => `File "${otherDoc.fileName}", line ${d.range.start.line + 1}: ${d.message}`)
              .join('\n');
            return {
              targetDoc: otherDoc,
              errorLine: errLine,
              stderrTraceback: `Active file "${path.basename(activeDoc.fileName)}" had no errors; workspace error found:\n${summary}`,
              importedDocs,
            };
          } catch {
            // ignore
          }
        }
      }
    }
  }

  if (activeErrors.length > 0) {
    const firstErr = activeErrors[0];
    const errLine = firstErr.range.start.line + 1;
    const summary = activeErrors
      .slice(0, 5)
      .map((d) => `File "${activeDoc.fileName}", line ${d.range.start.line + 1}: ${d.message}`)
      .join('\n');
    return {
      targetDoc: activeDoc,
      errorLine: errLine,
      stderrTraceback: summary,
      importedDocs,
    };
  }

  return { targetDoc: activeDoc, errorLine: undefined, stderrTraceback: undefined, importedDocs };
}

async function runPrismTask(
  forcedTaskType: string | undefined,
  statusBar: PrismStatusBar,
  outputChannel: vscode.OutputChannel
): Promise<void> {
  const backendUrl = getBackendUrl();
  const editor = vscode.window.activeTextEditor;
  const workspaceFiles = await getWorkspaceFiles();

  const hasEditorCode = Boolean(editor && editor.document.getText().trim().length > 0);
  const isEmptyWorkspace = !hasEditorCode && workspaceFiles.length === 0;
  const initialTaskType = forcedTaskType || (isEmptyWorkspace ? 'scaffold' : 'general');

  const promptPlaceholder =
    initialTaskType === 'scaffold'
      ? 'Describe the project to build from scratch (e.g., FastAPI + SQLite todo API with pytest tests)'
      : 'Ask PrismIDE to fix, refactor, explain, or test the code under your cursor...';

  const userPrompt = await vscode.window.showInputBox({
    prompt: `PrismIDE (${initialTaskType.toUpperCase()})`,
    placeHolder: promptPlaceholder,
    ignoreFocusOut: true,
  });

  if (!userPrompt || !userPrompt.trim()) {
    return;
  }

  const taskType = forcedTaskType || inferTaskTypeFromPrompt(userPrompt, isEmptyWorkspace);
  const errCtx = await resolveCrossFileErrorContext(editor, taskType);
  let targetDoc = errCtx.targetDoc;

  const isActiveTarget = Boolean(
    editor && targetDoc && editor.document.uri.toString() === targetDoc.uri.toString()
  );

  const code = targetDoc ? targetDoc.getText() : '';
  const filename = targetDoc ? targetDoc.fileName : 'workspace';
  const baseDir = targetDoc ? path.dirname(targetDoc.fileName) : undefined;
  const line =
    errCtx.errorLine ?? (isActiveTarget && editor ? editor.selection.active.line + 1 : undefined);
  const selectionStart =
    isActiveTarget && editor && !editor.selection.isEmpty
      ? editor.selection.start.line + 1
      : undefined;
  const selectionEnd =
    isActiveTarget && editor && !editor.selection.isEmpty
      ? editor.selection.end.line + 1
      : undefined;

  const t0 = Date.now();
  const workingLabel =
    taskType === 'scaffold'
      ? 'Scaffolding project'
      : targetDoc && editor && targetDoc.uri.toString() !== editor.document.uri.toString()
      ? `Fixing ${path.basename(targetDoc.fileName)}`
      : 'Slicing CST';
  statusBar.setWorking(workingLabel);

  try {
    const queryRes = await fetch(`${backendUrl}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        line,
        error_line: errCtx.errorLine,
        filename,
        base_dir: baseDir,
        audit_mode: taskType === 'fix_error',
        selection_start: selectionStart,
        selection_end: selectionEnd,
        prompt: userPrompt,
        task_type: taskType,
        workspace_files: workspaceFiles,
        imported_files: errCtx.importedDocs.map((d) => ({
          filename: d.fileName,
          code: d.getText(),
        })),
        stderr_traceback: errCtx.stderrTraceback,
        offline_mode: isOfflineMode(),
      }),
    });

    if (!queryRes.ok) {
      throw new Error(`Backend HTTP ${queryRes.status}: ${await queryRes.text()}`);
    }

    const queryData: any = await queryRes.json();

    if (queryData.target_filename && typeof queryData.target_filename === 'string') {
      const resolvedPath = queryData.target_filename;
      if (!targetDoc || targetDoc.fileName !== resolvedPath) {
        try {
          targetDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolvedPath));
        } catch {
          // Keep existing targetDoc if backend returned a non-file label
        }
      }
    }

    if (!queryData.dispatch_to_ai && queryData.response) {
      const elapsed = Date.now() - t0;
      const saved = Math.max(
        Number(queryData.cache?.effective_tokens_saved ?? 0),
        Number(queryData.cache?.tokens_saved ?? 0),
        Number(queryData.slice?.raw_tokens ?? 0)
      );
      statusBar.recordResult(saved, true, elapsed);
      void syncStatusBarFromBackend(backendUrl, statusBar);
      await presentResponse(
        queryData.response,
        taskType,
        editor,
        outputChannel,
        queryData.slice?.target_symbol,
        targetDoc
      );
      return;
    }

    const assembly = queryData.assembly;
    const slice = queryData.slice;
    statusBar.setWorking(`Routing to ${assembly.recommended_provider}`);

    const enqueueRes = await fetch(`${backendUrl}/dispatch/enqueue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: userPrompt,
        sliced_code: slice?.sliced_code || '',
        assembled_prompt: assembly.assembled_prompt,
        provider: assembly.recommended_provider === 'ollama_local' ? 'ollama_local' : 'gemini_web',
        task_type: assembly.task_type,
        language: (targetDoc?.fileName || filename).split('.').pop() || 'python',
        target_symbol: assembly.target_symbol,
        tokens_saved: slice?.tokens_saved || 0,
        sliced_tokens: slice?.sliced_tokens || 0,
      }),
    });

    if (!enqueueRes.ok) {
      throw new Error(`Dispatch failed: ${await enqueueRes.text()}`);
    }

    const enqueueData: any = await enqueueRes.json();
    const jobResult =
      enqueueData.status === 'completed'
        ? enqueueData
        : await pollJobUntilComplete(backendUrl, enqueueData.job_id);

    const elapsed = Date.now() - t0;
    const creditedTokens = Number(jobResult.tokens_saved ?? slice?.tokens_saved ?? 0);
    statusBar.recordResult(creditedTokens, false, elapsed, slice?.reduction_pct || 0);
    void syncStatusBarFromBackend(backendUrl, statusBar);

    if (queryData.is_scaffold || assembly.task_type === 'scaffold') {
      if (jobResult.scaffold_manifest) {
        await materializeScaffold(jobResult.scaffold_manifest as ScaffoldManifest, outputChannel);
      } else {
        outputChannel.appendLine('[PrismIDE Scaffold Raw Output]');
        outputChannel.appendLine(jobResult.ai_response || '');
        outputChannel.show(true);
        vscode.window.showWarningMessage(
          `PrismIDE received scaffold response, but manifest parsing failed: ${jobResult.scaffold_error || 'check Output panel'}`
        );
      }
      return;
    }

    await presentResponse(
      jobResult.ai_response,
      assembly.task_type,
      editor,
      outputChannel,
      assembly.target_symbol,
      targetDoc
    );
  } catch (err: any) {
    statusBar.updateIdle();
    vscode.window.showErrorMessage(`PrismIDE Error: ${err.message || err}`);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const statusBar = new PrismStatusBar();
  const outputChannel = vscode.window.createOutputChannel('PrismIDE');
  const diffProviderRegistration = vscode.workspace.registerTextDocumentContentProvider(
    PRISM_DIFF_SCHEME,
    prismDiffProvider
  );

  void syncStatusBarFromBackend(getBackendUrl(), statusBar);

  context.subscriptions.push(
    statusBar,
    outputChannel,
    diffProviderRegistration,
    vscode.commands.registerCommand('prismide.ask', () =>
      runPrismTask(undefined, statusBar, outputChannel)
    ),
    vscode.commands.registerCommand('prismide.explainSymbol', () =>
      runPrismTask('explain', statusBar, outputChannel)
    ),
    vscode.commands.registerCommand('prismide.fixError', () =>
      runPrismTask('fix_error', statusBar, outputChannel)
    ),
    vscode.commands.registerCommand('prismide.scaffoldProject', () =>
      runPrismTask('scaffold', statusBar, outputChannel)
    ),
    vscode.commands.registerCommand('prismide.showCacheStats', async () => {
      try {
        const res = await fetch(`${getBackendUrl()}/cache/stats`);
        const stats: any = await res.json();
        const totalSaved = Number(stats.total_tokens_saved ?? stats.total_tokens_avoided ?? 0);
        const totalHits = Number(stats.total_hits ?? 0);
        statusBar.syncFromStats(totalSaved, totalHits);
        vscode.window.showInformationMessage(`PrismIDE Cache Stats: ${JSON.stringify(stats)}`);
      } catch {
        vscode.window.showWarningMessage('PrismIDE backend is not reachable at ' + getBackendUrl());
      }
    })
  );
}

export function deactivate(): void {}
