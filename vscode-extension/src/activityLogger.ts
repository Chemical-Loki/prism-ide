import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

export type ActivityStage =
  | 'query'
  | 'dispatch'
  | 'parse'
  | 'diff'
  | 'scaffold'
  | 'terminal'
  | 'git'
  | 'error'
  | 'system';

export type ActivityStatus = 'ok' | 'error' | 'pending' | 'accepted' | 'declined' | 'cancelled';

export type ActivityFilter = 'all' | 'error' | 'terminal' | 'edit';

export interface ActivityLogEntry {
  ts: string;
  projectName: string;
  projectPath: string;
  requestId?: string;
  stage: ActivityStage;
  status: ActivityStatus;
  provider?: string;
  model?: string;
  summary: string;
  details?: Record<string, unknown>;
}

const LOG_ROOT = path.join(os.homedir(), '.prism-ide', 'logs');

function getActiveProjectInfo(): { projectName: string; projectPath: string; logFile: string } {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const projectPath = folder?.uri.fsPath || '';
  const projectName = folder?.name || 'no-workspace';
  const slug = projectName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const hash = crypto
    .createHash('sha1')
    .update(projectPath || 'no-workspace')
    .digest('hex')
    .slice(0, 8);
  return {
    projectName,
    projectPath,
    logFile: path.join(LOG_ROOT, `${slug}-${hash}.jsonl`),
  };
}

export class ProjectActivityLogger {
  constructor(private readonly outputChannel?: vscode.OutputChannel) {}

  public getProjectLogPath(): string {
    return getActiveProjectInfo().logFile;
  }

  public log(
    entry: Omit<ActivityLogEntry, 'ts' | 'projectName' | 'projectPath'> & {
      ts?: string;
      projectName?: string;
      projectPath?: string;
    }
  ): ActivityLogEntry {
    const proj = getActiveProjectInfo();
    const record: ActivityLogEntry = {
      ts: entry.ts || new Date().toISOString(),
      projectName: entry.projectName || proj.projectName,
      projectPath: entry.projectPath ?? proj.projectPath,
      requestId: entry.requestId,
      stage: entry.stage,
      status: entry.status,
      provider: entry.provider,
      model: entry.model,
      summary: entry.summary,
      details: entry.details,
    };

    try {
      fs.mkdirSync(LOG_ROOT, { recursive: true });
      fs.appendFileSync(proj.logFile, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // Never block IDE operations if disk logging fails
    }

    if (this.outputChannel) {
      const tag = `[${record.ts.slice(11, 19)}] [${record.projectName}] [${record.stage.toUpperCase()}:${record.status.toUpperCase()}]`;
      this.outputChannel.appendLine(`${tag} ${record.summary}`);
    }
    return record;
  }

  public readRecent(filter: ActivityFilter = 'all', limit = 80): ActivityLogEntry[] {
    const { logFile } = getActiveProjectInfo();
    if (!fs.existsSync(logFile)) {
      return [];
    }
    try {
      const lines = fs
        .readFileSync(logFile, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      const parsed: ActivityLogEntry[] = [];
      for (let i = lines.length - 1; i >= 0 && parsed.length < limit; i -= 1) {
        try {
          const item = JSON.parse(lines[i]) as ActivityLogEntry;
          if (filter === 'error' && item.status !== 'error' && item.stage !== 'error') {
            continue;
          }
          if (filter === 'terminal' && item.stage !== 'terminal' && item.stage !== 'git') {
            continue;
          }
          if (filter === 'edit' && item.stage !== 'diff' && item.stage !== 'scaffold') {
            continue;
          }
          parsed.push(item);
        } catch {
          // skip malformed line
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  public clearCurrentProject(): void {
    const { logFile } = getActiveProjectInfo();
    try {
      if (fs.existsSync(logFile)) {
        fs.writeFileSync(logFile, '', 'utf8');
      }
    } catch {
      // ignore
    }
  }
}
