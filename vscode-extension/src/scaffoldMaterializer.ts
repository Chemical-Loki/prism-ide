import * as vscode from 'vscode';
import * as path from 'path';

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

const pendingTerminalCommands = new Map<string, PendingTerminalCommand>();

function getOrCreatePrismTerminal(label: string, cwd: string): vscode.Terminal {
  const targetName = label.trim() || 'PrismIDE Terminal';
  const existing = vscode.window.terminals.find((t) => t.name === targetName);
  if (existing) {
    return existing;
  }
  return vscode.window.createTerminal({
    name: targetName,
    cwd: cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
  });
}

function executeInTerminal(label: string, command: string, cwd: string): void {
  const cleaned = command.trim();
  if (!cleaned) {
    return;
  }
  const terminal = getOrCreatePrismTerminal(label, cwd);
  terminal.show(true);
  terminal.sendText(cleaned, true);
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

export function acceptTerminalCommand(cmdId: string): PendingTerminalCommand | null {
  const entry = pendingTerminalCommands.get(cmdId);
  if (!entry || entry.status !== 'pending') {
    return null;
  }
  entry.status = 'accepted';
  executeInTerminal(entry.label, entry.command, entry.cwd);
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
