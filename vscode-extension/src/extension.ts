import * as vscode from 'vscode';
import { PrismStatusBar } from './statusBar';
import { fetchCacheStats, getBackendUrl } from './prismClient';
import { prismDiffProvider, PRISM_DIFF_SCHEME } from './diffReviewer';
import { PrismSidebarProvider } from './sidebarProvider';

async function syncStatusBarFromBackend(backendUrl: string, statusBar: PrismStatusBar): Promise<void> {
  const stats = await fetchCacheStats(backendUrl);
  if (!stats) {
    return;
  }
  const totalSaved = Number(stats.total_tokens_saved ?? stats.total_tokens_avoided ?? 0);
  const totalHits = Number(stats.total_hits ?? 0);
  statusBar.syncFromStats(totalSaved, totalHits);
}

export function activate(context: vscode.ExtensionContext): void {
  const statusBar = new PrismStatusBar();
  const outputChannel = vscode.window.createOutputChannel('PrismIDE');
  const diffProviderRegistration = vscode.workspace.registerTextDocumentContentProvider(
    PRISM_DIFF_SCHEME,
    prismDiffProvider
  );

  const sidebarProvider = new PrismSidebarProvider(
    context,
    statusBar,
    outputChannel
  );

  const sidebarRegistration = vscode.window.registerWebviewViewProvider(
    PrismSidebarProvider.viewType,
    sidebarProvider,
    { webviewOptions: { retainContextWhenHidden: true } }
  );

  void syncStatusBarFromBackend(getBackendUrl(), statusBar);

  const openSidebarWithMode = async (mode?: string) => {
    await vscode.commands.executeCommand('prismide.chatView.focus');
    sidebarProvider.focusComposer(mode);
  };

  context.subscriptions.push(
    statusBar,
    outputChannel,
    diffProviderRegistration,
    sidebarProvider,
    sidebarRegistration,
    vscode.commands.registerCommand('prismide.ask', () => openSidebarWithMode('auto')),
    vscode.commands.registerCommand('prismide.explainSymbol', () => openSidebarWithMode('explain')),
    vscode.commands.registerCommand('prismide.fixError', () => openSidebarWithMode('fix_error')),
    vscode.commands.registerCommand('prismide.scaffoldProject', () => openSidebarWithMode('scaffold')),
    vscode.commands.registerCommand('prismide.showCacheStats', async () => {
      const stats = await fetchCacheStats(getBackendUrl());
      if (!stats) {
        vscode.window.showWarningMessage('PrismIDE backend is not reachable at ' + getBackendUrl());
        return;
      }
      const totalSaved = Number(stats.total_tokens_saved ?? stats.total_tokens_avoided ?? 0);
      const totalHits = Number(stats.total_hits ?? 0);
      statusBar.syncFromStats(totalSaved, totalHits);
      await vscode.commands.executeCommand('prismide.chatView.focus');
      await sidebarProvider.refreshStatusAndContext();
      vscode.window.showInformationMessage(
        `PrismIDE Saved: ${totalSaved.toLocaleString()} tok | Cache Hits: ${totalHits} | Entries: ${stats.total_entries}`
      );
    })
  );
}

export function deactivate(): void {}
