import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  cancelBackendJob,
  clearBackendCache,
  deleteLocalModel,
  detectApiKey,
  executePrismTask,
  fetchBackendHealth,
  fetchCacheStats,
  fetchModelsOverview,
  fetchRecentCache,
  getBackendUrl,
  getModelPullStatus,
  getOllamaModel,
  getOllamaSetupStatus,
  getProviderMode,
  invalidateBackendCacheEntry,
  previewActiveContext,
  ProviderMode,
  setOllamaModel,
  setProviderMode,
  startModelPull,
  startOllamaSetup,
  triggerBridgeNewChat,
  uninstallOllamaRuntime,
} from './prismClient';
import {
  acceptDiffProposal,
  declineDiffProposal,
  openDiffProposal,
  stageDiffProposal,
} from './diffReviewer';
import {
  acceptStagedScaffold,
  acceptTerminalCommand,
  declineStagedScaffold,
  declineTerminalCommand,
  extractLocalhostUrls,
  forceUnlockTerminalRun,
  parseGitRepoUrl,
  PendingTerminalCommand,
  stageGitCloneCommand,
  stageScaffoldFiles,
  stageTerminalCommand,
} from './scaffoldMaterializer';
import { PrismStatusBar } from './statusBar';
import { ActivityFilter, ProjectActivityLogger } from './activityLogger';

const SECRET_API_KEY = 'prismide.apiKey';
const STATE_API_PROVIDER = 'prismide.apiProvider';
const STATE_API_LABEL = 'prismide.apiLabel';
const STATE_LAST_WORKSPACE = 'prismide.lastWorkspacePath';
const STATE_CHAT_HISTORY = 'prismide.chatHistoryByFolder';

interface StoredChatEntry {
  kind: 'user' | 'assistant' | 'error' | 'cancelled';
  mode?: string;
  text?: string;
  result?: Record<string, unknown>;
  error?: string;
}

export class PrismSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'prismide.chatView';

  private view: vscode.WebviewView | undefined;
  private useFullFile = false;
  private selectedQuant = 'q4_K_M';
  private previewTimer: NodeJS.Timeout | undefined;
  private pullTimers = new Set<NodeJS.Timeout>();
  private proposalCacheMeta = new Map<string, { prompt: string; slicedCode: string; taskType: string }>();
  private activeRequests = new Map<string, { controller: AbortController; jobId?: string }>();
  private disposables: vscode.Disposable[] = [];
  private readonly activityLogger: ProjectActivityLogger;

  constructor(
    private readonly extensionContext: vscode.ExtensionContext,
    private readonly statusBar: PrismStatusBar,
    private readonly outputChannel: vscode.OutputChannel
  ) {
    this.activityLogger = new ProjectActivityLogger(this.outputChannel);
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleContextRefresh()),
      vscode.window.onDidChangeTextEditorSelection(() => this.scheduleContextRefresh()),
      vscode.workspace.onDidChangeTextDocument(() => this.scheduleContextRefresh()),
      vscode.languages.onDidChangeDiagnostics(() => this.scheduleContextRefresh()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('prismide')) {
          void this.refreshStatusAndContext();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.handleWorkspaceChange(true);
      })
    );
  }

  private getWorkspaceHistoryKey(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '__no_workspace__';
  }

  private async appendChatHistory(entry: StoredChatEntry): Promise<void> {
    const key = this.getWorkspaceHistoryKey();
    const map = {
      ...(this.extensionContext.globalState.get<Record<string, StoredChatEntry[]>>(STATE_CHAT_HISTORY) || {}),
    };
    const list = [...(map[key] || []), entry].slice(-40);
    map[key] = list;

    const keys = Object.keys(map);
    if (keys.length > 25) {
      for (const oldKey of keys.slice(0, keys.length - 25)) {
        if (oldKey !== key) {
          delete map[oldKey];
        }
      }
    }
    await this.extensionContext.globalState.update(STATE_CHAT_HISTORY, map);
  }

  private async clearCurrentFolderHistory(): Promise<void> {
    const key = this.getWorkspaceHistoryKey();
    const map = {
      ...(this.extensionContext.globalState.get<Record<string, StoredChatEntry[]>>(STATE_CHAT_HISTORY) || {}),
    };
    delete map[key];
    await this.extensionContext.globalState.update(STATE_CHAT_HISTORY, map);
  }

  private pushCurrentFolderHistory(): void {
    const key = this.getWorkspaceHistoryKey();
    const map =
      this.extensionContext.globalState.get<Record<string, StoredChatEntry[]>>(STATE_CHAT_HISTORY) || {};
    this.post({
      type: 'restoreChatHistory',
      entries: map[key] || [],
    });
  }

  private async handleWorkspaceChange(forceReset = false): Promise<void> {
    const currentFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const lastFolder = this.extensionContext.globalState.get<string>(STATE_LAST_WORKSPACE) || '';
    const switched = Boolean(currentFolder && lastFolder && currentFolder !== lastFolder);

    if (currentFolder && currentFolder !== lastFolder) {
      await this.extensionContext.globalState.update(STATE_LAST_WORKSPACE, currentFolder);
    }

    if (forceReset || switched) {
      this.proposalCacheMeta.clear();
      await triggerBridgeNewChat(getBackendUrl());
      if (forceReset) {
        this.pushCurrentFolderHistory();
        await this.refreshStatusAndContext();
      }
    }
  }

  public dispose(): void {
    if (this.previewTimer) {
      clearTimeout(this.previewTimer);
    }
    for (const t of this.pullTimers) {
      clearTimeout(t);
    }
    this.pullTimers.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionContext.extensionUri],
    };

    webviewView.webview.html = this.buildHtml();

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
      }
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.refreshStatusAndContext();
      }
    });

    webviewView.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg);
    });
  }

  public focusComposer(presetMode?: string): void {
    this.view?.show(true);
    this.post({ type: 'focusComposer', mode: presetMode });
  }

  public async refreshStatusAndContext(): Promise<void> {
    if (!this.view) {
      return;
    }
    const backendUrl = getBackendUrl();
    const [health, stats, context, storedKey] = await Promise.all([
      fetchBackendHealth(backendUrl),
      fetchCacheStats(backendUrl),
      previewActiveContext(this.useFullFile),
      this.extensionContext.secrets.get(SECRET_API_KEY),
    ]);

    if (stats) {
      const totalSaved = Number(stats.total_tokens_saved ?? stats.total_tokens_avoided ?? 0);
      const totalHits = Number(stats.total_hits ?? 0);
      this.statusBar.syncFromStats(totalSaved, totalHits);
    }

    this.post({
      type: 'stateUpdate',
      backendOnline: health.online,
      models: health.models,
      providerMode: getProviderMode(),
      ollamaModel: getOllamaModel(),
      hasApiKey: Boolean(storedKey),
      apiProvider: this.extensionContext.globalState.get<string>(STATE_API_PROVIDER) || null,
      apiLabel: this.extensionContext.globalState.get<string>(STATE_API_LABEL) || null,
      stats,
      context,
    });
  }

  private async ensureOllamaReady(): Promise<boolean> {
    const backendUrl = getBackendUrl();
    const overview = await fetchModelsOverview(backendUrl, this.selectedQuant);
    if (!overview) {
      vscode.window.showErrorMessage('PrismIDE backend is offline. Start FastAPI first.');
      return false;
    }
    if (overview.ollama_running) {
      return true;
    }
    if (!overview.ollama_installed) {
      const osLabel = overview.specs?.os === 'Windows' ? 'Windows (OllamaSetup.exe)' : 'macOS (Ollama)';
      const choice = await vscode.window.showInformationMessage(
        `Ollama is not installed on your system. PrismIDE can download and install ${osLabel} automatically and start the local server on port 11434. Proceed?`,
        { modal: true },
        'Install & Start Ollama'
      );
      if (choice !== 'Install & Start Ollama') {
        vscode.window.showInformationMessage('PrismIDE: Ollama installation cancelled.');
        return false;
      }
    }

    const started = await startOllamaSetup(backendUrl);
    this.post({ type: 'setupProgress', job: started });

    return await new Promise<boolean>((resolve) => {
      const poll = () => {
        const t = setTimeout(async () => {
          this.pullTimers.delete(t);
          const status = await getOllamaSetupStatus(backendUrl, started.job_id);
          if (!status) {
            resolve(false);
            return;
          }
          this.post({ type: 'setupProgress', job: status });
          if (status.status === 'running') {
            poll();
          } else if (status.status === 'completed') {
            await this.pushModelsOverview();
            resolve(true);
          } else {
            vscode.window.showErrorMessage(`PrismIDE: Ollama setup failed: ${status.error || 'unknown error'}`);
            resolve(false);
          }
        }, 450);
        this.pullTimers.add(t);
      };
      poll();
    });
  }

  private async pushModelsOverview(): Promise<void> {
    const overview = await fetchModelsOverview(getBackendUrl(), this.selectedQuant);
    this.post({
      type: 'modelsOverview',
      quant: this.selectedQuant,
      ollamaModel: getOllamaModel(),
      overview,
    });
  }

  private scheduleContextRefresh(): void {
    if (!this.view || !this.view.visible) {
      return;
    }
    if (this.previewTimer) {
      clearTimeout(this.previewTimer);
    }
    this.previewTimer = setTimeout(async () => {
      const context = await previewActiveContext(this.useFullFile);
      this.post({ type: 'contextUpdate', context });
    }, 260);
  }

  private post(payload: Record<string, unknown>): void {
    this.view?.webview.postMessage(payload);
  }

  private async handleMessage(msg: any): Promise<void> {
    if (!msg || typeof msg.type !== 'string') {
      return;
    }

    const backendUrl = getBackendUrl();

    switch (msg.type) {
      case 'ready': {
        await this.handleWorkspaceChange(false);
        this.pushCurrentFolderHistory();
        await this.refreshStatusAndContext();
        break;
      }
      case 'clearChatHistory': {
        await this.clearCurrentFolderHistory();
        break;
      }
      case 'toggleFullFile': {
        this.useFullFile = Boolean(msg.value);
        const context = await previewActiveContext(this.useFullFile);
        this.post({ type: 'contextUpdate', context });
        break;
      }
      case 'setProviderMode': {
        const mode = msg.mode as ProviderMode;
        if (mode === 'api_direct') {
          const k = await this.extensionContext.secrets.get(SECRET_API_KEY);
          if (!k) {
            this.post({
              type: 'apiKeyFeedback',
              ok: false,
              message: 'Paste an API key below and click Connect.',
            });
            break;
          }
        }
        if (mode === 'ollama_local') {
          const ready = await this.ensureOllamaReady();
          if (!ready) break;
        }
        await setProviderMode(mode);
        await this.refreshStatusAndContext();
        break;
      }
      case 'setupOllama': {
        await this.ensureOllamaReady();
        break;
      }
      case 'uninstallOllama': {
        const choice = await vscode.window.showWarningMessage(
          'Uninstall Ollama installed by PrismIDE? You can keep downloaded models or delete them too.',
          { modal: true },
          'Uninstall Only',
          'Uninstall + Delete Models'
        );
        if (choice !== 'Uninstall Only' && choice !== 'Uninstall + Delete Models') {
          break;
        }
        try {
          const removeModels = choice === 'Uninstall + Delete Models';
          await uninstallOllamaRuntime(backendUrl, removeModels);
          if (getProviderMode() === 'ollama_local') {
            await setProviderMode('gemini_web');
          }
          vscode.window.showInformationMessage(
            removeModels
              ? 'PrismIDE: Uninstalled Ollama and removed downloaded models.'
              : 'PrismIDE: Uninstalled Ollama (kept ~/.ollama models).'
          );
          await this.refreshStatusAndContext();
          await this.pushModelsOverview();
        } catch (err: any) {
          vscode.window.showErrorMessage(`PrismIDE: Could not uninstall Ollama: ${err?.message || err}`);
        }
        break;
      }
      case 'loadModelsOverview': {
        if (typeof msg.quant === 'string' && msg.quant) {
          this.selectedQuant = msg.quant;
        }
        await this.pushModelsOverview();
        break;
      }
      case 'selectLocalModel': {
        const model = String(msg.model || '').trim();
        if (model) {
          const ready = await this.ensureOllamaReady();
          if (!ready) break;
          await setOllamaModel(model);
          await setProviderMode('ollama_local');
          await this.refreshStatusAndContext();
          await this.pushModelsOverview();
        }
        break;
      }
      case 'pullLocalModel': {
        const model = String(msg.model || '').trim();
        if (!model) break;
        const ready = await this.ensureOllamaReady();
        if (!ready) break;
        try {
          const started = await startModelPull(backendUrl, model);
          this.post({ type: 'pullProgress', job: started });
          const poll = () => {
            const t = setTimeout(async () => {
              this.pullTimers.delete(t);
              const status = await getModelPullStatus(backendUrl, started.job_id);
              if (!status) return;
              this.post({ type: 'pullProgress', job: status });
              if (status.status === 'pulling') {
                poll();
              } else {
                if (status.status === 'completed') {
                  vscode.window.showInformationMessage(`PrismIDE: Installed local model "${model}".`);
                  await this.pushModelsOverview();
                } else if (status.status === 'failed') {
                  vscode.window.showErrorMessage(`PrismIDE: Model install failed: ${status.error || 'check Ollama'}`);
                }
              }
            }, 450);
            this.pullTimers.add(t);
          };
          poll();
        } catch (err: any) {
          vscode.window.showErrorMessage(`PrismIDE: Could not start download: ${err?.message || err}`);
        }
        break;
      }
      case 'deleteLocalModel': {
        const model = String(msg.model || '').trim();
        if (!model) break;
        const confirm = await vscode.window.showWarningMessage(
          `Delete downloaded local model "${model}" from Ollama?`,
          { modal: true },
          'Delete Model'
        );
        if (confirm !== 'Delete Model') break;
        try {
          await deleteLocalModel(backendUrl, model);
          if (getOllamaModel() === model) {
            await setProviderMode('gemini_web');
          }
          vscode.window.showInformationMessage(`PrismIDE: Deleted local model "${model}".`);
          await this.refreshStatusAndContext();
          await this.pushModelsOverview();
        } catch (err: any) {
          vscode.window.showErrorMessage(`PrismIDE: Could not delete model: ${err?.message || err}`);
        }
        break;
      }
      case 'saveApiKey': {
        let rawKey = String(msg.apiKey || '').trim();
        const eqIdx = rawKey.indexOf('=');
        if (eqIdx > 0 && /^[A-Z0-9_]+$/.test(rawKey.slice(0, eqIdx).trim())) {
          rawKey = rawKey.slice(eqIdx + 1).trim();
        }
        rawKey = rawKey.replace(/^['"]|['"]$/g, '').trim();
        const detected = await detectApiKey(backendUrl, rawKey);
        if (!detected?.valid || !detected?.provider) {
          this.post({
            type: 'apiKeyFeedback',
            ok: false,
            message: detected?.label || 'Unrecognized API key format.',
          });
          break;
        }
        await this.extensionContext.secrets.store(SECRET_API_KEY, rawKey);
        await this.extensionContext.globalState.update(STATE_API_PROVIDER, detected.provider);
        await this.extensionContext.globalState.update(STATE_API_LABEL, detected.label);
        await setProviderMode('api_direct');
        this.post({
          type: 'apiKeyFeedback',
          ok: true,
          message: `Connected ${detected.label}`,
        });
        await this.refreshStatusAndContext();
        break;
      }
      case 'removeApiKey': {
        await this.extensionContext.secrets.delete(SECRET_API_KEY);
        await this.extensionContext.globalState.update(STATE_API_PROVIDER, undefined);
        await this.extensionContext.globalState.update(STATE_API_LABEL, undefined);
        if (getProviderMode() === 'api_direct') {
          await setProviderMode('gemini_web');
        }
        this.post({ type: 'apiKeyFeedback', ok: true, message: 'API key removed.' });
        await this.refreshStatusAndContext();
        break;
      }
      case 'loadRecentCache': {
        const entries = await fetchRecentCache(backendUrl, 12);
        this.post({ type: 'recentCache', entries });
        break;
      }
      case 'clearCache': {
        await clearBackendCache(backendUrl, Boolean(msg.includeLedger));
        await this.refreshStatusAndContext();
        const entries = await fetchRecentCache(backendUrl, 12);
        this.post({ type: 'recentCache', entries });
        break;
      }
      case 'copyText': {
        if (typeof msg.text === 'string') {
          await vscode.env.clipboard.writeText(msg.text);
          vscode.window.showInformationMessage('PrismIDE: Copied to clipboard.');
        }
        break;
      }
      case 'openFile': {
        if (typeof msg.filePath === 'string' && msg.filePath.trim()) {
          try {
            const root = vscode.workspace.workspaceFolders?.[0];
            const uri = path.isAbsolute(msg.filePath)
              ? vscode.Uri.file(msg.filePath)
              : root
              ? vscode.Uri.joinPath(root.uri, msg.filePath)
              : vscode.Uri.file(msg.filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            await vscode.window.showTextDocument(doc, { preview: false });
          } catch (err: any) {
            vscode.window.showWarningMessage(`PrismIDE: Could not open ${msg.filePath}: ${err?.message || err}`);
          }
        }
        break;
      }
      case 'previewDiff': {
        if (typeof msg.proposalId === 'string') {
          await openDiffProposal(msg.proposalId);
        }
        break;
      }
      case 'acceptDiff': {
        if (typeof msg.proposalId === 'string') {
          this.proposalCacheMeta.delete(msg.proposalId);
          const ok = await acceptDiffProposal(msg.proposalId);
          this.activityLogger.log({
            stage: 'diff',
            status: ok ? 'accepted' : 'error',
            summary: ok ? `Accepted diff proposal (${msg.proposalId})` : `Failed to accept diff (${msg.proposalId})`,
          });
          this.post({
            type: 'diffResolved',
            proposalId: msg.proposalId,
            status: ok ? 'accepted' : 'pending',
          });
          await this.refreshStatusAndContext();
        }
        break;
      }
      case 'declineDiff': {
        if (typeof msg.proposalId === 'string') {
          await declineDiffProposal(msg.proposalId);
          const meta = this.proposalCacheMeta.get(msg.proposalId);
          this.proposalCacheMeta.delete(msg.proposalId);
          if (meta) {
            await invalidateBackendCacheEntry(backendUrl, meta.prompt, meta.slicedCode, meta.taskType);
          }
          this.activityLogger.log({
            stage: 'diff',
            status: 'declined',
            summary: `Declined diff proposal (${msg.proposalId})`,
          });
          this.post({
            type: 'diffResolved',
            proposalId: msg.proposalId,
            status: 'declined',
          });
          await this.refreshStatusAndContext();
        }
        break;
      }
      case 'approveScaffold': {
        const scaffoldId = String(msg.scaffoldId || '');
        const written = await acceptStagedScaffold(scaffoldId);
        this.activityLogger.log({
          stage: 'scaffold',
          status: written > 0 ? 'accepted' : 'declined',
          summary: `Scaffold ${written > 0 ? 'accepted' : 'empty'} (${written} file(s))`,
          details: { scaffoldId, writtenCount: written },
        });
        this.post({
          type: 'scaffoldResolved',
          scaffoldId,
          status: written > 0 ? 'accepted' : 'declined',
          writtenCount: written,
        });
        await this.refreshStatusAndContext();
        break;
      }
      case 'declineScaffold': {
        const scaffoldId = String(msg.scaffoldId || '');
        await declineStagedScaffold(scaffoldId);
        this.activityLogger.log({
          stage: 'scaffold',
          status: 'declined',
          summary: `Declined scaffold (${scaffoldId})`,
        });
        this.post({
          type: 'scaffoldResolved',
          scaffoldId,
          status: 'declined',
        });
        await this.refreshStatusAndContext();
        break;
      }
      case 'runScaffoldCommand': {
        const projectName = String(msg.projectName || 'PrismIDE');
        const cmd = String(msg.command || '');
        const stagedCmd = stageTerminalCommand(cmd, `PrismIDE: ${projectName}`);
        if (stagedCmd) {
          this.activityLogger.log({
            stage: 'terminal',
            status: 'pending',
            summary: `Staged scaffold command: ${stagedCmd.command}`,
          });
          this.post({ type: 'terminalCommandStaged', proposal: stagedCmd });
        }
        break;
      }
      case 'stageManualTerminalCommand': {
        const cmd = String(msg.command || '');
        const stagedCmd = stageTerminalCommand(cmd, 'PrismIDE');
        if (stagedCmd) {
          this.activityLogger.log({
            stage: 'terminal',
            status: 'pending',
            summary: `Staged manual command: ${stagedCmd.command}`,
          });
          this.post({ type: 'terminalCommandStaged', proposal: stagedCmd });
        }
        break;
      }
      case 'stageGitClone': {
        const repoUrl = String(msg.repoUrl || '');
        const stagedClone = await stageGitCloneCommand(repoUrl);
        if (stagedClone) {
          this.activityLogger.log({
            stage: 'git',
            status: 'pending',
            summary: `Staged Git import into ${stagedClone.cloneTargetDir}`,
            details: { repoUrl, command: stagedClone.command },
          });
          this.post({ type: 'terminalCommandStaged', proposal: stagedClone });
        }
        break;
      }
      case 'openWorkspaceFolder': {
        const folderPath = String(msg.folderPath || '').trim();
        if (folderPath) {
          await vscode.commands.executeCommand(
            'vscode.openFolder',
            vscode.Uri.file(folderPath),
            { forceNewWindow: false }
          );
        }
        break;
      }
      case 'acceptTerminalCommand': {
        const cmdId = String(msg.cmdId || '');
        const meta = this.proposalCacheMeta.get(cmdId);
        this.proposalCacheMeta.delete(cmdId);
        const resolved = acceptTerminalCommand(
          cmdId,
          (termRes) => {
            this.activityLogger.log({
              stage: 'terminal',
              status: termRes.exitCode === 0 ? 'ok' : 'error',
              summary: `Command exited ${termRes.exitCode}: ${termRes.command}`,
              details: {
                exitCode: termRes.exitCode,
                cwd: termRes.cwd,
                output: termRes.combinedOutput.slice(-1500),
                urls: termRes.urls,
              },
            });
            this.post({
              type: 'terminalCommandOutput',
              cmdId,
              command: termRes.command,
              exitCode: termRes.exitCode,
              output: termRes.combinedOutput,
              urls: termRes.urls,
            });
            if (termRes.exitCode !== 0) {
              if (meta) {
                void invalidateBackendCacheEntry(
                  backendUrl,
                  meta.prompt,
                  meta.slicedCode,
                  meta.taskType
                );
              }
              const autoReqId = `autofix-${Date.now()}`;
              this.post({
                type: 'autoFixStarted',
                requestId: autoReqId,
                command: termRes.command,
                exitCode: termRes.exitCode,
              });
              void this.executeFromWebview({
                requestId: autoReqId,
                prompt: 'Fix the failing command or code.',
                taskType: 'fix_error',
                traceback: `Command: ${termRes.command} (exit ${termRes.exitCode})\n${termRes.combinedOutput}`,
                forceRefresh: true,
              });
            }
          },
          (bgInfo) => {
            this.post({
              type: 'terminalCommandBackground',
              cmdId: bgInfo.cmdId,
              command: bgInfo.command,
              urls: bgInfo.urls,
            });
          }
        );
        this.activityLogger.log({
          stage: resolved?.cloneTargetDir ? 'git' : 'terminal',
          status: resolved ? 'accepted' : 'error',
          summary: resolved ? `Accepted command: ${resolved.command}` : `Command not found (${cmdId})`,
        });
        this.post({
          type: 'terminalCommandResolved',
          cmdId,
          status: resolved ? 'accepted' : 'declined',
          command: resolved?.command || '',
          urls: resolved?.urls || [],
          isServer: Boolean(resolved?.isServer),
          cloneTargetDir: resolved?.cloneTargetDir || '',
        });
        break;
      }
      case 'forceUnlockTerminal': {
        const cmdId = String(msg.cmdId || '');
        forceUnlockTerminalRun(cmdId || undefined);
        this.activityLogger.log({
          stage: 'terminal',
          status: 'cancelled',
          summary: `Unlocked chat while terminal command continues (${cmdId || 'active'})`,
        });
        this.post({
          type: 'terminalCommandBackground',
          cmdId,
          command: '',
          urls: [],
        });
        break;
      }
      case 'declineTerminalCommand': {
        const cmdId = String(msg.cmdId || '');
        const declined = declineTerminalCommand(cmdId);
        this.activityLogger.log({
          stage: declined?.cloneTargetDir ? 'git' : 'terminal',
          status: 'declined',
          summary: `Declined command: ${declined?.command || cmdId}`,
        });
        const meta = this.proposalCacheMeta.get(cmdId);
        this.proposalCacheMeta.delete(cmdId);
        if (meta) {
          await invalidateBackendCacheEntry(backendUrl, meta.prompt, meta.slicedCode, meta.taskType);
          await this.refreshStatusAndContext();
        }
        this.post({
          type: 'terminalCommandResolved',
          cmdId,
          status: 'declined',
        });
        break;
      }
      case 'runPrompt': {
        await this.executeFromWebview(msg);
        break;
      }
      case 'cancelPrompt': {
        const reqId = String(msg.requestId || '');
        const active = this.activeRequests.get(reqId);
        if (active) {
          active.controller.abort();
          if (active.jobId) {
            void cancelBackendJob(backendUrl, active.jobId);
          }
          this.activeRequests.delete(reqId);
        }
        this.statusBar.updateIdle();
        this.post({ type: 'taskCancelled', requestId: reqId });
        break;
      }
      case 'fetchProjectLogs': {
        const filter = (String(msg.filter || 'all') as ActivityFilter);
        const entries = this.activityLogger.readRecent(filter, 80);
        this.post({
          type: 'logsList',
          entries,
          logPath: this.activityLogger.getProjectLogPath(),
        });
        break;
      }
      case 'clearProjectLogs': {
        this.activityLogger.clearCurrentProject();
        this.post({
          type: 'logsList',
          entries: [],
          logPath: this.activityLogger.getProjectLogPath(),
        });
        break;
      }
      case 'openProjectLogFile': {
        const logPath = this.activityLogger.getProjectLogPath();
        const uri = vscode.Uri.file(logPath);
        try {
          await vscode.workspace.fs.stat(uri);
        } catch {
          this.activityLogger.log({
            stage: 'system',
            status: 'ok',
            summary: 'Initialized project activity log',
          });
        }
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: false });
        break;
      }
      case 'openExternalUrl': {
        const rawUrl = String(msg.url || '').trim();
        if (/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[a-z0-9.-]+)(:\d+)?/i.test(rawUrl)) {
          await vscode.env.openExternal(vscode.Uri.parse(rawUrl));
        }
        break;
      }
    }
  }

  private async executeFromWebview(msg: any): Promise<void> {
    const promptText = String(msg.prompt || '').trim();
    const forcedMode = msg.taskType && msg.taskType !== 'auto' ? String(msg.taskType) : undefined;
    if (!promptText) {
      return;
    }

    const requestId = String(msg.requestId || Date.now());
    const parsedGit = !forcedMode ? parseGitRepoUrl(promptText) : null;
    const normalizedPrompt = promptText.replace(/\/+$/, '');
    const isGitCloneIntent = Boolean(
      parsedGit &&
        (normalizedPrompt === parsedGit.matchedUrl ||
          normalizedPrompt === parsedGit.repoUrl ||
          /\b(clone|import|copy|setup|download|install|open|pull|fetch)\b/i.test(promptText))
    );
    if (isGitCloneIntent && parsedGit) {
      await this.appendChatHistory({
        kind: 'user',
        mode: forcedMode || 'auto',
        text: promptText,
      });
      const stagedClone = await stageGitCloneCommand(promptText);
      if (!stagedClone) {
        this.activityLogger.log({
          requestId,
          stage: 'git',
          status: 'cancelled',
          summary: `Git import cancelled for ${parsedGit.repoName}`,
          details: { prompt: promptText },
        });
        await this.appendChatHistory({ kind: 'cancelled' });
        this.post({ type: 'taskCancelled', requestId });
        return;
      }
      this.activityLogger.log({
        requestId,
        stage: 'git',
        status: 'pending',
        provider: 'git_import',
        model: 'git + venv',
        summary: `Staged Git import for ${parsedGit.repoName} -> ${stagedClone.cloneTargetDir}`,
        details: { command: stagedClone.command, targetDir: stagedClone.cloneTargetDir },
      });
      const actionSummary = parsedGit.subPath
        ? `Ready to pull folder **${parsedGit.subPath}** from **${parsedGit.repoName}** into \`${stagedClone.cloneTargetDir}\` and create a Python \`venv\` + install \`requirements.txt\` if found.`
        : `Ready to clone **${parsedGit.repoName}** (including folders & submodules) into \`${stagedClone.cloneTargetDir}\` and create a Python \`venv\` + install \`requirements.txt\` if found.`;
      const cloneResult = {
        taskType: 'general',
        aiResponse: actionSummary,
        cacheHit: false,
        latencyMs: 1,
        provider: 'git_import',
        targetModel: 'git + venv',
        rawTokens: 0,
        slicedTokens: 0,
        tokensSaved: 0,
        reductionPct: 0,
        isScaffold: false,
        terminalProposals: [stagedClone],
      };
      await this.appendChatHistory({
        kind: 'assistant',
        result: { ...cloneResult, terminalProposals: [] },
      });
      this.post({
        type: 'taskCompleted',
        requestId,
        result: cloneResult,
      });
      return;
    }

    const activeMode = getProviderMode();
    if (activeMode === 'ollama_local') {
      const ready = await this.ensureOllamaReady();
      if (!ready) {
        this.post({
          type: 'taskFailed',
          requestId,
          error: 'Ollama is not running. Install/start Ollama in Models & Keys or switch to Gemini Web / API Key.',
        });
        return;
      }
    }

    const controller = new AbortController();
    this.activeRequests.set(requestId, { controller });

    if (!requestId.startsWith('autofix-')) {
      await this.appendChatHistory({
        kind: 'user',
        mode: forcedMode || 'auto',
        text: promptText,
      });
    }

    this.statusBar.setWorking('Processing prompt');
    this.post({ type: 'taskStarted', requestId, phase: 'Slicing context...' });

    try {
      const apiKey = await this.extensionContext.secrets.get(SECRET_API_KEY);
      const result = await executePrismTask({
        prompt: promptText,
        forcedTaskType: forcedMode,
        useFullFile: this.useFullFile,
        stderrTraceback: typeof msg.traceback === 'string' ? msg.traceback : undefined,
        forceRefresh: Boolean(msg.forceRefresh),
        providerMode: activeMode,
        ollamaModel: getOllamaModel(),
        apiKey: apiKey || undefined,
        signal: controller.signal,
        onJobQueued: (jobId) => {
          const entry = this.activeRequests.get(requestId);
          if (entry) entry.jobId = jobId;
        },
        onPhase: (phase) => {
          this.statusBar.setWorking(phase);
          this.post({ type: 'taskPhase', requestId, phase });
        },
      });
      this.activeRequests.delete(requestId);

      this.statusBar.recordResult(
        result.tokensSaved,
        result.cacheHit,
        result.latencyMs,
        result.reductionPct
      );

      this.outputChannel.clear();
      this.outputChannel.appendLine(`[PrismIDE | ${result.taskType.toUpperCase()}]`);
      this.outputChannel.appendLine('----------------------------------------');
      this.outputChannel.appendLine(result.aiResponse || '');

      let diffProposalData: Record<string, unknown> | null = null;
      let scaffoldData: Record<string, unknown> | null = null;

      const activeManifest = result.scaffoldManifest || result.multiFileManifest;
      const hasTerminalProposals = Boolean(result.terminalCommands && result.terminalCommands.length > 0);
      const isPureRunPrompt =
        hasTerminalProposals &&
        result.taskType === 'general' &&
        (!/\b(edit|modify|change|update|fix|refactor|rewrite|add|implement|write|create)\b/i.test(promptText) ||
          /\b(install|venv|virtual\s+env(?:ironment)?|requirements|dependencies|packages)\b/i.test(promptText));

      if ((result.isScaffold && activeManifest) || result.multiFileManifest) {
        if (activeManifest) {
          const staged = await stageScaffoldFiles(activeManifest, this.outputChannel);
          if (staged) {
            scaffoldData = {
              id: staged.id,
              projectName: staged.manifest.project_name,
              files: staged.writtenFiles,
              setupCommands: staged.manifest.setup_commands || [],
              runCommand: staged.manifest.run_command || '',
              status: 'pending',
            };
          }
        }
      } else if (!isPureRunPrompt) {
        const proposal = await stageDiffProposal(
          result.aiResponse,
          result.taskType,
          result.activeEditor,
          result.targetSymbol,
          result.targetDoc
        );
        if (proposal) {
          this.proposalCacheMeta.set(proposal.id, {
            prompt: promptText,
            slicedCode: result.slicedCode || '',
            taskType: result.taskType,
          });
          await openDiffProposal(proposal.id);
          diffProposalData = {
            id: proposal.id,
            fileName: proposal.fileName,
            filePath: proposal.filePath,
            existedBefore: proposal.existedBefore,
            status: 'pending',
          };
        }
      }

      const terminalProposals: PendingTerminalCommand[] = [];
      const scaffoldCmdSet = new Set<string>(
        [
          ...((activeManifest?.setup_commands as string[] | undefined) || []),
          activeManifest?.run_command || '',
        ]
          .map((c) => c.trim())
          .filter(Boolean)
      );
      for (const cmd of result.terminalCommands || []) {
        if (scaffoldData && scaffoldCmdSet.has(cmd.trim())) {
          continue;
        }
        const stagedCmd = stageTerminalCommand(cmd, 'PrismIDE Terminal');
        if (stagedCmd) {
          this.proposalCacheMeta.set(stagedCmd.id, {
            prompt: promptText,
            slicedCode: result.slicedCode || '',
            taskType: result.taskType,
          });
          terminalProposals.push(stagedCmd);
        }
      }

      const completedPayload = {
        taskType: result.taskType,
        aiResponse: result.aiResponse,
        cacheHit: result.cacheHit,
        matchType: result.matchType,
        similarity: result.similarity,
        latencyMs: Math.round(result.latencyMs),
        provider: result.provider,
        targetModel: result.targetModel,
        targetSymbol: result.targetSymbol,
        targetFileName: result.targetFilename ? path.basename(result.targetFilename) : null,
        targetFilePath: result.targetFilename || null,
        rawTokens: result.rawTokens,
        slicedTokens: result.slicedTokens,
        tokensSaved: result.tokensSaved,
        reductionPct: result.reductionPct,
        isScaffold: result.isScaffold,
        scaffoldError: result.scaffoldError,
        diffProposal: diffProposalData,
        scaffold: scaffoldData,
        terminalProposals,
        detectedUrls: extractLocalhostUrls(
          [result.aiResponse || '', ...(result.terminalCommands || [])].join('\n')
        ),
      };

      await this.appendChatHistory({
        kind: 'assistant',
        result: {
          ...completedPayload,
          diffProposal: null,
          terminalProposals: [],
        },
      });

      this.activityLogger.log({
        requestId,
        stage: result.scaffoldError ? 'parse' : 'dispatch',
        status: result.scaffoldError ? 'error' : 'ok',
        provider: result.provider,
        model: result.targetModel,
        summary: `${result.taskType} via ${result.provider} (${result.cacheHit ? 'cache hit' : `${Math.round(result.latencyMs)}ms`}, ${result.tokensSaved} tok saved)`,
        details: {
          prompt: promptText,
          targetFile: result.targetFilename,
          targetSymbol: result.targetSymbol,
          cacheHit: result.cacheHit,
          scaffoldError: result.scaffoldError,
          diffFile: diffProposalData ? (diffProposalData.fileName as string) : undefined,
          scaffoldFiles: scaffoldData ? (scaffoldData.files as string[]) : undefined,
          terminalCommands: terminalProposals.map((t) => t.command),
        },
      });

      this.post({
        type: 'taskCompleted',
        requestId,
        result: completedPayload,
      });

      await this.refreshStatusAndContext();
    } catch (err: any) {
      this.activeRequests.delete(requestId);
      this.statusBar.updateIdle();
      if (err?.name === 'AbortError') {
        this.activityLogger.log({
          requestId,
          stage: 'query',
          status: 'cancelled',
          summary: `Request stopped by user: ${promptText.slice(0, 100)}`,
        });
        await this.appendChatHistory({ kind: 'cancelled' });
        this.post({ type: 'taskCancelled', requestId });
        return;
      }
      const errMsg = err?.message || String(err);
      this.activityLogger.log({
        requestId,
        stage: 'error',
        status: 'error',
        summary: errMsg,
        details: { prompt: promptText, mode: forcedMode || 'auto' },
      });
      await this.appendChatHistory({ kind: 'error', error: errMsg });
      this.post({
        type: 'taskFailed',
        requestId,
        error: errMsg,
      });
    }
  }

  private buildHtml(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>PrismIDE</title>
<style>
  :root {
    --bg: var(--vscode-sideBar-background);
    --card: var(--vscode-editor-background);
    --border: var(--vscode-panel-border, rgba(128,128,128,0.22));
    --fg: var(--vscode-foreground);
    --muted: var(--vscode-descriptionForeground);
    --accent: var(--vscode-button-background);
    --accent-fg: var(--vscode-button-foreground);
    --accent-hover: var(--vscode-button-hoverBackground);
    --secondary-bg: var(--vscode-button-secondaryBackground);
    --secondary-fg: var(--vscode-button-secondaryForeground);
    --input-bg: var(--vscode-input-background);
    --input-fg: var(--vscode-input-foreground);
    --input-border: var(--vscode-input-border, rgba(128,128,128,0.3));
    --ok: var(--vscode-charts-green, #4ec9b0);
    --warn: var(--vscode-charts-yellow, #cca700);
    --err: var(--vscode-errorForeground, #f48771);
    --info: var(--vscode-charts-blue, #3794ff);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size, 13px);
  }
  .app {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
  }
  .header {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-shrink: 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    font-size: 12px;
    letter-spacing: 0.2px;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--err);
    display: inline-block;
  }
  .dot.online { background: var(--ok); }
  .header-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .pill-btn {
    background: var(--secondary-bg);
    color: var(--secondary-fg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 2px 7px;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  .pill-btn:hover { opacity: 0.9; }
  .pill-btn.active {
    background: var(--accent);
    color: var(--accent-fg);
    border-color: var(--accent);
  }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 6px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .stat-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 8px;
    min-width: 0;
  }
  .stat-label {
    font-size: 10px;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.4px;
  }
  .stat-val {
    font-size: 13px;
    font-weight: 700;
    margin-top: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cache-drawer {
    display: none;
    max-height: 240px;
    overflow-y: auto;
    border-bottom: 1px solid var(--border);
    background: var(--card);
    padding: 8px 10px;
    flex-shrink: 0;
  }
  .cache-drawer.open { display: block; }
  .models-drawer {
    display: none;
    max-height: 360px;
    overflow-y: auto;
    border-bottom: 1px solid var(--border);
    background: var(--card);
    padding: 9px 10px;
    flex-shrink: 0;
  }
  .models-drawer.open { display: block; }
  .drawer-section {
    margin-bottom: 10px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--border);
  }
  .drawer-section:last-child { margin-bottom: 0; padding-bottom: 0; border-bottom: none; }
  .section-title {
    font-size: 10.5px;
    font-weight: 700;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.4px;
    margin-bottom: 6px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .seg-row {
    display: flex;
    gap: 4px;
    margin-bottom: 6px;
  }
  .seg-row .pill-btn { flex: 1; text-align: center; }
  .specs-line {
    font-size: 10.5px;
    color: var(--muted);
  }
  .key-row {
    display: flex;
    gap: 5px;
    align-items: center;
  }
  .text-input {
    flex: 1;
    min-width: 0;
    background: var(--input-bg);
    color: var(--input-fg);
    border: 1px solid var(--input-border);
    border-radius: 4px;
    padding: 4px 7px;
    font-size: 11.5px;
  }
  .text-input.drop-hover {
    border-color: var(--accent);
    outline: 1px dashed var(--accent);
  }
  .model-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    padding: 5px 7px;
    border: 1px solid var(--border);
    border-radius: 5px;
    margin-bottom: 5px;
    font-size: 11px;
  }
  .model-meta {
    min-width: 0;
    flex: 1;
  }
  .model-name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .model-sub {
    font-size: 10px;
    color: var(--muted);
  }
  .fit-tag {
    font-size: 9.5px;
    padding: 1px 5px;
    border-radius: 3px;
    border: 1px solid var(--border);
    margin-left: 4px;
  }
  .fit-recommended { border-color: var(--ok); color: var(--ok); }
  .fit-tight { border-color: var(--warn); color: var(--warn); }
  .fit-heavy { opacity: 0.65; }
  .progress-wrap {
    margin-top: 5px;
    font-size: 10.5px;
    color: var(--muted);
  }
  .progress-bar-bg {
    height: 5px;
    border-radius: 3px;
    background: rgba(128,128,128,0.2);
    overflow: hidden;
    margin-top: 3px;
  }
  .progress-bar-fill {
    height: 100%;
    background: var(--accent);
    width: 0%;
    transition: width 0.2s ease;
  }
  .drawer-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 6px;
    font-size: 11px;
    font-weight: 600;
  }
  .cache-item {
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 5px 7px;
    margin-bottom: 5px;
    font-size: 11px;
  }
  .cache-item-meta {
    color: var(--muted);
    font-size: 10px;
    margin-top: 2px;
  }
  .thread {
    flex: 1;
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .empty-state {
    border: 1px dashed var(--border);
    border-radius: 8px;
    padding: 12px;
    background: var(--card);
  }
  .empty-state h3 {
    margin: 0 0 6px 0;
    font-size: 13px;
  }
  .empty-state p {
    margin: 0 0 10px 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.4;
  }
  .starter-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .starter-btn {
    text-align: left;
    background: var(--secondary-bg);
    color: var(--secondary-fg);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 6px 8px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .starter-btn:hover { border-color: var(--accent); }
  .msg-user {
    align-self: flex-end;
    max-width: 92%;
    background: var(--accent);
    color: var(--accent-fg);
    border-radius: 8px 8px 2px 8px;
    padding: 7px 10px;
    font-size: 12px;
    line-height: 1.45;
    word-break: break-word;
  }
  .msg-user-mode {
    font-size: 10px;
    opacity: 0.85;
    text-transform: uppercase;
    margin-bottom: 2px;
    font-weight: 600;
  }
  .msg-assistant {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 9px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .telemetry-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    align-items: center;
    font-size: 10.5px;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: rgba(128,128,128,0.12);
    font-weight: 600;
  }
  .badge.hit { border-color: var(--ok); color: var(--ok); }
  .badge.slice { border-color: var(--info); color: var(--info); }
  .badge.err { border-color: var(--err); color: var(--err); }
  .md-body {
    font-size: 12px;
    line-height: 1.5;
    word-break: break-word;
  }
  .md-body p { margin: 0 0 6px 0; }
  .md-body ul { margin: 4px 0 6px 16px; padding: 0; }
  .md-body code.inline {
    background: rgba(128,128,128,0.18);
    padding: 1px 4px;
    border-radius: 3px;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
  }
  .code-wrap {
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
    margin: 6px 0;
  }
  .code-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 3px 8px;
    background: rgba(128,128,128,0.12);
    font-size: 10.5px;
    color: var(--muted);
  }
  pre {
    margin: 0;
    padding: 8px;
    overflow-x: auto;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11.5px;
    line-height: 1.45;
  }
  .action-card {
    border-top: 1px solid var(--border);
    padding-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .action-title {
    font-size: 11px;
    font-weight: 600;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .link-btn {
    background: none;
    border: none;
    color: var(--vscode-textLink-foreground, #3794ff);
    cursor: pointer;
    padding: 0;
    font-size: 11px;
    text-decoration: underline;
  }
  .btn-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .btn-primary {
    background: var(--accent);
    color: var(--accent-fg);
    border: none;
    border-radius: 4px;
    padding: 4px 9px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .btn-primary:hover { background: var(--accent-hover); }
  .btn-secondary {
    background: var(--secondary-bg);
    color: var(--secondary-fg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 4px 9px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .file-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .file-chip {
    background: rgba(128,128,128,0.14);
    border: 1px solid var(--border);
    color: var(--fg);
    border-radius: 4px;
    padding: 2px 6px;
    font-size: 10.5px;
    cursor: pointer;
  }
  .composer {
    border-top: 1px solid var(--border);
    padding: 8px 10px 10px 10px;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex-shrink: 0;
  }
  .context-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 4px 7px;
  }
  .context-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
  }
  .context-text strong { color: var(--fg); }
  .context-text.has-error { color: var(--err); }
  .modes {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .traceback-box {
    display: none;
    width: 100%;
    min-height: 54px;
    max-height: 110px;
    resize: vertical;
    background: var(--input-bg);
    color: var(--input-fg);
    border: 1px solid var(--input-border);
    border-radius: 5px;
    padding: 5px 7px;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
  }
  .traceback-box.open { display: block; }
  .input-row {
    display: flex;
    gap: 6px;
    align-items: flex-end;
  }
  textarea#promptInput {
    flex: 1;
    min-height: 36px;
    max-height: 140px;
    resize: none;
    background: var(--input-bg);
    color: var(--input-fg);
    border: 1px solid var(--input-border);
    border-radius: 6px;
    padding: 7px 9px;
    font-family: inherit;
    font-size: 12.5px;
    line-height: 1.35;
  }
  textarea#promptInput:focus { outline: 1px solid var(--vscode-focusBorder, var(--accent)); }
  .send-btn {
    height: 34px;
    padding: 0 12px;
    border-radius: 6px;
    background: var(--accent);
    color: var(--accent-fg);
    border: none;
    font-weight: 600;
    font-size: 12px;
    cursor: pointer;
  }
  .send-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .spinner {
    display: inline-block;
    width: 10px;
    height: 10px;
    border: 2px solid var(--muted);
    border-top-color: var(--info);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
<div class="app">
  <div class="header">
    <div class="brand">
      <span id="healthDot" class="dot"></span>
      <span>PrismIDE</span>
      <span id="healthLabel" style="color:var(--muted);font-weight:400;font-size:11px;">Checking...</span>
    </div>
    <div class="header-actions">
      <button id="modelsToggle" class="pill-btn" title="Manage local models, laptop specs, and API key">Gemini Web</button>
      <button id="cacheToggle" class="pill-btn" title="View or clear local SQLite semantic cache">Cache</button>
      <button id="logsToggle" class="pill-btn" title="View per-project activity & error logs">Logs</button>
      <button id="clearThreadBtn" class="pill-btn" title="Clear chat thread">Clear</button>
    </div>
  </div>

  <div style="display:flex;justify-content:space-between;align-items:center;padding:4px 12px;font-size:10px;color:var(--muted);border-bottom:1px solid var(--border);background:var(--panel);">
    <span>Saved: <strong id="statTotal" style="color:var(--fg);">0</strong> tok (<span id="statSlice">0</span> CST)</span>
    <span>Cache hits: <strong id="statHits" style="color:var(--fg);">0</strong></span>
  </div>

  <div id="modelsDrawer" class="models-drawer">
    <div class="drawer-section">
      <div class="section-title">
        <span>Active Engine</span>
        <span id="specsLabel" style="font-weight:400;text-transform:none;">Checking laptop specs...</span>
      </div>
      <div class="seg-row" id="providerSeg">
        <button class="pill-btn active" data-pmode="gemini_web">Gemini Web</button>
        <button class="pill-btn" data-pmode="ollama_local">Ollama</button>
        <button class="pill-btn" data-pmode="api_direct">API Key</button>
      </div>
      <div id="geminiWebHint" style="font-size:11px;color:var(--muted);margin-top:6px;">Uses your signed-in gemini.google.com tab via the Chrome extension.</div>
    </div>

    <div id="apiKeySection" class="drawer-section" style="display:none;">
      <div class="section-title">
        <span>API Key (Auto-Detect)</span>
        <span id="apiDetectedBadge" style="font-weight:500;text-transform:none;">Not set</span>
      </div>
      <div class="key-row">
        <input id="apiKeyInput" class="text-input" type="password" placeholder="Drop or paste Gemini / Claude / OpenAI / Groq key..." />
        <button id="saveApiKeyBtn" class="btn-primary" style="padding:4px 8px;font-size:11px;">Connect</button>
        <button id="removeApiKeyBtn" class="pill-btn" style="display:none;">Remove</button>
      </div>
    </div>

    <div id="ollamaInstalledSection" class="drawer-section" style="display:none;">
      <div class="section-title">
        <span>Downloaded Models</span>
        <span id="ollamaStatusBadge" style="font-weight:400;text-transform:none;">--</span>
      </div>
      <div id="installedModelsList" style="font-size:11px;color:var(--muted);">Loading...</div>
      <div id="pullProgressWrap" class="progress-wrap" style="display:none;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <span id="pullProgressText" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Downloading...</span>
          <strong id="pullProgressPct" style="font-variant-numeric:tabular-nums;color:var(--fg);">0%</strong>
        </div>
        <div class="progress-bar-bg"><div id="pullProgressFill" class="progress-bar-fill"></div></div>
      </div>
    </div>

    <div id="ollamaCatalogSection" class="drawer-section" style="display:none;">
      <div class="section-title">
        <span>Install for Your Laptop</span>
        <div style="display:flex;gap:3px;" id="quantPills">
          <button class="pill-btn active" data-quant="q4_K_M" title="Smallest & fastest (4-bit)">Q4</button>
          <button class="pill-btn" data-quant="q5_K_M" title="Balanced quality (5-bit)">Q5</button>
          <button class="pill-btn" data-quant="q8_0" title="Near-lossless (8-bit)">Q8</button>
        </div>
      </div>
      <div id="recommendedModelsList" style="font-size:11px;color:var(--muted);">Loading...</div>
      <div class="key-row" style="margin-top:6px;">
        <input id="customModelInput" class="text-input" type="text" placeholder="Or pull custom tag (e.g. codellama:7b-instruct-q4_K_M)" />
        <button id="customPullBtn" class="pill-btn">Pull</button>
      </div>
    </div>
  </div>

  <div id="cacheDrawer" class="cache-drawer">
    <div class="drawer-head">
      <span>Recent Semantic Cache</span>
      <div style="display:flex;gap:4px;">
        <button id="clearCacheOnlyBtn" class="pill-btn">Clear Cache</button>
        <button id="resetAllStatsBtn" class="pill-btn">Reset All</button>
      </div>
    </div>
    <div id="cacheList" style="color:var(--muted);font-size:11px;">Loading...</div>
  </div>

  <div id="logsDrawer" class="cache-drawer">
    <div class="drawer-head">
      <span>Project Activity Log</span>
      <div style="display:flex;gap:4px;">
        <button id="openLogFileBtn" class="pill-btn" title="Open raw JSONL log file">Open File</button>
        <button id="clearLogsBtn" class="pill-btn">Clear</button>
      </div>
    </div>
    <div id="logFilterPills" style="display:flex;gap:4px;margin-bottom:6px;">
      <button class="pill-btn active" data-log-filter="all">All</button>
      <button class="pill-btn" data-log-filter="error">Errors</button>
      <button class="pill-btn" data-log-filter="terminal">Terminal</button>
      <button class="pill-btn" data-log-filter="edit">Edits</button>
    </div>
    <div id="logsList" style="color:var(--muted);font-size:11px;">Loading...</div>
  </div>

  <div id="thread" class="thread">
    <div id="emptyState" class="empty-state">
      <h3>Local-First AI Workspace</h3>
      <p>PrismIDE compresses large files with Tree-sitter CST, caches answers locally by meaning, and gates every code edit or scaffold behind your approval.</p>
      <div class="starter-list">
        <button class="starter-btn" data-prompt="Explain what this symbol does and any edge cases" data-mode="explain">Explain active symbol</button>
        <button class="starter-btn" data-prompt="Fix the error in this file or imported modules" data-mode="fix_error">Fix errors in workspace / imports</button>
        <button class="starter-btn" data-prompt="Build a clean FastAPI + SQLite todo API with pytest tests" data-mode="scaffold">Scaffold a FastAPI + SQLite project</button>
      </div>
    </div>
  </div>

  <div class="composer">
    <div class="context-bar">
      <div id="contextLabel" class="context-text">Inspecting active file...</div>
      <div style="display:flex;gap:4px;align-items:center;">
        <select id="modeSelect" class="pill-btn" style="padding:2px 6px;" title="Task mode">
          <option value="auto">Auto</option>
          <option value="fix_error">Fix</option>
          <option value="refactor">Refactor</option>
          <option value="explain">Explain</option>
          <option value="write_tests">Tests</option>
          <option value="scaffold">Scaffold</option>
        </select>
        <button id="freshToggleBtn" class="pill-btn" title="Bypass cache for next query to get a fresh response">Fresh</button>
        <button id="sliceToggleBtn" class="pill-btn" title="Toggle between CST Slice and Full File context">CST Slice</button>
        <button id="toolsToggleBtn" class="pill-btn" title="Git clone, manual terminal command, or traceback">+ Tools</button>
      </div>
    </div>
    <div id="toolsBar" class="modes" style="display:none;">
      <button id="gitToggleBtn" class="pill-btn">+ Git Repo</button>
      <button id="cmdToggleBtn" class="pill-btn">+ Terminal</button>
      <button id="tbToggleBtn" class="pill-btn">+ Traceback</button>
    </div>
    <div id="gitBar" class="key-row" style="display:none;">
      <input id="gitUrlInput" class="text-input" type="text" placeholder="Paste Git repo URL (clones + creates venv & installs requirements.txt)..." />
      <button id="stageGitBtn" class="pill-btn">Clone</button>
    </div>
    <div id="terminalBar" class="key-row" style="display:none;">
      <input id="terminalCmdInput" class="text-input" type="text" placeholder="Run command in terminal (prompts Accept / Decline)..." />
      <button id="stageTerminalBtn" class="pill-btn">Stage</button>
    </div>
    <textarea id="tracebackInput" class="traceback-box" placeholder="Optional: paste stderr traceback or terminal error output..."></textarea>
    <div class="input-row">
      <textarea id="promptInput" placeholder="Ask PrismIDE to fix, refactor, explain, test, or scaffold..."></textarea>
      <button id="sendBtn" class="send-btn">Send</button>
      <button id="stopBtn" class="btn-secondary" style="display:none;height:36px;padding:0 12px;color:var(--err);border-color:rgba(248,113,113,0.45);">Stop</button>
    </div>
  </div>
</div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  let selectedMode = 'auto';
  let providerMode = 'gemini_web';
  let activeOllamaModel = 'qwen2.5-coder:7b';
  let selectedQuant = 'q4_K_M';
  let useFullFile = false;
  let forceRefreshNext = false;
  let isSending = false;
  let isTerminalRunning = false;
  let activeRequestId = null;
  const saveableCodes = {};

  const healthDot = document.getElementById('healthDot');
  const healthLabel = document.getElementById('healthLabel');
  const modelsToggle = document.getElementById('modelsToggle');
  const modelsDrawer = document.getElementById('modelsDrawer');
  const cacheToggle = document.getElementById('cacheToggle');
  const logsToggle = document.getElementById('logsToggle');
  const clearThreadBtn = document.getElementById('clearThreadBtn');
  const cacheDrawer = document.getElementById('cacheDrawer');
  const logsDrawer = document.getElementById('logsDrawer');
  const cacheList = document.getElementById('cacheList');
  const logsList = document.getElementById('logsList');
  let activeLogFilter = 'all';
  let drawerTab = null;

  function syncDrawerTab(tab) {
    const active = tab || providerMode || 'gemini_web';
    document.querySelectorAll('#providerSeg [data-pmode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.pmode === active);
    });
    document.getElementById('geminiWebHint').style.display = active === 'gemini_web' ? 'block' : 'none';
    document.getElementById('apiKeySection').style.display = active === 'api_direct' ? 'block' : 'none';
    document.getElementById('ollamaInstalledSection').style.display = active === 'ollama_local' ? 'block' : 'none';
    document.getElementById('ollamaCatalogSection').style.display = active === 'ollama_local' ? 'block' : 'none';
  }
  const apiKeyInput = document.getElementById('apiKeyInput');
  const apiDetectedBadge = document.getElementById('apiDetectedBadge');
  const removeApiKeyBtn = document.getElementById('removeApiKeyBtn');
  const thread = document.getElementById('thread');
  const emptyState = document.getElementById('emptyState');
  const contextLabel = document.getElementById('contextLabel');
  const sliceToggleBtn = document.getElementById('sliceToggleBtn');
  const freshToggleBtn = document.getElementById('freshToggleBtn');
  const promptInput = document.getElementById('promptInput');
  const modeSelect = document.getElementById('modeSelect');
  const toolsToggleBtn = document.getElementById('toolsToggleBtn');
  const toolsBar = document.getElementById('toolsBar');
  const tracebackInput = document.getElementById('tracebackInput');
  const tbToggleBtn = document.getElementById('tbToggleBtn');
  const cmdToggleBtn = document.getElementById('cmdToggleBtn');
  const terminalBar = document.getElementById('terminalBar');
  const terminalCmdInput = document.getElementById('terminalCmdInput');
  const stageTerminalBtn = document.getElementById('stageTerminalBtn');
  const gitToggleBtn = document.getElementById('gitToggleBtn');
  const gitBar = document.getElementById('gitBar');
  const gitUrlInput = document.getElementById('gitUrlInput');
  const stageGitBtn = document.getElementById('stageGitBtn');
  const sendBtn = document.getElementById('sendBtn');
  const stopBtn = document.getElementById('stopBtn');

  function esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderMarkdown(raw) {
    const blocks = [];
    const tokenized = String(raw || '').replace(/\`\`\`([\\w+-]*)[ \\t]*\\r?\\n([\\s\\S]*?)\`\`\`/g, (_, lang, code) => {
      const idx = blocks.length;
      blocks.push({ lang: lang || 'code', code: code.replace(/\\n+$/, '') });
      return '\\n__CODE_BLOCK_' + idx + '__\\n';
    });

    const lines = tokenized.split(/\\r?\\n/);
    let html = '';
    let inList = false;

    for (const rawLine of lines) {
      const blockMatch = rawLine.trim().match(/^__CODE_BLOCK_(\\d+)__$/);
      if (blockMatch) {
        if (inList) { html += '</ul>'; inList = false; }
        const b = blocks[Number(blockMatch[1])];
        const copyId = 'cp-' + Math.random().toString(36).slice(2, 8);
        html += '<div class="code-wrap"><div class="code-head"><span>' + esc(b.lang) + '</span><button class="pill-btn copy-code-btn" data-copy-id="' + copyId + '">Copy</button></div><pre id="' + copyId + '">' + esc(b.code) + '</pre></div>';
        continue;
      }
      if (/^[-*]\\s+/.test(rawLine.trim())) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += '<li>' + formatInline(rawLine.trim().replace(/^[-*]\\s+/, '')) + '</li>';
        continue;
      }
      if (inList) { html += '</ul>'; inList = false; }
      if (!rawLine.trim()) continue;
      if (/^#{1,3}\\s+/.test(rawLine.trim())) {
        html += '<p><strong>' + formatInline(rawLine.trim().replace(/^#{1,3}\\s+/, '')) + '</strong></p>';
      } else {
        html += '<p>' + formatInline(rawLine) + '</p>';
      }
    }
    if (inList) html += '</ul>';
    return html;
  }

  function formatInline(str) {
    let s = esc(str);
    s = s.replace(/\`([^\`]+)\`/g, '<code class="inline">$1</code>');
    s = s.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
    s = s.replace(
      /(https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)(?::\\d+)?(?:\\/[^\\s<"')]*)?)/gi,
      '<button class="link-btn" data-open-url="$1">$1</button>'
    );
    return s;
  }

  function renderUrlChipsHtml(urls) {
    if (!urls || !urls.length) return '';
    return '<div class="file-chips" style="margin-top:6px;">' +
      urls.map((u) => '<button class="file-chip" style="color:var(--accent);border-color:rgba(56,189,248,0.45);" data-open-url="' + esc(u) + '">Open ' + esc(u) + '</button>').join('') +
      '</div>';
  }

  function renderTerminalCardHtml(tp) {
    return '<div class="action-card" id="term-card-' + esc(tp.id) + '">' +
      '<div class="action-title">' +
        '<span>Terminal Command (' + esc(tp.label || 'PrismIDE') + ')</span>' +
        '<span class="term-status" style="color:var(--warn);">Approval required</span>' +
      '</div>' +
      '<pre style="margin:6px 0;padding:6px 8px;border-radius:4px;font-size:11px;">' + esc(tp.command) + '</pre>' +
      renderUrlChipsHtml(tp.urls) +
      '<div class="btn-row term-btns">' +
        '<button class="btn-primary" data-term-action="accept" data-cmd-id="' + esc(tp.id) + '">Accept</button>' +
        '<button class="btn-secondary" data-term-action="decline" data-cmd-id="' + esc(tp.id) + '">Decline</button>' +
      '</div>' +
    '</div>';
  }

  function setMode(mode) {
    selectedMode = mode || 'auto';
    if (modeSelect) modeSelect.value = selectedMode;
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString();
  }

  function updateContextBar(ctx) {
    if (!ctx) return;
    useFullFile = Boolean(ctx.useFullFile);
    sliceToggleBtn.textContent = useFullFile ? 'Full File' : 'CST Slice';
    sliceToggleBtn.classList.toggle('active', useFullFile);
    contextLabel.classList.remove('has-error');

    if (ctx.isEmptyWorkspace) {
      contextLabel.innerHTML = '<strong>Empty folder</strong> &rarr; Scaffold Mode ready';
      return;
    }
    if (!ctx.activeFile) {
      contextLabel.textContent = 'Open a file to slice symbol context';
      return;
    }
    if (ctx.hasError) {
      contextLabel.classList.add('has-error');
      const prefix = ctx.targetFile && ctx.targetFile !== ctx.activeFile
        ? 'Imported error in <strong>' + esc(ctx.targetFile) + ':' + ctx.errorLine + '</strong>'
        : 'Error in <strong>' + esc(ctx.activeFile) + ':' + ctx.errorLine + '</strong>';
      contextLabel.innerHTML = prefix + (ctx.errorSummary ? ' &middot; ' + esc(ctx.errorSummary) : '');
      return;
    }
    const sym = ctx.targetSymbol ? ' &middot; ' + esc(ctx.targetSymbol) : '';
    const tok = ctx.rawTokens > 0
      ? ' &middot; ' + fmtNum(ctx.slicedTokens) + '/' + fmtNum(ctx.rawTokens) + ' tok' + (ctx.reductionPct > 0 ? ' (-' + ctx.reductionPct.toFixed(0) + '%)' : '')
      : '';
    contextLabel.innerHTML = '<strong>' + esc(ctx.targetFile || ctx.activeFile) + '</strong>' + sym + tok;
  }

  function syncComposerLock() {
    const locked = isSending || isTerminalRunning;
    sendBtn.disabled = locked;
    promptInput.disabled = locked;
    stageTerminalBtn.disabled = locked;
    stageGitBtn.disabled = locked;
    promptInput.placeholder = isSending
      ? 'Generating response...'
      : isTerminalRunning
      ? 'Waiting for terminal command to finish...'
      : 'Ask PrismIDE to fix, refactor, explain, test, or scaffold...';
    sendBtn.style.display = isSending ? 'none' : 'inline-block';
    stopBtn.style.display = isSending ? 'inline-block' : 'none';
  }

  function setSendingState(active, reqId) {
    isSending = active;
    activeRequestId = active ? (reqId || activeRequestId) : null;
    syncComposerLock();
  }

  function sendPrompt() {
    if (isSending || isTerminalRunning) return;
    const text = promptInput.value.trim();
    if (!text) return;

    if (emptyState) emptyState.style.display = 'none';
    const requestId = 'req-' + Date.now();

    const userEl = document.createElement('div');
    userEl.className = 'msg-user';
    userEl.innerHTML = '<div class="msg-user-mode">' + esc(selectedMode) + '</div><div>' + esc(text) + '</div>';
    thread.appendChild(userEl);

    const pendingEl = document.createElement('div');
    pendingEl.className = 'msg-assistant';
    pendingEl.id = requestId;
    pendingEl.innerHTML = '<div class="telemetry-row"><span class="spinner"></span><span class="phase-text" style="color:var(--muted);">Slicing context...</span></div>';
    thread.appendChild(pendingEl);
    thread.scrollTop = thread.scrollHeight;

    setSendingState(true, requestId);
    promptInput.value = '';
    promptInput.style.height = '36px';

    const useFresh = forceRefreshNext;
    forceRefreshNext = false;
    freshToggleBtn.classList.remove('active');

    vscode.postMessage({
      type: 'runPrompt',
      requestId,
      prompt: text,
      taskType: selectedMode,
      traceback: tracebackInput.value,
      forceRefresh: useFresh,
    });
  }

  stopBtn.addEventListener('click', () => {
    if (!isSending || !activeRequestId) return;
    stopBtn.disabled = true;
    vscode.postMessage({ type: 'cancelPrompt', requestId: activeRequestId });
  });

  freshToggleBtn.addEventListener('click', () => {
    forceRefreshNext = !forceRefreshNext;
    freshToggleBtn.classList.toggle('active', forceRefreshNext);
  });

  modeSelect.addEventListener('change', (e) => {
    setMode(e.target.value);
  });

  toolsToggleBtn.addEventListener('click', () => {
    const isOpen = toolsBar.style.display === 'flex';
    toolsBar.style.display = isOpen ? 'none' : 'flex';
    toolsToggleBtn.classList.toggle('active', !isOpen);
  });

  tbToggleBtn.addEventListener('click', () => {
    tracebackInput.classList.toggle('open');
    tbToggleBtn.classList.toggle('active', tracebackInput.classList.contains('open'));
  });

  function submitManualTerminalCmd() {
    const cmd = terminalCmdInput.value.trim();
    if (!cmd) return;
    terminalCmdInput.value = '';
    vscode.postMessage({ type: 'stageManualTerminalCommand', command: cmd });
  }

  cmdToggleBtn.addEventListener('click', () => {
    const isOpen = terminalBar.style.display === 'flex';
    terminalBar.style.display = isOpen ? 'none' : 'flex';
    cmdToggleBtn.classList.toggle('active', !isOpen);
    if (!isOpen) terminalCmdInput.focus();
  });

  stageTerminalBtn.addEventListener('click', submitManualTerminalCmd);
  terminalCmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitManualTerminalCmd();
    }
  });

  function submitGitClone() {
    const repoUrl = gitUrlInput.value.trim();
    if (!repoUrl) return;
    gitUrlInput.value = '';
    vscode.postMessage({ type: 'stageGitClone', repoUrl });
  }

  gitToggleBtn.addEventListener('click', () => {
    const isOpen = gitBar.style.display === 'flex';
    gitBar.style.display = isOpen ? 'none' : 'flex';
    gitToggleBtn.classList.toggle('active', !isOpen);
    if (!isOpen) gitUrlInput.focus();
  });

  stageGitBtn.addEventListener('click', submitGitClone);
  gitUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitGitClone();
    }
  });

  sliceToggleBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'toggleFullFile', value: !useFullFile });
  });

  function detectKeyLocal(key) {
    const k = (key || '').trim();
    if (!k) return null;
    if (k.startsWith('AIza')) return 'Google Gemini';
    if (k.startsWith('sk-ant-')) return 'Anthropic Claude';
    if (k.startsWith('gsk_')) return 'Groq';
    if (k.startsWith('sk-')) return 'OpenAI';
    return 'Unknown format';
  }

  apiKeyInput.addEventListener('input', () => {
    const label = detectKeyLocal(apiKeyInput.value);
    if (label) apiDetectedBadge.textContent = 'Detected: ' + label;
  });

  apiKeyInput.addEventListener('dragover', (e) => {
    e.preventDefault();
    apiKeyInput.classList.add('drop-hover');
  });
  apiKeyInput.addEventListener('dragleave', () => {
    apiKeyInput.classList.remove('drop-hover');
  });
  apiKeyInput.addEventListener('drop', (e) => {
    e.preventDefault();
    apiKeyInput.classList.remove('drop-hover');
    const dropped = (e.dataTransfer && e.dataTransfer.getData('text/plain')) || '';
    if (dropped.trim()) {
      apiKeyInput.value = dropped.trim();
      const label = detectKeyLocal(apiKeyInput.value);
      if (label) apiDetectedBadge.textContent = 'Detected: ' + label;
    }
  });

  document.getElementById('saveApiKeyBtn').addEventListener('click', () => {
    const val = apiKeyInput.value.trim();
    if (!val) return;
    vscode.postMessage({ type: 'saveApiKey', apiKey: val });
    apiKeyInput.value = '';
  });

  removeApiKeyBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'removeApiKey' });
  });

  modelsToggle.addEventListener('click', () => {
    const willOpen = !modelsDrawer.classList.contains('open');
    if (willOpen) {
      drawerTab = null;
      syncDrawerTab(providerMode);
      cacheDrawer.classList.remove('open');
      cacheToggle.classList.remove('active');
      logsDrawer.classList.remove('open');
      logsToggle.classList.remove('active');
      vscode.postMessage({ type: 'loadModelsOverview', quant: selectedQuant });
    }
    modelsDrawer.classList.toggle('open', willOpen);
    modelsToggle.classList.toggle('active', willOpen);
  });

  document.getElementById('providerSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pmode]');
    if (!btn) return;
    drawerTab = btn.dataset.pmode;
    syncDrawerTab(drawerTab);
    if (drawerTab === 'api_direct') {
      setTimeout(() => apiKeyInput.focus(), 40);
    }
    vscode.postMessage({ type: 'setProviderMode', mode: btn.dataset.pmode });
  });

  document.getElementById('quantPills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-quant]');
    if (!btn) return;
    selectedQuant = btn.dataset.quant;
    document.querySelectorAll('#quantPills [data-quant]').forEach((b) => {
      b.classList.toggle('active', b.dataset.quant === selectedQuant);
    });
    vscode.postMessage({ type: 'loadModelsOverview', quant: selectedQuant });
  });

  document.getElementById('customPullBtn').addEventListener('click', () => {
    const inp = document.getElementById('customModelInput');
    const tag = inp.value.trim();
    if (!tag) return;
    inp.value = '';
    vscode.postMessage({ type: 'pullLocalModel', model: tag });
  });

  modelsDrawer.addEventListener('click', (e) => {
    const useBtn = e.target.closest('[data-use-model]');
    if (useBtn) {
      vscode.postMessage({ type: 'selectLocalModel', model: useBtn.dataset.useModel });
      return;
    }
    const delBtn = e.target.closest('[data-del-model]');
    if (delBtn) {
      vscode.postMessage({ type: 'deleteLocalModel', model: delBtn.dataset.delModel });
      return;
    }
    const pullBtn = e.target.closest('[data-pull-model]');
    if (pullBtn) {
      vscode.postMessage({ type: 'pullLocalModel', model: pullBtn.dataset.pullModel });
      return;
    }
    const setupBtn = e.target.closest('[data-setup-ollama]');
    if (setupBtn) {
      vscode.postMessage({ type: 'setupOllama' });
      return;
    }
    const uninstBtn = e.target.closest('[data-uninstall-ollama]');
    if (uninstBtn) {
      vscode.postMessage({ type: 'uninstallOllama' });
    }
  });

  cacheToggle.addEventListener('click', () => {
    const willOpen = !cacheDrawer.classList.contains('open');
    if (willOpen) {
      modelsDrawer.classList.remove('open');
      modelsToggle.classList.remove('active');
      logsDrawer.classList.remove('open');
      logsToggle.classList.remove('active');
      vscode.postMessage({ type: 'loadRecentCache' });
    }
    cacheDrawer.classList.toggle('open', willOpen);
    cacheToggle.classList.toggle('active', willOpen);
  });

  logsToggle.addEventListener('click', () => {
    const willOpen = !logsDrawer.classList.contains('open');
    if (willOpen) {
      modelsDrawer.classList.remove('open');
      modelsToggle.classList.remove('active');
      cacheDrawer.classList.remove('open');
      cacheToggle.classList.remove('active');
      vscode.postMessage({ type: 'fetchProjectLogs', filter: activeLogFilter });
    }
    logsDrawer.classList.toggle('open', willOpen);
    logsToggle.classList.toggle('active', willOpen);
  });

  document.getElementById('logFilterPills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-log-filter]');
    if (!btn) return;
    activeLogFilter = btn.dataset.logFilter || 'all';
    document.querySelectorAll('#logFilterPills [data-log-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.logFilter === activeLogFilter);
    });
    vscode.postMessage({ type: 'fetchProjectLogs', filter: activeLogFilter });
  });

  document.getElementById('openLogFileBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'openProjectLogFile' });
  });

  document.getElementById('clearLogsBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'clearProjectLogs' });
  });

  document.getElementById('clearCacheOnlyBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'clearCache', includeLedger: false });
  });

  document.getElementById('resetAllStatsBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'clearCache', includeLedger: true });
  });

  function resetChatThread() {
    thread.innerHTML = '';
    if (emptyState) {
      emptyState.style.display = 'block';
      thread.appendChild(emptyState);
    }
  }

  clearThreadBtn.addEventListener('click', () => {
    resetChatThread();
    vscode.postMessage({ type: 'clearChatHistory' });
  });

  thread.addEventListener('click', (e) => {
    const starter = e.target.closest('.starter-btn');
    if (starter) {
      if (isSending || isTerminalRunning) return;
      setMode(starter.dataset.mode || 'auto');
      promptInput.value = starter.dataset.prompt || '';
      sendPrompt();
      return;
    }
    const copyBtn = e.target.closest('.copy-code-btn');
    if (copyBtn) {
      const pre = document.getElementById(copyBtn.dataset.copyId);
      if (pre) vscode.postMessage({ type: 'copyText', text: pre.textContent || '' });
      return;
    }
    const openBtn = e.target.closest('[data-open-file]');
    if (openBtn) {
      vscode.postMessage({ type: 'openFile', filePath: openBtn.dataset.openFile });
      return;
    }
    const openUrlBtn = e.target.closest('[data-open-url]');
    if (openUrlBtn) {
      vscode.postMessage({ type: 'openExternalUrl', url: openUrlBtn.dataset.openUrl });
      return;
    }
    const openFolderBtn = e.target.closest('[data-open-folder]');
    if (openFolderBtn) {
      vscode.postMessage({ type: 'openWorkspaceFolder', folderPath: openFolderBtn.dataset.openFolder });
      return;
    }
    const unlockBtn = e.target.closest('[data-force-unlock]');
    if (unlockBtn) {
      vscode.postMessage({ type: 'forceUnlockTerminal', cmdId: unlockBtn.dataset.forceUnlock });
      return;
    }
    const diffBtn = e.target.closest('[data-diff-action]');
    if (diffBtn) {
      const action = diffBtn.dataset.diffAction;
      const proposalId = diffBtn.dataset.proposalId;
      if (action === 'preview') vscode.postMessage({ type: 'previewDiff', proposalId });
      if (action === 'accept') vscode.postMessage({ type: 'acceptDiff', proposalId });
      if (action === 'decline') vscode.postMessage({ type: 'declineDiff', proposalId });
      return;
    }
    const scafBtn = e.target.closest('[data-scaffold-action]');
    if (scafBtn) {
      const action = scafBtn.dataset.scaffoldAction;
      const scaffoldId = scafBtn.dataset.scaffoldId;
      if (action === 'approve') vscode.postMessage({ type: 'approveScaffold', scaffoldId });
      if (action === 'decline') vscode.postMessage({ type: 'declineScaffold', scaffoldId });
      if (action === 'run') {
        vscode.postMessage({
          type: 'runScaffoldCommand',
          projectName: scafBtn.dataset.projectName,
          command: scafBtn.dataset.command,
        });
      }
      return;
    }
    const termBtn = e.target.closest('[data-term-action]');
    if (termBtn) {
      const action = termBtn.dataset.termAction;
      const cmdId = termBtn.dataset.cmdId;
      if (action === 'accept') vscode.postMessage({ type: 'acceptTerminalCommand', cmdId });
      if (action === 'decline') vscode.postMessage({ type: 'declineTerminalCommand', cmdId });
      return;
    }
    const saveBtn = e.target.closest('[data-save-req]');
    if (saveBtn) {
      const entry = saveableCodes[saveBtn.dataset.saveReq];
      if (entry) {
        vscode.postMessage({
          type: 'saveCodeToFile',
          code: entry.code,
          suggestedName: entry.suggestedName,
        });
      }
    }
  });

  sendBtn.addEventListener('click', sendPrompt);
  promptInput.addEventListener('input', () => {
    promptInput.style.height = '36px';
    promptInput.style.height = Math.min(140, promptInput.scrollHeight) + 'px';
  });
  promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendPrompt();
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;

    if (msg.type === 'focusComposer') {
      if (msg.mode) setMode(msg.mode);
      promptInput.focus();
      return;
    }

    if (msg.type === 'resetChat') {
      resetChatThread();
      return;
    }

    if (msg.type === 'restoreChatHistory') {
      const entries = Array.isArray(msg.entries) ? msg.entries : [];
      resetChatThread();
      if (!entries.length) return;
      if (emptyState) emptyState.style.display = 'none';
      for (const item of entries) {
        if (item.kind === 'user') {
          const userEl = document.createElement('div');
          userEl.className = 'msg-user';
          userEl.innerHTML = '<div class="msg-user-mode">' + esc(item.mode || 'auto') + '</div><div>' + esc(item.text || '') + '</div>';
          thread.appendChild(userEl);
        } else if (item.kind === 'assistant' && item.result) {
          const card = document.createElement('div');
          card.className = 'msg-assistant';
          card.innerHTML = renderAssistantResultHtml(item.result, true);
          thread.appendChild(card);
        } else if (item.kind === 'cancelled') {
          const card = document.createElement('div');
          card.className = 'msg-assistant';
          card.innerHTML = '<div class="telemetry-row"><span class="badge">Stopped</span></div><div class="md-body"><p>Response generation stopped by user.</p></div>';
          thread.appendChild(card);
        } else if (item.kind === 'error') {
          const card = document.createElement('div');
          card.className = 'msg-assistant';
          card.innerHTML = '<div class="telemetry-row"><span class="badge err">Error</span></div><div class="md-body">' + esc(item.error || 'Error') + '</div>';
          thread.appendChild(card);
        }
      }
      thread.scrollTop = thread.scrollHeight;
      return;
    }

    if (msg.type === 'contextUpdate') {
      updateContextBar(msg.context);
      return;
    }

    if (msg.type === 'stateUpdate') {
      healthDot.classList.toggle('online', Boolean(msg.backendOnline));
      healthLabel.textContent = msg.backendOnline ? 'Online' : 'Offline';
      providerMode = msg.providerMode || 'gemini_web';
      activeOllamaModel = msg.ollamaModel || 'qwen2.5-coder:7b';

      if (providerMode === 'api_direct') {
        drawerTab = 'api_direct';
      }
      syncDrawerTab(drawerTab || providerMode);

      if (providerMode === 'ollama_local') {
        modelsToggle.textContent = 'Ollama: ' + activeOllamaModel.split(':')[0];
      } else if (providerMode === 'api_direct') {
        modelsToggle.textContent = 'API: ' + (msg.apiProvider || 'Key');
      } else {
        modelsToggle.textContent = 'Gemini Web';
      }

      if (msg.hasApiKey) {
        apiDetectedBadge.textContent = msg.apiLabel || ('Connected: ' + (msg.apiProvider || 'API'));
        apiDetectedBadge.style.color = 'var(--ok)';
        removeApiKeyBtn.style.display = 'inline-block';
      } else {
        apiDetectedBadge.textContent = 'Not set';
        apiDetectedBadge.style.color = 'var(--muted)';
        removeApiKeyBtn.style.display = 'none';
      }

      if (msg.stats) {
        document.getElementById('statSlice').textContent = fmtNum(msg.stats.slice_tokens_saved ?? 0);
        document.getElementById('statHits').textContent = fmtNum(msg.stats.total_hits ?? 0);
        document.getElementById('statTotal').textContent = fmtNum(msg.stats.total_tokens_saved ?? 0);
      }
      updateContextBar(msg.context);
      return;
    }

    if (msg.type === 'apiKeyFeedback') {
      apiDetectedBadge.textContent = msg.message || '';
      apiDetectedBadge.style.color = msg.ok ? 'var(--ok)' : 'var(--err)';
      return;
    }

    if (msg.type === 'setupProgress') {
      const j = msg.job || {};
      const wrap = document.getElementById('pullProgressWrap');
      const txt = document.getElementById('pullProgressText');
      const pctEl = document.getElementById('pullProgressPct');
      const fill = document.getElementById('pullProgressFill');
      const setupBtn = document.querySelector('[data-setup-ollama]');
      const pctVal = Number(j.pct || 0);
      if (j.status === 'running') {
        wrap.style.display = 'block';
        txt.textContent = j.progress_status || 'Setting up Ollama...';
        pctEl.textContent = pctVal + '%';
        fill.style.width = pctVal + '%';
        if (setupBtn) {
          setupBtn.textContent = 'Installing ' + pctVal + '%';
          setupBtn.disabled = true;
        }
      } else if (j.status === 'completed') {
        wrap.style.display = 'block';
        txt.textContent = j.progress_status || 'Ollama ready';
        pctEl.textContent = '100%';
        fill.style.width = '100%';
        if (setupBtn) setupBtn.disabled = false;
        setTimeout(() => { wrap.style.display = 'none'; }, 1800);
      } else if (j.status === 'failed') {
        wrap.style.display = 'block';
        txt.textContent = 'Setup failed: ' + (j.error || 'error');
        pctEl.textContent = 'Error';
        fill.style.width = '0%';
        if (setupBtn) {
          setupBtn.textContent = 'Retry Install';
          setupBtn.disabled = false;
        }
      }
      return;
    }

    if (msg.type === 'pullProgress') {
      const j = msg.job || {};
      const wrap = document.getElementById('pullProgressWrap');
      const txt = document.getElementById('pullProgressText');
      const pctEl = document.getElementById('pullProgressPct');
      const fill = document.getElementById('pullProgressFill');
      const pctVal = Number(j.pct || 0);
      const modelBtns = Array.from(document.querySelectorAll('[data-pull-model]')).filter(
        (b) => b.dataset.pullModel === j.model
      );
      if (j.status === 'pulling') {
        wrap.style.display = 'block';
        txt.textContent = (j.model || '') + ': ' + (j.progress_status || 'pulling');
        pctEl.textContent = pctVal + '%';
        fill.style.width = pctVal + '%';
        modelBtns.forEach((b) => { b.textContent = pctVal + '%'; b.disabled = true; });
      } else if (j.status === 'completed') {
        wrap.style.display = 'block';
        txt.textContent = 'Installed ' + (j.model || '');
        pctEl.textContent = '100%';
        fill.style.width = '100%';
        setTimeout(() => { wrap.style.display = 'none'; }, 2500);
      } else if (j.status === 'failed') {
        wrap.style.display = 'block';
        txt.textContent = 'Failed: ' + (j.error || 'error');
        pctEl.textContent = 'Error';
        fill.style.width = '0%';
        modelBtns.forEach((b) => { b.textContent = 'Install'; b.disabled = false; });
      }
      return;
    }

    if (msg.type === 'modelsOverview') {
      const ov = msg.overview;
      const specsEl = document.getElementById('specsLabel');
      const ollamaBadge = document.getElementById('ollamaStatusBadge');
      const instEl = document.getElementById('installedModelsList');
      const recEl = document.getElementById('recommendedModelsList');

      if (!ov) {
        specsEl.textContent = 'Backend offline';
        instEl.textContent = 'Start PrismIDE backend to manage models.';
        recEl.textContent = '';
        return;
      }

      const sp = ov.specs || {};
      const chip = sp.is_apple_silicon ? 'Apple Silicon' : (sp.os || 'Host');
      specsEl.textContent = chip + ' · ' + sp.ram_gb + ' GB RAM · ' + sp.disk_free_gb + ' GB free';

      const uninstBtnHtml = ov.ollama_managed_by_prismide
        ? ' <button class="pill-btn" data-uninstall-ollama="1" style="color:var(--err);margin-left:4px;">Uninstall Ollama</button>'
        : '';

      if (ov.ollama_running) {
        ollamaBadge.innerHTML = '<span style="color:var(--ok);">Ollama Running</span>' + uninstBtnHtml;
      } else if (ov.ollama_installed) {
        ollamaBadge.innerHTML = '<button class="pill-btn" data-setup-ollama="1" style="color:var(--warn);">Start Ollama</button>' + uninstBtnHtml;
      } else {
        ollamaBadge.innerHTML = '<button class="pill-btn" data-setup-ollama="1" style="color:var(--info);">Auto-Install Ollama</button>';
      }

      const installed = ov.installed_models || [];
      if (!ov.ollama_installed) {
        instEl.innerHTML = '<div>Ollama is not installed yet. Click <strong>Auto-Install Ollama</strong> or <strong>Install</strong> below (you will be asked to confirm first).</div>';
      } else if (!installed.length) {
        instEl.innerHTML = '<div>No local models downloaded yet.</div>';
      } else {
        instEl.innerHTML = installed.map((m) => {
          const isCur = m.name === (msg.ollamaModel || activeOllamaModel) && providerMode === 'ollama_local';
          return '<div class="model-row"><div class="model-meta"><div class="model-name">' + esc(m.name) + '</div>' +
            '<div class="model-sub">' + m.size_gb + ' GB' + (m.quantization ? ' · ' + esc(m.quantization) : '') + '</div></div>' +
            '<div style="display:flex;gap:4px;">' +
            '<button class="pill-btn ' + (isCur ? 'active' : '') + '" data-use-model="' + esc(m.name) + '">' + (isCur ? 'Active' : 'Use') + '</button>' +
            '<button class="pill-btn" data-del-model="' + esc(m.name) + '" style="color:var(--err);">Delete</button>' +
            '</div></div>';
        }).join('');
      }

      const recs = (ov.recommended_models || []).slice(0, 4);
      const installedNames = new Set(installed.map((m) => m.name));
      recEl.innerHTML = recs.map((r) => {
        const fitCls = r.fit === 'recommended' ? 'fit-recommended' : r.fit === 'tight' ? 'fit-tight' : 'fit-heavy';
        const fitLabel = r.fit === 'recommended' ? 'Recommended' : r.fit === 'tight' ? 'Tight fit' : 'Needs ' + r.est_ram_gb + 'GB';
        const already = installedNames.has(r.tag);
        return '<div class="model-row"><div class="model-meta"><div class="model-name">' + esc(r.title) +
          '<span class="fit-tag ' + fitCls + '">' + esc(fitLabel) + '</span></div>' +
          '<div class="model-sub">' + esc(r.tag) + ' · ~' + r.est_disk_gb + ' GB</div></div>' +
          (already
            ? '<button class="pill-btn" data-use-model="' + esc(r.tag) + '">Use</button>'
            : '<button class="pill-btn" data-pull-model="' + esc(r.tag) + '">Install</button>') +
          '</div>';
      }).join('');
      return;
    }

    if (msg.type === 'recentCache') {
      const entries = msg.entries || [];
      if (!entries.length) {
        cacheList.innerHTML = '<div style="color:var(--muted);">No cached queries yet.</div>';
        return;
      }
      cacheList.innerHTML = entries.map((e) => (
        '<div class="cache-item"><div><strong>[' + esc(e.task_type) + ']</strong> ' + esc(e.user_prompt) + '</div>' +
        '<div class="cache-item-meta">' + esc(e.target_symbol || e.language) + ' &middot; ' + fmtNum(e.tokens_saved) + ' tok &middot; ' + fmtNum(e.hit_count) + ' hits</div></div>'
      )).join('');
      return;
    }

    if (msg.type === 'logsList') {
      const entries = msg.entries || [];
      if (!entries.length) {
        logsList.innerHTML = '<div style="color:var(--muted);">No activity logged for this project yet.</div>';
        return;
      }
      logsList.innerHTML = entries.map((item) => {
        const isErr = item.status === 'error' || item.stage === 'error';
        const statusColor = isErr ? 'var(--err)' : (item.status === 'ok' || item.status === 'accepted' ? 'var(--ok)' : 'var(--muted)');
        const timeStr = (item.ts || '').slice(11, 19);
        const detailErr = item.details && (item.details.scaffoldError || item.details.output)
          ? '<div style="color:var(--muted);margin-top:2px;white-space:pre-wrap;word-break:break-word;">' + esc(String(item.details.scaffoldError || item.details.output).slice(0, 220)) + '</div>'
          : '';
        return '<div class="cache-item">' +
          '<div style="display:flex;justify-content:space-between;gap:6px;">' +
            '<span><strong>[' + esc(String(item.stage || '').toUpperCase()) + ']</strong> <span style="color:' + statusColor + ';">' + esc(item.status) + '</span></span>' +
            '<span style="color:var(--muted);font-size:10px;">' + esc(timeStr) + '</span>' +
          '</div>' +
          '<div>' + esc(item.summary) + '</div>' +
          detailErr +
        '</div>';
      }).join('');
      return;
    }

    if (msg.type === 'taskPhase') {
      const card = document.getElementById(msg.requestId);
      const ph = card && card.querySelector('.phase-text');
      if (ph) ph.textContent = msg.phase;
      return;
    }

    if (msg.type === 'taskFailed') {
      stopBtn.disabled = false;
      setSendingState(false);
      const card = document.getElementById(msg.requestId);
      if (card) {
        card.innerHTML = '<div class="telemetry-row"><span class="badge err">Error</span></div><div class="md-body">' + esc(msg.error) + '</div>';
      }
      return;
    }

    if (msg.type === 'taskCancelled') {
      stopBtn.disabled = false;
      setSendingState(false);
      const card = document.getElementById(msg.requestId);
      if (card) {
        card.innerHTML = '<div class="telemetry-row"><span class="badge">Stopped</span></div><div class="md-body"><p>Response generation stopped by user.</p></div>';
      }
      return;
    }

    function renderAssistantResultHtml(r, isHistorical) {
      let telemetryHtml = '<div class="telemetry-row">';
      if (r.cacheHit) {
        telemetryHtml += '<span class="badge hit">CACHE HIT (' + r.latencyMs + 'ms)</span>';
        telemetryHtml += '<span class="badge">' + fmtNum(r.tokensSaved) + ' tok avoided</span>';
      } else if (r.isScaffold) {
        telemetryHtml += '<span class="badge slice">SCAFFOLD (' + (r.latencyMs / 1000).toFixed(1) + 's)</span>';
        if (r.tokensSaved > 0) telemetryHtml += '<span class="badge">' + fmtNum(r.tokensSaved) + ' tok</span>';
      } else {
        const sym = r.targetSymbol ? esc(r.targetSymbol) + ' &middot; ' : '';
        telemetryHtml += '<span class="badge slice">' + sym + fmtNum(r.slicedTokens) + '/' + fmtNum(r.rawTokens) + ' tok (-' + Number(r.reductionPct || 0).toFixed(0) + '%)</span>';
        telemetryHtml += '<span class="badge">' + esc(r.targetModel || r.provider) + ' &middot; ' + (r.latencyMs / 1000).toFixed(1) + 's</span>';
      }
      telemetryHtml += '</div>';

      let bodyHtml = '';
      if (r.scaffold) {
        const sc = r.scaffold;
        const chips = (sc.files || []).map((f) => '<button class="file-chip" data-open-file="' + esc(f) + '">' + esc(f) + '</button>').join('');
        const setupCmd = (sc.setupCommands || []).join(' && ');
        bodyHtml =
          '<div class="md-body"><p>Added <strong>' + esc(sc.projectName) + '</strong> (' + (sc.files || []).length + ' files) to workspace:</p></div>' +
          '<div class="file-chips">' + chips + '</div>' +
          (setupCmd ? '<div class="md-body"><p>Setup: <code class="inline">' + esc(setupCmd) + '</code></p></div>' : '') +
          (sc.runCommand ? '<div class="md-body"><p>Run: <code class="inline">' + esc(sc.runCommand) + '</code></p></div>' : '') +
          (isHistorical ? '' :
          '<div class="action-card" id="scaf-card-' + esc(sc.id) + '">' +
            '<div class="btn-row">' +
              '<button class="btn-primary" data-scaffold-action="approve" data-scaffold-id="' + esc(sc.id) + '">Accept</button>' +
              '<button class="btn-secondary" data-scaffold-action="decline" data-scaffold-id="' + esc(sc.id) + '">Decline</button>' +
            '</div>' +
            '<div class="btn-row scaf-run-row" style="display:none;">' +
              (setupCmd ? '<button class="btn-secondary" data-scaffold-action="run" data-project-name="' + esc(sc.projectName) + '" data-command="' + esc(setupCmd) + '">Run Setup</button>' : '') +
              (sc.runCommand ? '<button class="btn-primary" data-scaffold-action="run" data-project-name="' + esc(sc.projectName) + '" data-command="' + esc(sc.runCommand) + '">Run App</button>' : '') +
            '</div>' +
          '</div>');
      } else {
        bodyHtml = '<div class="md-body">' + renderMarkdown(r.aiResponse) + '</div>';
        if (r.scaffoldError) {
          bodyHtml += '<div class="telemetry-row"><span class="badge err">' + esc(r.scaffoldError) + '</span></div>';
        }
        if (r.diffProposal && !isHistorical) {
          const dp = r.diffProposal;
          bodyHtml +=
            '<div class="action-card" id="diff-card-' + esc(dp.id) + '">' +
              '<div class="action-title">' +
                '<span>Written to <button class="link-btn" data-open-file="' + esc(dp.filePath) + '">' + esc(dp.fileName) + '</button></span>' +
                '<span class="diff-status" style="color:var(--warn);">Review changes</span>' +
              '</div>' +
              '<div class="btn-row diff-btns">' +
                (dp.existedBefore ? '<button class="btn-secondary" data-diff-action="preview" data-proposal-id="' + esc(dp.id) + '">View Diff</button>' : '') +
                '<button class="btn-primary" data-diff-action="accept" data-proposal-id="' + esc(dp.id) + '">Accept</button>' +
                '<button class="btn-secondary" data-diff-action="decline" data-proposal-id="' + esc(dp.id) + '">Decline</button>' +
              '</div>' +
            '</div>';
        }
      }

      if (r.terminalProposals && r.terminalProposals.length && !isHistorical) {
        bodyHtml += r.terminalProposals.map(renderTerminalCardHtml).join('');
      } else if (r.detectedUrls && r.detectedUrls.length) {
        bodyHtml += renderUrlChipsHtml(r.detectedUrls);
      }

      return telemetryHtml + bodyHtml;
    }

    if (msg.type === 'taskCompleted') {
      stopBtn.disabled = false;
      setSendingState(false);
      const card = document.getElementById(msg.requestId);
      if (!card) return;
      card.innerHTML = renderAssistantResultHtml(msg.result, false);
      thread.scrollTop = thread.scrollHeight;
      return;
    }

    if (msg.type === 'terminalCommandStaged') {
      const tp = msg.proposal;
      if (!tp) return;
      if (emptyState) emptyState.style.display = 'none';
      const card = document.createElement('div');
      card.className = 'msg ai';
      card.innerHTML =
        '<div class="telemetry-row"><span class="badge slice">TERMINAL GATE</span></div>' +
        renderTerminalCardHtml(tp);
      thread.appendChild(card);
      thread.scrollTop = thread.scrollHeight;
      return;
    }

    if (msg.type === 'terminalCommandResolved') {
      const box = document.getElementById('term-card-' + msg.cmdId);
      if (box) {
        const st = box.querySelector('.term-status');
        const btns = box.querySelector('.term-btns');
        if (msg.status === 'accepted') {
          if (msg.isServer) {
            isTerminalRunning = false;
            syncComposerLock();
            if (st) { st.textContent = 'Server running in terminal'; st.style.color = 'var(--ok)'; }
          } else {
            isTerminalRunning = true;
            syncComposerLock();
            if (st) {
              st.innerHTML = 'Running in terminal... <button class="pill-btn" style="margin-left:6px;padding:1px 6px;font-size:10px;" data-force-unlock="' + esc(msg.cmdId) + '">Unlock Chat</button>';
              st.style.color = 'var(--info)';
            }
          }
          if (msg.cloneTargetDir) {
            const openRow = document.createElement('div');
            openRow.className = 'file-chips';
            openRow.style.marginTop = '6px';
            openRow.innerHTML = '<button class="file-chip" style="color:var(--ok);border-color:rgba(52,211,153,0.45);" data-open-folder="' + esc(msg.cloneTargetDir) + '">Open Cloned Folder</button>';
            box.appendChild(openRow);
          }
          if (btns) btns.style.display = 'none';
        } else {
          if (st) { st.textContent = 'Declined (not executed)'; st.style.color = 'var(--muted)'; }
          if (btns) btns.style.display = 'none';
        }
      }
      return;
    }

    if (msg.type === 'terminalCommandBackground') {
      isTerminalRunning = false;
      syncComposerLock();
      const box = document.getElementById('term-card-' + msg.cmdId);
      if (box) {
        const st = box.querySelector('.term-status');
        if (st) {
          st.textContent = 'Running in background (chat unlocked)';
          st.style.color = 'var(--ok)';
        }
        if (msg.urls && msg.urls.length && !box.querySelector('[data-open-url]')) {
          const urlRow = document.createElement('div');
          urlRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;';
          urlRow.innerHTML = msg.urls.map((u) => (
            '<button class="file-chip" style="color:var(--info);border-color:rgba(96,165,250,0.45);" data-open-url="' + esc(u) + '">Open ' + esc(u) + '</button>'
          )).join('');
          box.appendChild(urlRow);
        }
      }
      return;
    }

    if (msg.type === 'terminalCommandOutput') {
      isTerminalRunning = false;
      syncComposerLock();
      const box = document.getElementById('term-card-' + msg.cmdId);
      if (box) {
        const st = box.querySelector('.term-status');
        if (st) {
          st.textContent = msg.exitCode === 0 ? 'Exited 0 (OK)' : 'Failed (exit ' + msg.exitCode + ')';
          st.style.color = msg.exitCode === 0 ? 'var(--ok)' : 'var(--err)';
        }
        const pre = document.createElement('pre');
        pre.style.cssText = 'margin:6px 0 0;padding:6px 8px;border-radius:4px;font-size:10.5px;max-height:150px;overflow:auto;border:1px solid var(--border);';
        pre.textContent = msg.output || '(no output)';
        box.appendChild(pre);
        thread.scrollTop = thread.scrollHeight;
      }
      return;
    }

    if (msg.type === 'autoFixStarted') {
      if (emptyState) emptyState.style.display = 'none';
      setSendingState(true, msg.requestId);
      const pendingEl = document.createElement('div');
      pendingEl.className = 'msg-assistant';
      pendingEl.id = msg.requestId;
      pendingEl.innerHTML =
        '<div class="telemetry-row"><span class="spinner"></span><span class="phase-text" style="color:var(--warn);">Diagnosing terminal failure (exit ' +
        esc(msg.exitCode) +
        ')...</span></div>';
      thread.appendChild(pendingEl);
      thread.scrollTop = thread.scrollHeight;
      return;
    }

    if (msg.type === 'diffResolved') {
      const box = document.getElementById('diff-card-' + msg.proposalId);
      if (box) {
        const st = box.querySelector('.diff-status');
        const btns = box.querySelector('.diff-btns');
        if (msg.status === 'accepted') {
          if (st) { st.textContent = 'Accepted'; st.style.color = 'var(--ok)'; }
          if (btns) btns.style.display = 'none';
        } else if (msg.status === 'declined') {
          if (st) { st.textContent = 'Declined (reverted)'; st.style.color = 'var(--muted)'; }
          if (btns) btns.style.display = 'none';
        }
      }
      return;
    }

    if (msg.type === 'scaffoldResolved') {
      const box = document.getElementById('scaf-card-' + msg.scaffoldId);
      if (box) {
        const firstRow = box.querySelector('.btn-row');
        const runRow = box.querySelector('.scaf-run-row');
        if (msg.status === 'accepted') {
          if (firstRow) firstRow.innerHTML = '<span style="color:var(--ok);font-size:11.5px;font-weight:600;">Accepted (' + msg.writtenCount + ' files)</span>';
          if (runRow) runRow.style.display = 'flex';
        } else {
          if (firstRow) firstRow.innerHTML = '<span style="color:var(--muted);font-size:11.5px;">Declined (files reverted)</span>';
        }
      }
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
