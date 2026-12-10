import * as vscode from 'vscode';
import * as path from 'path';
import { applyUnifiedDiff, resolveWorkspaceFileUri } from './diffReviewer';

export interface ScaffoldFile {
  path: string;
  content: string;
}

export interface ScaffoldManifest {
  project_name: string;
  setup_commands?: string[];
  run_command?: string;
  files: ScaffoldFile[];
}

export interface PendingTerminalCommand {
  id: string;
  label: string;
  command: string;
  cwd: string;
  status: 'pending' | 'accepted' | 'declined';
  urls?: string[];
  isServer?: boolean;
  cloneTargetDir?: string;
}

export interface TerminalExecutionResult {
  cmdId: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  combinedOutput: string;
  urls: string[];
  timestamp: number;
}

const pendingTerminalCommands = new Map<string, PendingTerminalCommand>();
let lastTerminalExecution: TerminalExecutionResult | null = null;
const activeTerminalRuns = new Map<
  vscode.Terminal,
  {
    cmdId: string;
    command: string;
    cwd: string;
    isServer: boolean;
    startedAt: number;
    execution?: any;
    backgroundNotified?: boolean;
    onComplete?: (result: TerminalExecutionResult) => void;
    onBackground?: (info: { cmdId: string; command: string; urls: string[] }) => void;
  }
>();
let shellListenerRegistered = false;
let terminalCounter = 0;
let currentTerminal: vscode.Terminal | null = null;
let currentTerminalCwd = '';
const busyTerminals = new Set<vscode.Terminal>();
const executionStreams = new Map<any, Promise<string>>();

export function isPackageInstallCommand(command: string): boolean {
  const c = command.trim().toLowerCase();
  return (
    /\b(?:pip3?\s+install|pip3?\b[^\n]*\binstall|uv\s+(?:pip\s+install|add|sync)|poetry\s+(?:install|add)|conda\s+install|mamba\s+install|brew\s+install|apt(?:-get)?\s+install|cargo\s+install|go\s+(?:get|install))\b/.test(
      c
    ) ||
    /\b(?:npm|yarn|pnpm|bun)\s+(?:install|i|add|ci)\b/.test(c) ||
    /\bgit\s+clone\b/.test(c)
  );
}

export function isBackgroundServerCommand(command: string): boolean {
  const c = command.trim().toLowerCase();
  if (isPackageInstallCommand(c)) {
    return false;
  }
  return (
    /\b(http\.server|uvicorn|gunicorn|vite|next\s+dev|flask\s+run|manage\.py\s+runserver|nodemon|live-server|streamlit\s+run|gradio|hugo\s+server|jekyll\s+serve|ngrok|cloudflared|tail\s+-f|watch\s+)\b/.test(
      c
    ) ||
    /\b(?:python3?|py)\b[^\n]*\b(?:app|server|wsgi|asgi)\.py\b/.test(c) ||
    /\b(npm|yarn|pnpm)\s+(run\s+)?(dev|start|preview|serve)\b/.test(c) ||
    /&\s*$/.test(c)
  );
}

export function extractLocalhostUrls(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const addUrl = (raw: string) => {
    const cleaned = raw.replace(/[),.;'`"]+$/, '');
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      found.push(cleaned);
    }
  };

  const explicitMatches = text.matchAll(
    /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s<>"'`)]*)?/gi
  );
  for (const m of explicitMatches) {
    const normalized = m[0].replace('0.0.0.0', 'localhost').replace('[::1]', 'localhost');
    addUrl(normalized);
  }

  // Infer URLs from common local dev server commands
  const httpServerMatch = text.match(/\bpython3?\s+-m\s+http\.server(?:\s+(\d{2,5}))?/i);
  if (httpServerMatch) {
    const port = httpServerMatch[1] || '8000';
    addUrl(`http://localhost:${port}`);
  }
  const uvicornMatch = text.match(/\buvicorn\b[^\n]*(?:--port|-p)\s+(\d{2,5})/i);
  if (uvicornMatch) {
    addUrl(`http://127.0.0.1:${uvicornMatch[1]}`);
  } else if (/\buvicorn\b/i.test(text) && !seen.size) {
    addUrl('http://127.0.0.1:8000');
  }
  if (/\bvite\b|\bnpm\s+run\s+dev\b/i.test(text)) {
    const portM = text.match(/--port\s+(\d{2,5})/i);
    addUrl(`http://localhost:${portM ? portM[1] : '5173'}`);
  }
  if (/\bflask\s+run\b/i.test(text)) {
    const portM = text.match(/(?:--port|-p)\s+(\d{2,5})/i);
    addUrl(`http://127.0.0.1:${portM ? portM[1] : '5000'}`);
  }

  return found;
}

function ensureShellIntegrationListener(): void {
  if (shellListenerRegistered) {
    return;
  }
  shellListenerRegistered = true;

  vscode.window.onDidCloseTerminal((closedTerminal) => {
    busyTerminals.delete(closedTerminal);
    if (currentTerminal === closedTerminal) {
      currentTerminal = null;
      currentTerminalCwd = '';
    }
    const meta = activeTerminalRuns.get(closedTerminal);
    if (!meta) {
      return;
    }
    activeTerminalRuns.delete(closedTerminal);
    if (!meta.isServer && meta.onComplete) {
      const result: TerminalExecutionResult = {
        cmdId: meta.cmdId,
        command: meta.command,
        cwd: meta.cwd,
        stdout: '',
        stderr: '',
        exitCode: 0,
        combinedOutput: '(terminal closed)',
        urls: extractLocalhostUrls(meta.command),
        timestamp: Date.now(),
      };
      meta.onComplete(result);
    }
  });

  const onDidStart = (vscode.window as any).onDidStartTerminalShellExecution;
  if (typeof onDidStart === 'function') {
    onDidStart((event: any) => {
      if (event?.terminal) {
        busyTerminals.add(event.terminal);
      }
      if (event?.execution && typeof event.execution.read === 'function') {
        const execObj = event.execution;
        const termRef = event.terminal;
        const streamPromise = (async () => {
          let buf = '';
          try {
            for await (const chunk of execObj.read()) {
              buf += String(chunk);
              if (buf.length > 24000) {
                buf = buf.slice(-12000);
              }
              const runMeta = termRef ? activeTerminalRuns.get(termRef) : undefined;
              if (runMeta && !runMeta.backgroundNotified) {
                const cleanChunk = buf
                  .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
                  .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
                if (
                  /(?:running on https?:\/\/|uvicorn running on|serving flask app|press ctrl\+c to quit|listening on |local:\s*https?:\/\/)/i.test(
                    cleanChunk
                  )
                ) {
                  runMeta.backgroundNotified = true;
                  runMeta.onBackground?.({
                    cmdId: runMeta.cmdId,
                    command: runMeta.command,
                    urls: extractLocalhostUrls(`${runMeta.command}\n${cleanChunk}`),
                  });
                }
              }
            }
          } catch {
            // ignore stream read errors
          }
          return buf;
        })();
        executionStreams.set(execObj, streamPromise);
      }
    });
  }

  const onDidEnd = (vscode.window as any).onDidEndTerminalShellExecution;
  if (typeof onDidEnd !== 'function') {
    return;
  }
  onDidEnd(async (event: any) => {
    if (event?.terminal) {
      busyTerminals.delete(event.terminal);
    }
    const meta = activeTerminalRuns.get(event.terminal);
    if (!meta) {
      return;
    }
    if (meta.execution && event.execution && event.execution !== meta.execution) {
      return;
    }
    if (!meta.execution && !String(event.execution?.commandLine?.value || '').trim() && Date.now() - meta.startedAt < 500) {
      return;
    }
    activeTerminalRuns.delete(event.terminal);
    const exitCode = typeof event.exitCode === 'number' ? event.exitCode : 0;
    let output = '';
    try {
      const execObj = event.execution || meta.execution;
      const buffered = execObj ? executionStreams.get(execObj) : undefined;
      if (buffered) {
        executionStreams.delete(execObj);
        output = await Promise.race([
          buffered,
          new Promise<string>((resolve) => setTimeout(() => resolve(''), 400)),
        ]);
      }
      if (!output && execObj && typeof execObj.read === 'function') {
        for await (const chunk of execObj.read()) {
          output += String(chunk);
          if (output.length > 24000) {
            output = output.slice(-12000);
          }
        }
      }
    } catch {
      // ignore shell read failures
    }
    const cleanOut = output
      .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
      .trim()
      .slice(-12000);
    const cmdText = meta.command || String(event.execution?.commandLine?.value || '');
    const urls = extractLocalhostUrls(`${cmdText}\n${cleanOut}`);
    const result: TerminalExecutionResult = {
      cmdId: meta.cmdId,
      command: cmdText,
      cwd: meta.cwd,
      stdout: exitCode === 0 ? cleanOut : '',
      stderr: exitCode !== 0 ? cleanOut : '',
      exitCode,
      combinedOutput: cleanOut || `(exited with code ${exitCode})`,
      urls,
      timestamp: Date.now(),
    };
    lastTerminalExecution = result;
    meta.onComplete?.(result);
  });
}

function getOrCreateAvailableTerminal(label: string, cwd: string): vscode.Terminal {
  ensureShellIntegrationListener();
  const targetCwd = cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
  if (
    currentTerminal &&
    vscode.window.terminals.includes(currentTerminal) &&
    currentTerminalCwd === targetCwd &&
    !activeTerminalRuns.has(currentTerminal) &&
    !busyTerminals.has(currentTerminal)
  ) {
    return currentTerminal;
  }
  terminalCounter += 1;
  const baseName = label.trim() || 'PrismIDE';
  const name = terminalCounter === 1 ? baseName : `${baseName} #${terminalCounter}`;
  currentTerminal = vscode.window.createTerminal({
    name,
    cwd: targetCwd || undefined,
  });
  currentTerminalCwd = targetCwd;
  return currentTerminal;
}

export function getLastTerminalExecution(): TerminalExecutionResult | null {
  return lastTerminalExecution;
}

export function stageTerminalCommand(
  command: string,
  label = 'PrismIDE'
): PendingTerminalCommand | null {
  const cleaned = command.trim();
  if (!cleaned) {
    return null;
  }
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
  const id = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const entry: PendingTerminalCommand = {
    id,
    label,
    command: cleaned,
    cwd,
    status: 'pending',
    urls: extractLocalhostUrls(cleaned),
    isServer: isBackgroundServerCommand(cleaned),
  };
  pendingTerminalCommands.set(id, entry);
  return entry;
}

export function acceptTerminalCommand(
  cmdId: string,
  onComplete?: (result: TerminalExecutionResult) => void,
  onBackground?: (info: { cmdId: string; command: string; urls: string[] }) => void
): PendingTerminalCommand | null {
  const entry = pendingTerminalCommands.get(cmdId);
  if (!entry || entry.status !== 'pending') {
    return null;
  }
  entry.status = 'accepted';
  const isServer = Boolean(entry.isServer);
  const terminal = getOrCreateAvailableTerminal(entry.label, entry.cwd);
  const runMeta: {
    cmdId: string;
    command: string;
    cwd: string;
    isServer: boolean;
    startedAt: number;
    execution?: any;
    backgroundNotified?: boolean;
    onComplete?: (result: TerminalExecutionResult) => void;
    onBackground?: (info: { cmdId: string; command: string; urls: string[] }) => void;
  } = {
    cmdId: entry.id,
    command: entry.command,
    cwd: entry.cwd,
    isServer,
    startedAt: Date.now(),
    backgroundNotified: isServer,
    onComplete,
    onBackground,
  };
  activeTerminalRuns.set(terminal, runMeta);
  terminal.show(true);

  const shellInt = (terminal as any).shellIntegration;
  if (shellInt && typeof shellInt.executeCommand === 'function') {
    runMeta.execution = shellInt.executeCommand(entry.command);
  } else {
    let dispatched = false;
    const onChangeShell = (vscode.window as any).onDidChangeTerminalShellIntegration;
    let disp: vscode.Disposable | undefined;
    if (typeof onChangeShell === 'function') {
      disp = onChangeShell((ev: any) => {
        if (!dispatched && ev?.terminal === terminal && ev?.shellIntegration?.executeCommand) {
          dispatched = true;
          disp?.dispose();
          runMeta.startedAt = Date.now();
          runMeta.execution = ev.shellIntegration.executeCommand(entry.command);
        }
      });
    }
    setTimeout(() => {
      if (!dispatched) {
        dispatched = true;
        disp?.dispose();
        runMeta.startedAt = Date.now();
        terminal.sendText(entry.command, true);
      }
    }, 1200);
  }

  // Unlock chat automatically for long-running/infinite commands, but keep locked while installing packages
  const isInstallCmd = isPackageInstallCommand(entry.command);
  if (!isServer) {
    setTimeout(() => {
      const stillPending = activeTerminalRuns.get(terminal);
      if (!stillPending || stillPending !== runMeta) {
        return;
      }
      const hasShellInt = Boolean((terminal as any).shellIntegration);
      if (!hasShellInt) {
        activeTerminalRuns.delete(terminal);
        stillPending.onComplete?.({
          cmdId: entry.id,
          command: entry.command,
          cwd: entry.cwd,
          stdout: '',
          stderr: '',
          exitCode: 0,
          combinedOutput: '(running in terminal; shell integration not attached)',
          urls: entry.urls || [],
          timestamp: Date.now(),
        });
      } else if (!isInstallCmd && !stillPending.backgroundNotified) {
        stillPending.backgroundNotified = true;
        stillPending.onBackground?.({
          cmdId: entry.id,
          command: entry.command,
          urls: entry.urls || [],
        });
      }
    }, 5500);
  }
  return entry;
}

export function forceUnlockTerminalRun(cmdId?: string): void {
  for (const [term, meta] of activeTerminalRuns.entries()) {
    if (!cmdId || meta.cmdId === cmdId) {
      activeTerminalRuns.delete(term);
      busyTerminals.add(term);
    }
  }
}

export interface ParsedGitTarget {
  repoUrl: string;
  repoName: string;
  matchedUrl: string;
  branch?: string;
  subPath?: string;
  targetFolderName: string;
}

export function parseGitRepoUrl(text: string): ParsedGitTarget | null {
  const sshMatch = text.match(/\bgit@[^\s:]+:[^\s]+\.git\b/i);
  if (sshMatch?.[0]) {
    const repoUrl = sshMatch[0].replace(/[),.;'"]+$/, '');
    const tail = repoUrl.split(/[/:]/).pop() || 'cloned-repo';
    const repoName = tail.replace(/\.git$/i, '').replace(/[^A-Za-z0-9_.-]/g, '_') || 'cloned-repo';
    return {
      repoUrl,
      repoName,
      matchedUrl: repoUrl,
      targetFolderName: repoName,
    };
  }

  const hostTreeMatch = text.match(
    /\b(https?:\/\/(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\.git)?(?:\/(?:-\/tree|tree|src\/branch|src)\/([^\s<>"')]+))?/i
  );
  const genericMatch = !hostTreeMatch
    ? text.match(/\bhttps?:\/\/[^\s<>"']+\.git\b/i)
    : null;

  const matchedUrl = (hostTreeMatch?.[0] || genericMatch?.[0] || '').replace(/[),.;'"]+$/, '');
  if (!matchedUrl) {
    return null;
  }

  const repoUrl = (hostTreeMatch?.[1] || matchedUrl).replace(/[),.;'"]+$/, '');
  const tail = repoUrl.split(/[/:]/).pop() || 'cloned-repo';
  const repoName = tail.replace(/\.git$/i, '').replace(/[^A-Za-z0-9_.-]/g, '_') || 'cloned-repo';

  let branch: string | undefined;
  let subPath: string | undefined;
  if (hostTreeMatch?.[2]) {
    const cleanedTree = hostTreeMatch[2].replace(/[),.;'"]+$/, '').replace(/\/+$/, '');
    const slashIdx = cleanedTree.indexOf('/');
    if (slashIdx === -1) {
      branch = cleanedTree || undefined;
    } else {
      branch = cleanedTree.slice(0, slashIdx) || undefined;
      subPath = cleanedTree.slice(slashIdx + 1).replace(/^\/+|\/+$/g, '') || undefined;
    }
  }

  const folderTail = subPath ? subPath.split('/').pop() || repoName : repoName;
  const targetFolderName = folderTail.replace(/[^A-Za-z0-9_.-]/g, '_') || repoName;

  return {
    repoUrl,
    repoName,
    matchedUrl,
    branch,
    subPath,
    targetFolderName,
  };
}

async function pickUniqueCloneDir(parentDir: string, repoName: string): Promise<string> {
  for (let i = 0; i < 50; i += 1) {
    const candidateName = i === 0 ? repoName : `${repoName}_${i}`;
    const candPath = path.join(parentDir, candidateName);
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(candPath));
    } catch {
      return candPath;
    }
  }
  return path.join(parentDir, `${repoName}_${Date.now()}`);
}

export async function stageGitCloneCommand(rawInput: string): Promise<PendingTerminalCommand | null> {
  const parsed = parseGitRepoUrl(rawInput);
  if (!parsed) {
    vscode.window.showWarningMessage(
      'PrismIDE: Paste a valid Git repository URL (e.g. https://github.com/user/repo).'
    );
    return null;
  }

  let parentDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!parentDir) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Clone Repository Into Folder',
    });
    parentDir = picked?.[0]?.fsPath;
  }
  if (!parentDir) {
    return null;
  }

  const targetDir = await pickUniqueCloneDir(parentDir, parsed.targetFolderName);
  const safeUrl = parsed.repoUrl.replace(/"/g, '\\"');
  const safeDir = targetDir.replace(/"/g, '\\"');
  const safeBranch = parsed.branch ? parsed.branch.replace(/"/g, '\\"') : '';
  const safeSubPath = parsed.subPath ? parsed.subPath.replace(/"/g, '\\"') : '';

  let cmd: string;
  if (parsed.subPath && parsed.branch) {
    const safeTmpDir = `${targetDir}.tmp_clone_${Date.now()}`.replace(/"/g, '\\"');
    if (process.platform === 'win32') {
      const pyScript = [
        'import os,glob,shutil,subprocess,sys',
        `tmp,dst,sub=r"${safeTmpDir}",r"${safeDir}",r"${safeSubPath}"`,
        `src=os.path.join(tmp,sub)`,
        `shutil.copytree(src,dst,dirs_exist_ok=True)`,
        `shutil.rmtree(tmp,ignore_errors=True)`,
        `os.chdir(dst)`,
        `reqs=[p for p in ['requirements.txt']+glob.glob('*/requirements.txt') if os.path.isfile(p)]`,
        `reqs and (subprocess.check_call([sys.executable,'-m','venv','venv']), subprocess.check_call([r'venv\\Scripts\\pip','install','-r',reqs[0]]))`,
      ].join('; ');
      cmd = `(git clone --depth 1 --filter=blob:none --sparse --branch "${safeBranch}" "${safeUrl}" "${safeTmpDir}" && git -C "${safeTmpDir}" sparse-checkout set "${safeSubPath}" || (if exist "${safeTmpDir}" rmdir /s /q "${safeTmpDir}" & git clone --depth 1 --branch "${safeBranch}" "${safeUrl}" "${safeTmpDir}")) && python -c "${pyScript}"`;
    } else {
      cmd = `TMP_CLONE="${safeTmpDir}" && (git clone --depth 1 --filter=blob:none --sparse --branch "${safeBranch}" "${safeUrl}" "$TMP_CLONE" && git -C "$TMP_CLONE" sparse-checkout set "${safeSubPath}" || (rm -rf "$TMP_CLONE" && git clone --depth 1 --branch "${safeBranch}" "${safeUrl}" "$TMP_CLONE")) && (mkdir -p "${safeDir}" && cp -R "$TMP_CLONE/${safeSubPath}/." "${safeDir}/"; STATUS=$?; rm -rf "$TMP_CLONE"; exit $STATUS) && cd "${safeDir}" && REQ_FILE=$(if [ -f requirements.txt ]; then echo requirements.txt; else find . -maxdepth 2 -name requirements.txt -print -quit; fi) && if [ -n "$REQ_FILE" ]; then if command -v python3 >/dev/null 2>&1; then python3 -m venv venv && ./venv/bin/pip install -r "$REQ_FILE"; elif command -v python >/dev/null 2>&1; then python -m venv venv && ./venv/bin/pip install -r "$REQ_FILE"; else echo "Python not found; skipped venv setup"; fi; else echo "No requirements.txt found; folder pull complete"; fi`;
    }
  } else {
    const branchFlag = safeBranch ? `--branch "${safeBranch}" ` : '';
    cmd =
      process.platform === 'win32'
        ? `git clone --recurse-submodules ${branchFlag}"${safeUrl}" "${safeDir}" && cd /d "${safeDir}" && python -c "import os,glob,subprocess,sys; reqs=[p for p in ['requirements.txt']+glob.glob('*/requirements.txt') if os.path.isfile(p)]; reqs and (subprocess.check_call([sys.executable,'-m','venv','venv']), subprocess.check_call([r'venv\\Scripts\\pip','install','-r',reqs[0]]))"`
        : `git clone --recurse-submodules ${branchFlag}"${safeUrl}" "${safeDir}" && cd "${safeDir}" && REQ_FILE=$(if [ -f requirements.txt ]; then echo requirements.txt; else find . -maxdepth 2 -name requirements.txt -print -quit; fi) && if [ -n "$REQ_FILE" ]; then if command -v python3 >/dev/null 2>&1; then python3 -m venv venv && ./venv/bin/pip install -r "$REQ_FILE"; elif command -v python >/dev/null 2>&1; then python -m venv venv && ./venv/bin/pip install -r "$REQ_FILE"; else echo "Python not found; skipped venv setup"; fi; else echo "No requirements.txt found; clone complete"; fi`;
  }

  const label = parsed.subPath
    ? `Pull Folder: ${parsed.targetFolderName}`
    : `Git Clone: ${parsed.repoName}`;
  const entry = stageTerminalCommand(cmd, label);
  if (entry) {
    entry.cloneTargetDir = targetDir;
  }
  return entry;
}

export function declineTerminalCommand(cmdId: string): PendingTerminalCommand | null {
  const entry = pendingTerminalCommands.get(cmdId);
  if (!entry || entry.status !== 'pending') {
    return null;
  }
  entry.status = 'declined';
  return entry;
}

export interface StagedScaffold {
  id: string;
  manifest: ScaffoldManifest;
  rootUri: vscode.Uri;
  writtenFiles: string[];
  previousContents: Map<string, Uint8Array | null>;
  status: 'pending' | 'accepted' | 'declined';
}

const stagedScaffolds = new Map<string, StagedScaffold>();

export async function stageScaffoldFiles(
  manifest: ScaffoldManifest,
  outputChannel?: vscode.OutputChannel
): Promise<StagedScaffold | null> {
  const rootFolder = vscode.workspace.workspaceFolders?.[0];
  if (!rootFolder) {
    vscode.window.showErrorMessage('PrismIDE: Open a target folder in VS Code before scaffolding a project.');
    return null;
  }
  if (!manifest.files.length) {
    return null;
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const writtenFiles: string[] = [];
  const previousContents = new Map<string, Uint8Array | null>();

  for (const file of manifest.files) {
    const fallbackRel = path.normalize(file.path).replace(/^(\.\.(\/|\\|$))+/, '');
    const resolved = await resolveWorkspaceFileUri(file.path);
    const targetUri = resolved ? resolved.uri : vscode.Uri.joinPath(rootFolder.uri, fallbackRel);
    const relKey = vscode.workspace.asRelativePath(targetUri, false).replace(/\\/g, '/') || fallbackRel;

    let prev: Uint8Array | null = null;
    try {
      prev = await vscode.workspace.fs.readFile(targetUri);
    } catch {
      prev = null;
    }
    previousContents.set(relKey, prev);

    let finalContent = file.content;
    if (prev !== null && /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m.test(file.content)) {
      const patched = applyUnifiedDiff(decoder.decode(prev), file.content);
      if (patched !== null) {
        finalContent = patched;
      }
    }

    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(targetUri, '..'));
    await vscode.workspace.fs.writeFile(targetUri, encoder.encode(finalContent));
    writtenFiles.push(relKey);
  }

  const openCount = Math.min(3, writtenFiles.length);
  for (let i = openCount - 1; i >= 0; i -= 1) {
    const fileUri = vscode.Uri.joinPath(rootFolder.uri, writtenFiles[i]);
    const doc = await vscode.workspace.openTextDocument(fileUri);
    await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: i > 0 });
  }

  const setupCmds = (manifest.setup_commands || []).filter((c) => c.trim().length > 0);
  const runCmd = (manifest.run_command || '').trim();

  if (outputChannel) {
    outputChannel.appendLine('============================================================');
    outputChannel.appendLine(`[PrismIDE | SCAFFOLD STAGED] Project: ${manifest.project_name}`);
    outputChannel.appendLine(`Workspace Root: ${rootFolder.uri.fsPath}`);
    outputChannel.appendLine(`Files written (${writtenFiles.length}):`);
    for (const relPath of writtenFiles) {
      outputChannel.appendLine(`  - ${relPath}`);
    }
    if (setupCmds.length > 0) {
      outputChannel.appendLine('  Setup: ' + setupCmds.join(' && '));
    }
    if (runCmd) {
      outputChannel.appendLine('  Run: ' + runCmd);
    }
    outputChannel.appendLine('============================================================');
  }

  const id = `scaf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const staged: StagedScaffold = {
    id,
    manifest,
    rootUri: rootFolder.uri,
    writtenFiles,
    previousContents,
    status: 'pending',
  };
  stagedScaffolds.set(id, staged);
  return staged;
}

export async function acceptStagedScaffold(scaffoldId: string): Promise<number> {
  const staged = stagedScaffolds.get(scaffoldId);
  if (!staged || staged.status !== 'pending') {
    return 0;
  }
  staged.status = 'accepted';
  staged.previousContents.clear();
  vscode.window.showInformationMessage(
    `PrismIDE: Accepted "${staged.manifest.project_name}" (${staged.writtenFiles.length} files).`
  );
  return staged.writtenFiles.length;
}

export async function declineStagedScaffold(scaffoldId: string): Promise<void> {
  const staged = stagedScaffolds.get(scaffoldId);
  if (!staged || staged.status !== 'pending') {
    return;
  }
  staged.status = 'declined';

  for (const relPath of staged.writtenFiles) {
    const targetUri = vscode.Uri.joinPath(staged.rootUri, relPath);
    const prev = staged.previousContents.get(relPath);
    if (prev === null || prev === undefined) {
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          if (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === targetUri.toString()) {
            await vscode.window.tabGroups.close(tab, true);
          }
        }
      }
      try {
        await vscode.workspace.fs.delete(targetUri, { useTrash: false });
      } catch {
        // ignore
      }
    } else {
      await vscode.workspace.fs.writeFile(targetUri, prev);
    }
  }
  staged.previousContents.clear();
  vscode.window.showInformationMessage(
    `PrismIDE: Declined "${staged.manifest.project_name}" and reverted files.`
  );
}
