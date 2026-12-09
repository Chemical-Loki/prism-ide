import * as vscode from 'vscode';
import * as path from 'path';
import { spawn } from 'child_process';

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
}

export interface TerminalExecutionResult {
  cmdId: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  combinedOutput: string;
  timestamp: number;
}

const pendingTerminalCommands = new Map<string, PendingTerminalCommand>();
let lastTerminalExecution: TerminalExecutionResult | null = null;

class PrismTerminalPty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  public readonly onDidWrite = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  public readonly onDidClose = this.closeEmitter.event;
  private isOpen = false;
  private buffered: string[] = [];

  public open(): void {
    this.isOpen = true;
    for (const chunk of this.buffered) {
      this.writeEmitter.fire(chunk);
    }
    this.buffered = [];
    this.writeLine('\x1b[36m[PrismIDE Terminal Ready]\x1b[0m');
  }

  public close(): void {
    this.isOpen = false;
    activePrismPty = null;
    activePrismTerminal = null;
  }

  public handleInput(_data: string): void {
    // Output-streaming terminal for PrismIDE-approved commands
  }

  public writeRaw(text: string): void {
    const normalized = text.replace(/\r?\n/g, '\r\n');
    if (!this.isOpen) {
      this.buffered.push(normalized);
      return;
    }
    this.writeEmitter.fire(normalized);
  }

  public writeLine(line: string): void {
    this.writeRaw(`${line}\n`);
  }
}

let activePrismPty: PrismTerminalPty | null = null;
let activePrismTerminal: vscode.Terminal | null = null;

function getOrCreatePrismPty(label: string): { terminal: vscode.Terminal; pty: PrismTerminalPty } {
  if (activePrismTerminal && activePrismPty && vscode.window.terminals.includes(activePrismTerminal)) {
    return { terminal: activePrismTerminal, pty: activePrismPty };
  }
  const pty = new PrismTerminalPty();
  const terminal = vscode.window.createTerminal({
    name: label.trim() || 'PrismIDE Terminal',
    pty,
  });
  activePrismPty = pty;
  activePrismTerminal = terminal;
  return { terminal, pty };
}

export function getLastTerminalExecution(): TerminalExecutionResult | null {
  return lastTerminalExecution;
}

function executeInCapturedTerminal(
  entry: PendingTerminalCommand,
  onComplete: (result: TerminalExecutionResult) => void
): void {
  const { terminal, pty } = getOrCreatePrismPty(entry.label);
  terminal.show(true);
  pty.writeLine(`\n\x1b[33m$ ${entry.command}\x1b[0m`);

  const child = spawn(entry.command, {
    cwd: entry.cwd,
    shell: true,
    env: process.env,
  });

  let stdout = '';
  let stderr = '';
  const maxCapture = 12000;

  const timer = setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    pty.writeLine('\x1b[31m[PrismIDE] Command timed out after 30s and was terminated.\x1b[0m');
  }, 30_000);

  child.stdout?.on('data', (chunk: Buffer) => {
    const s = chunk.toString('utf8');
    if (stdout.length < maxCapture) stdout += s;
    pty.writeRaw(s);
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    const s = chunk.toString('utf8');
    if (stderr.length < maxCapture) stderr += s;
    pty.writeRaw(`\x1b[31m${s}\x1b[0m`);
  });

  const finalize = (code: number) => {
    clearTimeout(timer);
    const combined = [
      stdout.trim() ? `STDOUT:\n${stdout.trim()}` : '',
      stderr.trim() ? `STDERR:\n${stderr.trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(-8000);

    const statusLine =
      code === 0
        ? `\x1b[32m[Exited with code ${code}]\x1b[0m`
        : `\x1b[31m[Exited with code ${code}]\x1b[0m`;
    pty.writeLine(statusLine);

    const result: TerminalExecutionResult = {
      cmdId: entry.id,
      command: entry.command,
      cwd: entry.cwd,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      exitCode: code,
      combinedOutput: combined || `(no output, exit code ${code})`,
      timestamp: Date.now(),
    };
    lastTerminalExecution = result;
    onComplete(result);
  };

  child.on('error', (err) => {
    stderr += `\n${err.message}`;
    pty.writeLine(`\x1b[31m${err.message}\x1b[0m`);
    finalize(1);
  });

  child.on('close', (code) => {
    finalize(typeof code === 'number' ? code : 1);
  });
}

export function stageTerminalCommand(
  command: string,
  label = 'PrismIDE Terminal'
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
  };
  pendingTerminalCommands.set(id, entry);
  return entry;
}

export function acceptTerminalCommand(
  cmdId: string,
  onComplete?: (result: TerminalExecutionResult) => void
): PendingTerminalCommand | null {
  const entry = pendingTerminalCommands.get(cmdId);
  if (!entry || entry.status !== 'pending') {
    return null;
  }
  entry.status = 'accepted';
  executeInCapturedTerminal(entry, (res) => {
    onComplete?.(res);
  });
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
  const writtenFiles: string[] = [];
  const previousContents = new Map<string, Uint8Array | null>();

  for (const file of manifest.files) {
    const normalizedRel = path.normalize(file.path).replace(/^(\.\.(\/|\\|$))+/, '');
    const targetUri = vscode.Uri.joinPath(rootFolder.uri, normalizedRel);

    let prev: Uint8Array | null = null;
    try {
      prev = await vscode.workspace.fs.readFile(targetUri);
    } catch {
      prev = null;
    }
    previousContents.set(normalizedRel, prev);

    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(targetUri, '..'));
    await vscode.workspace.fs.writeFile(targetUri, encoder.encode(file.content));
    writtenFiles.push(normalizedRel);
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
