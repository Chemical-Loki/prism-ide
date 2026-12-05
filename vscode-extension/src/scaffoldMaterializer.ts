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

export async function materializeScaffold(
  manifest: ScaffoldManifest,
  outputChannel?: vscode.OutputChannel
): Promise<number> {
  const rootFolder = vscode.workspace.workspaceFolders?.[0];
  if (!rootFolder) {
    vscode.window.showErrorMessage('PrismIDE: Open a target folder in VS Code before scaffolding a project.');
    return 0;
  }

  if (!manifest.files.length) {
    vscode.window.showWarningMessage('PrismIDE: Scaffold manifest contained no files to write.');
    return 0;
  }

  const previewList = manifest.files.map((f) => f.path).slice(0, 6).join(', ');
  const extraCount = manifest.files.length > 6 ? ` (+${manifest.files.length - 6} more)` : '';
  const approval = await vscode.window.showInformationMessage(
    `PrismIDE: Create ${manifest.files.length} files for "${manifest.project_name}" in "${rootFolder.name}"? (${previewList}${extraCount})`,
    { modal: true },
    'Approve & Write Files'
  );
  if (approval !== 'Approve & Write Files') {
    vscode.window.showInformationMessage('PrismIDE: Scaffold cancelled. No files were written.');
    return 0;
  }

  const encoder = new TextEncoder();
  const createdFiles: string[] = [];

  for (const file of manifest.files) {
    const normalizedRel = path.normalize(file.path).replace(/^(\.\.(\/|\\|$))+/, '');
    const targetUri = vscode.Uri.joinPath(rootFolder.uri, normalizedRel);
    const parentDirUri = vscode.Uri.joinPath(targetUri, '..');

    await vscode.workspace.fs.createDirectory(parentDirUri);
    await vscode.workspace.fs.writeFile(targetUri, encoder.encode(file.content));
    createdFiles.push(normalizedRel);
  }

  if (createdFiles.length > 0) {
    const firstUri = vscode.Uri.joinPath(rootFolder.uri, createdFiles[0]);
    const doc = await vscode.workspace.openTextDocument(firstUri);
    await vscode.window.showTextDocument(doc);
  }

  const setupCmds = (manifest.setup_commands || []).filter((c) => c.trim().length > 0);
  const runCmd = (manifest.run_command || '').trim();

  if (outputChannel) {
    outputChannel.appendLine('============================================================');
    outputChannel.appendLine(`[PrismIDE | SCAFFOLD COMPLETE] Project: ${manifest.project_name}`);
    outputChannel.appendLine(`Workspace Root: ${rootFolder.uri.fsPath}`);
    outputChannel.appendLine(`Created Files (${createdFiles.length}):`);
    for (const relPath of createdFiles) {
      outputChannel.appendLine(`  - ${relPath}`);
    }
    outputChannel.appendLine('');
    outputChannel.appendLine('Terminal Setup & Run Instructions:');
    if (setupCmds.length > 0) {
      outputChannel.appendLine('  Setup:');
      for (const cmd of setupCmds) {
        outputChannel.appendLine(`    ${cmd}`);
      }
    } else {
      outputChannel.appendLine('  Setup: (no extra setup commands required)');
    }
    if (runCmd) {
      outputChannel.appendLine('  Run / Entrypoint:');
      outputChannel.appendLine(`    ${runCmd}`);
    }
    outputChannel.appendLine('============================================================');
    outputChannel.show(true);
  }

  if (setupCmds.length > 0) {
    const cmd = setupCmds.join(' && ');
    const choice = await vscode.window.showInformationMessage(
      `PrismIDE scaffolded "${manifest.project_name}" (${createdFiles.length} files). Run setup (${cmd})?`,
      'Run Setup',
      'Skip'
    );
    if (choice === 'Run Setup') {
      const terminal = vscode.window.createTerminal(`PrismIDE: ${manifest.project_name}`);
      terminal.show();
      terminal.sendText(cmd);
    }
  } else if (runCmd) {
    const choice = await vscode.window.showInformationMessage(
      `PrismIDE scaffolded "${manifest.project_name}" (${createdFiles.length} files). Run "${runCmd}"?`,
      'Run App',
      'Dismiss'
    );
    if (choice === 'Run App') {
      const terminal = vscode.window.createTerminal(`PrismIDE: ${manifest.project_name}`);
      terminal.show();
      terminal.sendText(runCmd);
    }
  } else {
    vscode.window.showInformationMessage(
      `PrismIDE scaffolded "${manifest.project_name}" (${createdFiles.length} files created).`
    );
  }

  return createdFiles.length;
}
