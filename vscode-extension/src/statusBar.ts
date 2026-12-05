import * as vscode from 'vscode';

export class PrismStatusBar {
  private item: vscode.StatusBarItem;
  private totalTokensSaved = 0;
  private cacheHits = 0;
  private resetTimer: NodeJS.Timeout | undefined;
  private isWorking = false;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'prismide.showCacheStats';
    this.updateIdle();
    this.item.show();
  }

  private clearResetTimer(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = undefined;
    }
  }

  public syncFromStats(totalTokensSaved: number, totalHits: number): void {
    this.totalTokensSaved = Math.max(0, Math.round(totalTokensSaved || 0));
    this.cacheHits = Math.max(0, Math.round(totalHits || 0));
    if (!this.isWorking) {
      this.updateIdle();
    }
  }

  public updateIdle(): void {
    this.isWorking = false;
    this.item.text = `$(sparkle) PrismIDE: ${this.totalTokensSaved.toLocaleString()} tok saved | ${this.cacheHits} hits`;
    this.item.tooltip = 'Click to view PrismIDE local SQLite cache & compression telemetry';
  }

  public setWorking(label: string): void {
    this.clearResetTimer();
    this.isWorking = true;
    this.item.text = `$(sync~spin) PrismIDE: ${label}...`;
  }

  public recordResult(tokensSaved: number, cacheHit: boolean, latencyMs: number, reductionPct?: number): void {
    this.clearResetTimer();
    this.isWorking = false;
    const savedDelta = Math.max(0, Math.round(tokensSaved || 0));
    this.totalTokensSaved += savedDelta;

    if (cacheHit) {
      this.cacheHits += 1;
      this.item.text = `$(zap) PrismIDE: CACHE HIT (${latencyMs.toFixed(1)}ms) | ${this.totalTokensSaved.toLocaleString()} tok saved`;
      this.resetTimer = setTimeout(() => this.updateIdle(), 4000);
    } else if (reductionPct && reductionPct > 0) {
      this.item.text = `$(sparkle) PrismIDE: -${reductionPct.toFixed(1)}% tok (+${savedDelta.toLocaleString()} saved)`;
      this.resetTimer = setTimeout(() => this.updateIdle(), 4000);
    } else if (savedDelta > 0) {
      this.item.text = `$(sparkle) PrismIDE: +${savedDelta.toLocaleString()} tok saved (${latencyMs.toFixed(0)}ms)`;
      this.resetTimer = setTimeout(() => this.updateIdle(), 4000);
    } else {
      this.updateIdle();
    }
  }

  public dispose(): void {
    this.clearResetTimer();
    this.item.dispose();
  }
}
