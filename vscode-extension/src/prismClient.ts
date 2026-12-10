import * as vscode from 'vscode';
import * as path from 'path';
import { getLastTerminalExecution, ScaffoldManifest } from './scaffoldMaterializer';

export interface BackendStats {
  total_entries: number;
  total_hits: number;
  total_tokens_avoided: number;
  cache_hit_tokens_avoided?: number;
  slice_tokens_saved?: number;
  scaffold_tokens_saved?: number;
  total_tokens_saved: number;
}

export interface ContextPreview {
  isEmptyWorkspace: boolean;
  activeFile: string | null;
  activeFilePath: string | null;
  targetFile: string | null;
  targetFilePath: string | null;
  targetSymbol: string | null;
  mode: string;
  rawTokens: number;
  slicedTokens: number;
  tokensSaved: number;
  reductionPct: number;
  hasError: boolean;
  errorSummary: string | null;
  errorLine: number | null;
  useFullFile: boolean;
}

export type ProviderMode = 'gemini_web' | 'ollama_local' | 'api_direct';

export interface PrismRunOptions {
  prompt: string;
  forcedTaskType?: string;
  useFullFile?: boolean;
  stderrTraceback?: string;
  forceRefresh?: boolean;
  providerMode?: ProviderMode;
  ollamaModel?: string;
  apiKey?: string;
  onPhase?: (label: string) => void;
  signal?: AbortSignal;
  onJobQueued?: (jobId: string) => void;
}

export interface PrismRunResult {
  taskType: string;
  aiResponse: string;
  cacheHit: boolean;
  matchType?: string;
  similarity?: number;
  latencyMs: number;
  provider: string;
  targetModel?: string;
  targetSymbol?: string;
  targetFilename?: string;
  targetDoc?: vscode.TextDocument;
  activeEditor?: vscode.TextEditor;
  rawTokens: number;
  slicedTokens: number;
  tokensSaved: number;
  reductionPct: number;
  isScaffold: boolean;
  scaffoldManifest?: ScaffoldManifest;
  multiFileManifest?: ScaffoldManifest;
  terminalCommands?: string[];
  slicedCode?: string;
  scaffoldError?: string;
}

export function getBackendUrl(): string {
  return vscode.workspace.getConfiguration('prismide').get<string>('backendUrl', 'http://127.0.0.1:8000');
}

function isOfflineMode(): boolean {
  return vscode.workspace.getConfiguration('prismide').get<boolean>('offlineMode', false);
}

export function getProviderMode(): ProviderMode {
  if (isOfflineMode()) {
    return 'ollama_local';
  }
  const mode = vscode.workspace
    .getConfiguration('prismide')
    .get<string>('providerMode', 'gemini_web');
  if (mode === 'ollama_local' || mode === 'api_direct') {
    return mode;
  }
  return 'gemini_web';
}

export async function setProviderMode(mode: ProviderMode): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('prismide');
  await cfg.update('providerMode', mode, vscode.ConfigurationTarget.Global);
  await cfg.update('offlineMode', mode === 'ollama_local', vscode.ConfigurationTarget.Global);
}

export function getOllamaModel(): string {
  return vscode.workspace
    .getConfiguration('prismide')
    .get<string>('ollamaModel', 'qwen2.5-coder:7b');
}

export async function setOllamaModel(model: string): Promise<void> {
  await vscode.workspace
    .getConfiguration('prismide')
    .update('ollamaModel', model, vscode.ConfigurationTarget.Global);
}

export async function getWorkspaceFiles(): Promise<string[]> {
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

export function inferTaskTypeFromPrompt(prompt: string, isEmptyWorkspace: boolean): string {
  if (isEmptyWorkspace) {
    return 'scaffold';
  }
  const lower = prompt.toLowerCase();
  if (/\b(scaffold|create\s+(?:a\s+)?(?:new\s+)?project|new\s+project|from\s+scratch|boilerplate)\b/.test(lower)) {
    return 'scaffold';
  }
  if (/\b(fix|error|bug|broken|crash|traceback|indent|indentation|syntax|failing|debug|resolve)\b/.test(lower)) {
    return 'fix_error';
  }
  if (/\b(run|execute|terminal|shell|command|pip\s+install|npm\s+install|start\s+server)\b/.test(lower)) {
    return 'general';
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

export async function resolveLocalImportDocs(doc: vscode.TextDocument): Promise<vscode.TextDocument[]> {
  const dir = path.dirname(doc.fileName);
  const wsRoot = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath || dir;
  const text = doc.getText();
  const candidates = new Set<string>();

  for (const rawLine of text.split(/\r?\n/)) {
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

export interface ResolvedErrorContext {
  targetDoc: vscode.TextDocument | undefined;
  errorLine: number | undefined;
  stderrTraceback: string | undefined;
  importedDocs: vscode.TextDocument[];
  firstErrorMessage: string | undefined;
}

export async function resolveCrossFileErrorContext(
  editor: vscode.TextEditor | undefined,
  taskType: string
): Promise<ResolvedErrorContext> {
  if (!editor) {
    return {
      targetDoc: undefined,
      errorLine: undefined,
      stderrTraceback: undefined,
      importedDocs: [],
      firstErrorMessage: undefined,
    };
  }

  const activeDoc = editor.document;
  const importedDocs = await resolveLocalImportDocs(activeDoc);

  if (taskType !== 'fix_error' && taskType !== 'general') {
    return {
      targetDoc: activeDoc,
      errorLine: undefined,
      stderrTraceback: undefined,
      importedDocs,
      firstErrorMessage: undefined,
    };
  }

  if (importedDocs.length > 0 && getErrorDiagnostics(activeDoc.uri).length === 0) {
    await new Promise((r) => setTimeout(r, 120));
  }

  const activeErrors = getErrorDiagnostics(activeDoc.uri);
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
          firstErrorMessage: firstErr.message,
        };
      }
    }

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
              firstErrorMessage: firstErr.message,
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
      firstErrorMessage: firstErr.message,
    };
  }

  return {
    targetDoc: activeDoc,
    errorLine: undefined,
    stderrTraceback: undefined,
    importedDocs,
    firstErrorMessage: undefined,
  };
}

export async function fetchBackendHealth(backendUrl: string): Promise<{ online: boolean; models: any[] }> {
  try {
    const res = await fetch(`${backendUrl}/health`);
    if (!res.ok) {
      return { online: false, models: [] };
    }
    const data: any = await res.json();
    return {
      online: true,
      models: Array.isArray(data.discovered_gemini_models) ? data.discovered_gemini_models : [],
    };
  } catch {
    return { online: false, models: [] };
  }
}

export async function fetchCacheStats(backendUrl: string): Promise<BackendStats | null> {
  try {
    const res = await fetch(`${backendUrl}/cache/stats`);
    if (!res.ok) {
      return null;
    }
    return (await res.json()) as BackendStats;
  } catch {
    return null;
  }
}

export async function fetchRecentCache(backendUrl: string, limit = 12): Promise<any[]> {
  try {
    const res = await fetch(`${backendUrl}/cache/recent?limit=${limit}`);
    if (!res.ok) {
      return [];
    }
    const data: any = await res.json();
    return Array.isArray(data.entries) ? data.entries : [];
  } catch {
    return [];
  }
}

export async function clearBackendCache(backendUrl: string, includeLedger = false): Promise<boolean> {
  try {
    const res = await fetch(`${backendUrl}/cache/clear?include_ledger=${includeLedger}`, {
      method: 'DELETE',
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function invalidateBackendCacheEntry(
  backendUrl: string,
  prompt: string,
  slicedCode: string,
  taskType: string
): Promise<boolean> {
  try {
    const res = await fetch(`${backendUrl}/cache/invalidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, sliced_code: slicedCode, task_type: taskType }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function triggerBridgeNewChat(backendUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${backendUrl}/bridge/new-chat`, { method: 'POST' });
    return res.ok;
  } catch {
    return false;
  }
}

export async function cancelBackendJob(backendUrl: string, jobId: string): Promise<boolean> {
  try {
    const res = await fetch(`${backendUrl}/dispatch/cancel/${encodeURIComponent(jobId)}`, {
      method: 'POST',
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchModelsOverview(backendUrl: string, quant = 'q4_K_M'): Promise<any | null> {
  try {
    const res = await fetch(`${backendUrl}/models/overview?quant=${encodeURIComponent(quant)}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function startOllamaSetup(backendUrl: string): Promise<any> {
  const res = await fetch(`${backendUrl}/models/ollama/setup`, { method: 'POST' });
  if (!res.ok) {
    throw new Error(await res.text());
  }
  return await res.json();
}

export async function getOllamaSetupStatus(backendUrl: string, jobId: string): Promise<any | null> {
  try {
    const res = await fetch(`${backendUrl}/models/ollama/setup/status/${encodeURIComponent(jobId)}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function uninstallOllamaRuntime(backendUrl: string, removeModels = false): Promise<any> {
  const res = await fetch(
    `${backendUrl}/models/ollama/uninstall?remove_models=${removeModels}`,
    { method: 'DELETE' }
  );
  if (!res.ok) {
    throw new Error(await res.text());
  }
  return await res.json();
}

export async function startModelPull(backendUrl: string, model: string): Promise<any> {
  const res = await fetch(`${backendUrl}/models/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  });
  if (!res.ok) {
    throw new Error(await res.text());
  }
  return await res.json();
}

export async function getModelPullStatus(backendUrl: string, jobId: string): Promise<any | null> {
  try {
    const res = await fetch(`${backendUrl}/models/pull/status/${encodeURIComponent(jobId)}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function deleteLocalModel(backendUrl: string, model: string): Promise<void> {
  const res = await fetch(`${backendUrl}/models/delete?model=${encodeURIComponent(model)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw new Error(await res.text());
  }
}

export async function detectApiKey(backendUrl: string, apiKey: string): Promise<any> {
  const res = await fetch(`${backendUrl}/apikey/detect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey }),
  });
  if (!res.ok) {
    return { valid: false, provider: null, label: 'Detection failed' };
  }
  return await res.json();
}

function getPrimaryCodeEditor(): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active && ['file', 'untitled'].includes(active.document.uri.scheme)) {
    return active;
  }
  return vscode.window.visibleTextEditors.find((e) =>
    ['file', 'untitled'].includes(e.document.uri.scheme)
  );
}

export async function previewActiveContext(useFullFile: boolean): Promise<ContextPreview> {
  const backendUrl = getBackendUrl();
  const editor = getPrimaryCodeEditor();
  const workspaceFiles = await getWorkspaceFiles();
  const hasEditorCode = Boolean(editor && editor.document.getText().trim().length > 0);
  const isEmptyWorkspace = !hasEditorCode && workspaceFiles.length === 0;

  if (!editor) {
    return {
      isEmptyWorkspace,
      activeFile: null,
      activeFilePath: null,
      targetFile: null,
      targetFilePath: null,
      targetSymbol: isEmptyWorkspace ? 'PROJECT_SCAFFOLD' : null,
      mode: isEmptyWorkspace ? 'scaffold' : 'no_editor',
      rawTokens: 0,
      slicedTokens: 0,
      tokensSaved: 0,
      reductionPct: 0,
      hasError: false,
      errorSummary: null,
      errorLine: null,
      useFullFile,
    };
  }

  const errCtx = await resolveCrossFileErrorContext(editor, 'general');
  const targetDoc = errCtx.targetDoc || editor.document;
  const isSameDoc = targetDoc.uri.toString() === editor.document.uri.toString();
  const line = errCtx.errorLine ?? (isSameDoc ? editor.selection.active.line + 1 : undefined);
  const selectionStart = isSameDoc && !editor.selection.isEmpty ? editor.selection.start.line + 1 : undefined;
  const selectionEnd = isSameDoc && !editor.selection.isEmpty ? editor.selection.end.line + 1 : undefined;

  const activeName = path.basename(editor.document.fileName);
  const targetName = path.basename(targetDoc.fileName);

  try {
    const res = await fetch(`${backendUrl}/slice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: targetDoc.getText(),
        line,
        error_line: errCtx.errorLine,
        filename: targetDoc.fileName,
        base_dir: path.dirname(targetDoc.fileName),
        selection_start: selectionStart,
        selection_end: selectionEnd,
        min_slice_tokens: useFullFile ? 999999 : 600,
      }),
    });
    if (res.ok) {
      const slice: any = await res.json();
      return {
        isEmptyWorkspace,
        activeFile: activeName,
        activeFilePath: editor.document.fileName,
        targetFile: targetName,
        targetFilePath: targetDoc.fileName,
        targetSymbol: slice.target_symbol || null,
        mode: slice.mode || 'unknown',
        rawTokens: Number(slice.raw_tokens ?? 0),
        slicedTokens: Number(slice.sliced_tokens ?? 0),
        tokensSaved: Number(slice.tokens_saved ?? 0),
        reductionPct: Number(slice.reduction_pct ?? 0),
        hasError: Boolean(errCtx.errorLine),
        errorSummary: errCtx.firstErrorMessage || null,
        errorLine: errCtx.errorLine || null,
        useFullFile,
      };
    }
  } catch {
    // fallback if backend is offline
  }

  return {
    isEmptyWorkspace,
    activeFile: activeName,
    activeFilePath: editor.document.fileName,
    targetFile: targetName,
    targetFilePath: targetDoc.fileName,
    targetSymbol: null,
    mode: 'offline',
    rawTokens: 0,
    slicedTokens: 0,
    tokensSaved: 0,
    reductionPct: 0,
    hasError: Boolean(errCtx.errorLine),
    errorSummary: errCtx.firstErrorMessage || null,
    errorLine: errCtx.errorLine || null,
    useFullFile,
  };
}

async function pollJobUntilComplete(
  backendUrl: string,
  jobId: string,
  signal?: AbortSignal
): Promise<any> {
  const deadline = Date.now() + 125_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new DOMException('Cancelled by user', 'AbortError');
    }
    await new Promise((r) => setTimeout(r, 500));
    if (signal?.aborted) {
      throw new DOMException('Cancelled by user', 'AbortError');
    }
    const res = await fetch(`${backendUrl}/dispatch/status/${jobId}`, { signal });
    if (!res.ok) continue;
    const data: any = await res.json();
    if (data.status === 'completed') {
      return data;
    }
    if (data.status === 'cancelled') {
      throw new DOMException('Cancelled by user', 'AbortError');
    }
    if (data.status === 'failed') {
      throw new Error(data.error || 'Gemini browser bridge failed to execute prompt.');
    }
  }
  throw new Error('Timed out waiting for PrismIDE browser bridge response.');
}

async function collectRelatedWorkspaceDocs(
  activeDoc: vscode.TextDocument | undefined,
  prompt: string,
  workspaceFiles: string[],
  existingImported: vscode.TextDocument[]
): Promise<vscode.TextDocument[]> {
  const rootFolder = vscode.workspace.workspaceFolders?.[0];
  if (!rootFolder || workspaceFiles.length === 0) {
    return existingImported;
  }

  const docs: vscode.TextDocument[] = [...existingImported];
  const seen = new Set<string>(docs.map((d) => d.uri.fsPath));
  if (activeDoc) {
    seen.add(activeDoc.uri.fsPath);
  }

  const addRelPath = async (relPath: string): Promise<void> => {
    if (docs.length >= 4) {
      return;
    }
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const uri = vscode.Uri.joinPath(rootFolder.uri, cleanRel);
    if (seen.has(uri.fsPath) || !(await fileExists(uri))) {
      return;
    }
    seen.add(uri.fsPath);
    try {
      docs.push(await vscode.workspace.openTextDocument(uri));
    } catch {
      // ignore unreadable/binary files
    }
  };

  const lowerPrompt = prompt.toLowerCase();
  const activeText = activeDoc ? activeDoc.getText() : '';

  // 1. Files explicitly mentioned in the prompt
  for (const wf of workspaceFiles) {
    if (docs.length >= 4) break;
    const wfLower = wf.toLowerCase();
    const baseLower = path.posix.basename(wfLower);
    if (lowerPrompt.includes(wfLower) || (baseLower.length >= 4 && lowerPrompt.includes(baseLower))) {
      await addRelPath(wf);
    }
  }

  // 2. Template / asset references inside active editor (e.g. render_template('bank.html'), src="...")
  if (docs.length < 4 && activeText) {
    const refMatches = activeText.matchAll(/(?:render_template\s*\(\s*['"]|src=['"]|href=['"])([^'"?#)]+)/gi);
    for (const m of refMatches) {
      if (docs.length >= 4) break;
      const ref = (m[1] || '').trim().replace(/^\/+/, '');
      if (!ref || ref.startsWith('http')) continue;
      const refBase = path.posix.basename(ref).toLowerCase();
      const matched = workspaceFiles.find((wf) => {
        const wfl = wf.toLowerCase();
        return wfl === ref.toLowerCase() || wfl.endsWith(`/${ref.toLowerCase()}`) || path.posix.basename(wfl) === refBase;
      });
      if (matched) {
        await addRelPath(matched);
      }
    }
  }

  // 3. When no editor is open (or modifying cross-file project behavior), attach key entrypoints/manifests
  if (docs.length < 4 && (!activeDoc || /\b(all|across|project|app|pages|files|install|run)\b/i.test(prompt))) {
    const priorityNames = new Set([
      'app.py',
      'main.py',
      'server.py',
      'rag_agent.py',
      'index.html',
      'package.json',
      'requirements.txt',
      'python_dependencies.txt',
    ]);
    for (const wf of workspaceFiles) {
      if (docs.length >= 4) break;
      const base = path.posix.basename(wf).toLowerCase();
      if (priorityNames.has(base)) {
        await addRelPath(wf);
      }
    }
  }

  return docs;
}

export async function executePrismTask(opts: PrismRunOptions): Promise<PrismRunResult> {
  const backendUrl = getBackendUrl();
  const editor = getPrimaryCodeEditor();
  const workspaceFiles = await getWorkspaceFiles();
  const wsRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  const hasEditorCode = Boolean(editor && editor.document.getText().trim().length > 0);
  const isEmptyWorkspace = !hasEditorCode && workspaceFiles.length === 0;
  const taskType = opts.forcedTaskType || inferTaskTypeFromPrompt(opts.prompt, isEmptyWorkspace);

  const errCtx = await resolveCrossFileErrorContext(editor, taskType);
  let targetDoc = errCtx.targetDoc;
  const relatedDocs = await collectRelatedWorkspaceDocs(
    targetDoc ?? editor?.document,
    opts.prompt,
    workspaceFiles,
    errCtx.importedDocs
  );

  const isActiveTarget = Boolean(
    editor && targetDoc && editor.document.uri.toString() === targetDoc.uri.toString()
  );

  const code = targetDoc
    ? targetDoc.getText()
    : workspaceFiles.length > 0
    ? `# Workspace files:\n${workspaceFiles.slice(0, 40).join('\n')}`
    : '';
  const filename = targetDoc ? targetDoc.fileName : 'workspace';
  const baseDir = targetDoc ? path.dirname(targetDoc.fileName) : wsRootPath;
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

  const lastTerm = getLastTerminalExecution();
  const mentionsTerminalOrFailure =
    /\b(terminal|output|result|error|failed|did\s*n[o']?t\s+work|not\s+working|unable\s+to\s+see|traceback)\b/i.test(
      opts.prompt
    );
  const alreadyHasTerminalTrace = Boolean(
    opts.stderrTraceback && /(?:Exit Code:|LAST TERMINAL EXECUTION:)/i.test(opts.stderrTraceback)
  );
  const terminalContext =
    !alreadyHasTerminalTrace && lastTerm && (mentionsTerminalOrFailure || opts.stderrTraceback)
      ? `[LAST TERMINAL EXECUTION: ${lastTerm.command} | exitCode=${lastTerm.exitCode}]\n${lastTerm.combinedOutput}`
      : undefined;

  const combinedTraceback = [errCtx.stderrTraceback, opts.stderrTraceback, terminalContext]
    .filter((s): s is string => Boolean(s && s.trim()))
    .join('\n\n') || undefined;

  const effectiveForceRefresh = Boolean(
    opts.forceRefresh || (lastTerm && mentionsTerminalOrFailure && lastTerm.exitCode !== 0)
  );

  const t0 = Date.now();
  opts.onPhase?.(
    taskType === 'scaffold'
      ? 'Scaffolding project'
      : targetDoc && editor && targetDoc.uri.toString() !== editor.document.uri.toString()
      ? `Inspecting ${path.basename(targetDoc.fileName)}`
      : 'Slicing CST'
  );

  const queryRes = await fetch(`${backendUrl}/query`, {
    method: 'POST',
    signal: opts.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      line,
      error_line: errCtx.errorLine,
      filename,
      base_dir: baseDir,
      workspace_root: wsRootPath,
      audit_mode: taskType === 'fix_error',
      min_slice_tokens: opts.useFullFile ? 999999 : 600,
      selection_start: selectionStart,
      selection_end: selectionEnd,
      prompt: opts.prompt,
      task_type: taskType,
      workspace_files: workspaceFiles,
      imported_files: relatedDocs.map((d) => ({
        filename: d.fileName,
        code: d.getText(),
      })),
      stderr_traceback: combinedTraceback,
      offline_mode: isOfflineMode(),
      force_refresh: effectiveForceRefresh,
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
        // Keep existing targetDoc
      }
    }
  }

  const slice = queryData.slice || {};

  if (!queryData.dispatch_to_ai && queryData.response) {
    const elapsed = Date.now() - t0;
    const saved = Math.max(
      Number(queryData.cache?.effective_tokens_saved ?? 0),
      Number(queryData.cache?.tokens_saved ?? 0),
      Number(slice.raw_tokens ?? 0)
    );
    return {
      taskType,
      aiResponse: queryData.response,
      cacheHit: true,
      matchType: queryData.cache?.match_type,
      similarity: queryData.cache?.similarity,
      latencyMs: elapsed,
      provider: queryData.cache?.provider || 'cache',
      targetSymbol: slice.target_symbol,
      targetFilename: queryData.target_filename || targetDoc?.fileName,
      targetDoc,
      activeEditor: editor,
      rawTokens: Number(slice.raw_tokens ?? 0),
      slicedTokens: Number(slice.sliced_tokens ?? 0),
      tokensSaved: saved,
      reductionPct: Number(slice.reduction_pct ?? 0),
      isScaffold: false,
      multiFileManifest: queryData.multi_file_manifest || undefined,
      terminalCommands: Array.isArray(queryData.terminal_commands)
        ? queryData.terminal_commands
        : undefined,
      slicedCode: typeof slice.sliced_code === 'string' ? slice.sliced_code : '',
    };
  }

  const assembly = queryData.assembly;
  const activeMode = opts.providerMode ?? getProviderMode();
  const activeOllamaModel = opts.ollamaModel ?? getOllamaModel();

  let dispatchProvider: ProviderMode = activeMode;
  if (dispatchProvider === 'api_direct' && !opts.apiKey) {
    throw new Error('No API key connected. Open Models & Keys to paste your API key.');
  }

  const phaseLabel =
    dispatchProvider === 'ollama_local'
      ? `Routing to Ollama (${activeOllamaModel})`
      : dispatchProvider === 'api_direct'
      ? 'Routing to Direct API'
      : 'Routing to Gemini Web';
  opts.onPhase?.(phaseLabel);

  const enqueueRes = await fetch(`${backendUrl}/dispatch/enqueue`, {
    method: 'POST',
    signal: opts.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: opts.prompt,
      sliced_code: slice.sliced_code || '',
      assembled_prompt: assembly.assembled_prompt,
      provider: dispatchProvider,
      task_type: assembly.task_type,
      language: (targetDoc?.fileName || filename).split('.').pop() || 'python',
      target_symbol: assembly.target_symbol,
      tokens_saved: slice.tokens_saved || 0,
      sliced_tokens: slice.sliced_tokens || 0,
      ollama_model: activeOllamaModel,
      api_key: dispatchProvider === 'api_direct' ? opts.apiKey : undefined,
    }),
  });

  if (!enqueueRes.ok) {
    throw new Error(`Dispatch failed: ${await enqueueRes.text()}`);
  }

  const enqueueData: any = await enqueueRes.json();
  if (enqueueData.job_id && enqueueData.status === 'queued') {
    opts.onJobQueued?.(String(enqueueData.job_id));
  }
  const jobResult =
    enqueueData.status === 'completed'
      ? enqueueData
      : await pollJobUntilComplete(backendUrl, enqueueData.job_id, opts.signal);

  const elapsed = Date.now() - t0;
  const creditedTokens = Number(jobResult.tokens_saved ?? slice.tokens_saved ?? 0);

  return {
    taskType: assembly.task_type,
    aiResponse: jobResult.ai_response || '',
    cacheHit: false,
    latencyMs: elapsed,
    provider: jobResult.provider || dispatchProvider,
    targetModel: jobResult.target_model || assembly.target_gemini_model || enqueueData.target_model,
    targetSymbol: assembly.target_symbol,
    targetFilename: queryData.target_filename || targetDoc?.fileName,
    targetDoc,
    activeEditor: editor,
    rawTokens: Number(slice.raw_tokens ?? 0),
    slicedTokens: Number(slice.sliced_tokens ?? 0),
    tokensSaved: creditedTokens,
    reductionPct: Number(slice.reduction_pct ?? 0),
    isScaffold: Boolean(queryData.is_scaffold || assembly.task_type === 'scaffold'),
    scaffoldManifest: jobResult.scaffold_manifest,
    multiFileManifest: jobResult.multi_file_manifest || undefined,
    terminalCommands: Array.isArray(jobResult.terminal_commands)
      ? jobResult.terminal_commands
      : undefined,
    slicedCode: typeof slice.sliced_code === 'string' ? slice.sliced_code : '',
    scaffoldError: jobResult.scaffold_error,
  };
}
